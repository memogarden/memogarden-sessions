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
    cmd = [
        str(chrome),
        "--user-data-dir=" + str(session.profile),
        "--start-maximized",
        "--no-first-run",
        "--no-default-browser-check",
        "--hide-crash-restore-bubble",
        "--load-extension=" + str(EXTENSION_DIR),
        "--disable-extensions-except=" + str(EXTENSION_DIR),
    ] + list(urls)
    proc = subprocess.Popen(
        cmd, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    log.close()
    session.mark_open(proc.pid)
    return proc.pid


def close_session(session: Session, timeout: float = CLOSE_TIMEOUT) -> int:
    """SIGTERM the browser, purge cache, mark dehydrated. Returns the
    approximate bytes of cache reclaimed.

    Known polish item: Chrome classifies a SIGTERM exit as a crash, so the
    session lands in Sessions/Session_* recovery files instead of
    Sessions/Last Session. Restore STILL WORKS (restore_on_startup=1 +
    hidden crash bubble read the recovery path - verified empirically),
    but a graceful CDP ``Browser.close`` over --remote-debugging-pipe
    would give a clean exit classification; deferred to the daemon phase,
    where the daemon owns a live CDP connection anyway.
    """
    if not session.is_running():
        session.recover_stale()
        raise SessionError("session %r is not open" % session.name)
    pid = session.read_manifest()["pid"]

    os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not cmdline_contains(pid, str(session.profile)):
            break
        time.sleep(0.2)
    else:
        # stubborn browser - force it; restore state comes from the last
        # periodic snapshot, and the cache is purged regardless
        os.kill(pid, signal.SIGKILL)
        time.sleep(0.5)

    freed = session.purge_cache()
    session.mark_clean_exit()
    session.mark_dehydrated()
    return freed
