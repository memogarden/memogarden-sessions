"""Browser runtime: detached launch + graceful close for sessions.

Playwright/CDP is deliberately NOT involved in lifecycle v0: there is no
agent control yet, so the browser runs detached from this process - open
returns immediately, and close works from any later process via the
recorded pid. The daemon phase adds the CDP-pipe + arbiter INSIDE a
long-lived daemon process (RFC-013 section 4); this module stays the
custody layer. The companion extension still loads, but without a CDP
client it simply idles.

Chromium binary: $MEMOGARDEN_CHROMIUM, else the newest pinned Playwright
build in ~/.cache/ms-playwright, else system chromium (open builds only -
branded Chrome is disqualified, RFC-013 section 12.5).
"""

from __future__ import annotations

import os
import re
import signal
import subprocess
import time
from pathlib import Path

from memogarden_sessions.store import Session, SessionError, cmdline_contains

EXTENSION_DIR = Path(__file__).resolve().parent / "extension"
CLOSE_TIMEOUT = 15.0


def find_chromium() -> Path:
    env = os.environ.get("MEMOGARDEN_CHROMIUM")
    if env:
        p = Path(env).expanduser()
        if p.exists():
            return p
        raise SessionError("MEMOGARDEN_CHROMIUM=%s does not exist" % env)
    cache = Path.home() / ".cache" / "ms-playwright"
    found = sorted(
        list(cache.glob("chromium-*/chrome-linux/chrome"))
        + list(cache.glob("chromium-*/chrome-linux64/chrome")))
    # sort by version number, not lexically (chromium-9 > chromium-12)
    found.sort(key=lambda q: [int(x) for x in re.findall(r"\d+", q.parts[-3])])
    if found:
        return found[-1]
    for cand in ("/usr/bin/chromium", "/usr/bin/chromium-browser"):
        if Path(cand).exists():
            return Path(cand)
    raise SessionError(
        "no chromium found - set MEMOGARDEN_CHROMIUM or pacman -S chromium")


def find_browser_pid(profile: Path):
    """The MAIN browser process for this profile dir.

    Chromium child processes (renderers, GPU, utility) also carry
    --user-data-dir in their cmdline; the main browser process is the one
    WITHOUT --type=. Must be the main process: governed close sends it
    SIGTERM, and a helper hit would leave the browser alive, closing later
    via CDP teardown (which snapshots the session only partially).
    """
    needle = str(profile)
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            raw = (entry / "cmdline").read_bytes()
        except OSError:
            continue
        text = raw.decode(errors="replace")
        if needle in text and "--type=" not in text:
            return int(entry.name)
    return None


def open_session(session: Session, urls=()) -> int:
    """Launch the session's browser detached; returns its pid."""
    if session.is_running():
        raise SessionError(
            "session %r is already open (pid %s)"
            % (session.name, session.read_manifest()["pid"]))
    session.recover_stale()

    chrome = find_chromium()
    session.log_path.parent.mkdir(parents=True, exist_ok=True)
    log = session.log_path.open("w")
    ext_dirs = [str(EXTENSION_DIR)] + list(
        session.read_manifest().get("extra_extensions", []))
    joined = ",".join(ext_dirs)
    cmd = [
        str(chrome),
        "--user-data-dir=" + str(session.profile),
        "--start-maximized",
        "--no-first-run",
        "--no-default-browser-check",
        "--hide-crash-restore-bubble",
        # explicit restore: pref-driven restore proved unreliable under
        # some launch modes; this switch makes reopen deterministic
        "--restore-last-session",
        "--load-extension=" + joined,
        "--disable-extensions-except=" + joined,
    ] + list(urls)
    proc = subprocess.Popen(
        cmd, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    log.close()
    session.mark_open(proc.pid)
    return proc.pid


def sigterm_and_wait(pid: int, needle: str, timeout: float) -> bool:
    """SIGTERM the browser and wait for exit. Returns True if it exited in
    time. Chromium classifies every programmatic close as a crash; SIGTERM
    is chosen as the uniform close path (verified: sessions restore fully
    from its recovery snapshot)."""
    os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not cmdline_contains(pid, needle):
            return True
        time.sleep(0.2)
    os.kill(pid, signal.SIGKILL)
    return False


def close_session(session: Session, timeout: float = CLOSE_TIMEOUT) -> int:
    """Close the session's browser, purge cache, mark dehydrated. Returns
    the approximate bytes of cache reclaimed.

    Exit classification (finding, 2026-11-15): Chromium classifies EVERY
    programmatic close as a crash - SIGTERM, CDP Browser.close, and
    Playwright context.close() all land the session in Sessions/Session_*
    recovery files, never Sessions/Last Session (only a user-initiated
    window close is "clean"). Restore still works from the recovery path
    (restore_on_startup=1 + --restore-last-session + hidden bubble;
    verified repeatedly), and SIGTERM specifically snapshots the complete
    session, so it is the chosen close path everywhere.
    """
    if not session.is_running():
        session.recover_stale()
        raise SessionError("session %r is not open" % session.name)
    pid = session.read_manifest()["pid"]
    exited = sigterm_and_wait(pid, str(session.profile), timeout)
    if not exited:
        # stubborn browser - forced; restore state comes from the last
        # periodic snapshot, and the cache is purged regardless
        time.sleep(0.5)

    freed = session.purge_cache()
    session.mark_clean_exit()
    session.mark_dehydrated()
    return freed
