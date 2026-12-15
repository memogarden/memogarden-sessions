"""Session store: the local custody layer for memogarden-sessions.

A session is a named Chromium user-data-dir plus a small manifest. The
manifest is custody/runtime state only - NOT PIS truth: labels, scopes and
project links live in Core once the integration lands (RFC-013 section 6).
Layout:

    <root>/<name>/
        profile/       Chromium user-data-dir (the dehydrated state itself)
        session.json   manifest
        browser.log    output of the most recent open

Root: $MEMOGARDEN_SESSIONS_ROOT or ~/.local/share/memogarden/sessions/
"""

from __future__ import annotations

import json
import os
import re
import shutil
import socket
import time
from pathlib import Path

MANIFEST = "session.json"
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")

# 'default' is the reserved link-handoff session (the Terrarium desktop
# entry hands every external link click to it) - refused at creation only;
# addressing an existing 'default' session keeps working
RESERVED_DEFAULT = "default"

# cache directories purged on dehydration (relative to the profile);
# cache != state - cookies, Local Storage and Sessions/ restore files stay
CACHE_DIRS = (
    "Default/Cache",
    "Default/Code Cache",
    "Default/GPUCache",
    "GrShaderCache",
    "GraphiteDawnCache",
    "ShaderCache",
)

# nag suppression, empirically grown (2026-11-15): sessions should not beg
# you to save passwords (a password-manager extension owns that), sign in
# to Google, or sit through promos. Re-asserted at every clean close.
NAG_PREFS = {
    "credentials_enable_service": False,
    "credentials_enable_service_passwords_management": False,
    "signin": {"allowed": False},
    "sync_promo": {"show_on_first_run_allowed": False},
    "privacy_sandbox": {
        "m1": {"row_notice_acknowledged": True},
        "restricted_notice_acknowledged": True,
    },
}


class SessionError(Exception):
    pass


def default_root() -> Path:
    env = os.environ.get("MEMOGARDEN_SESSIONS_ROOT")
    if env:
        return Path(env).expanduser()
    return Path.home() / ".local" / "share" / "memogarden" / "sessions"


def cmdline_contains(pid: int, needle: str) -> bool:
    """True if the process exists and its cmdline contains needle.

    Guards against PID reuse: a bare os.kill(pid, 0) would happily report
    an unrelated process as ours.
    """
    try:
        raw = Path("/proc/%d/cmdline" % pid).read_bytes()
    except OSError:
        return False
    return needle in raw.decode(errors="replace")


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime())


def _dir_size(path: Path) -> int:
    total = 0
    for p in path.rglob("*"):
        try:
            if p.is_file():
                total += p.stat().st_size
        except OSError:
            pass
    return total


class Session:
    def __init__(self, root, name):
        if not NAME_RE.match(name):
            raise SessionError(
                "invalid session name %r (lowercase letters, digits, dashes)"
                % name)
        self.root = Path(root)
        self.name = name
        self.dir = self.root / name
        self.profile = self.dir / "profile"
        self.manifest_path = self.dir / MANIFEST
        self.log_path = self.dir / "browser.log"

    # ------------------------------------------------------------ lifecycle

    @classmethod
    def create(cls, root, name):
        if name.lower() == RESERVED_DEFAULT:
            raise SessionError(
                "%r is reserved for the link-handoff session "
                "(terrarium open default <url>) - pick another name" % name)
        s = cls(root, name)
        if s.exists():
            raise SessionError("session %r already exists" % name)
        (s.profile / "Default").mkdir(parents=True)
        # "continue where you left off" - the whole reopen-fidelity premise;
        # plus nag suppression from day one (see NAG_PREFS)
        prefs = {
            "session": {"restore_on_startup": 1},
            "profile": {"exit_type": "Normal"},
        }
        prefs.update(NAG_PREFS)
        (s.profile / "Default" / "Preferences").write_text(json.dumps(prefs))
        s.write_manifest({
            "name": name,
            "created_at": _now_iso(),
            "last_opened_at": None,
            "machine": socket.gethostname(),
            "state": "dehydrated",
            "pid": None,
            "extra_extensions": [],
        })
        return s

    def exists(self) -> bool:
        return self.manifest_path.exists()

    def read_manifest(self) -> dict:
        return json.loads(self.manifest_path.read_text())

    def write_manifest(self, m: dict) -> None:
        self.manifest_path.write_text(json.dumps(m, indent=2) + "\n")

    # ---------------------------------------------------------------- state

    def is_running(self) -> bool:
        pid = self.read_manifest().get("pid")
        return bool(pid) and cmdline_contains(pid, str(self.profile))

    def recover_stale(self) -> bool:
        """Clear an open manifest whose browser is gone (crash / kill)."""
        m = self.read_manifest()
        if m.get("state") == "open" and not self.is_running():
            m["state"] = "dehydrated"
            m["pid"] = None
            self.write_manifest(m)
            return True
        return False

    def mark_open(self, pid: int) -> None:
        m = self.read_manifest()
        m["state"] = "open"
        m["pid"] = pid
        m["last_opened_at"] = _now_iso()
        self.write_manifest(m)

    def mark_dehydrated(self) -> None:
        m = self.read_manifest()
        m["state"] = "dehydrated"
        m["pid"] = None
        self.write_manifest(m)

    def mark_clean_exit(self) -> None:
        """Reset Chromium's exit_type so the next open never sees crash
        state, and re-assert nag prefs (profiles created before the
        NAG_PREFS era pick them up this way). Runs after browser exit -
        never while Chromium holds the file."""
        prefs_path = self.profile / "Default" / "Preferences"
        try:
            prefs = json.loads(prefs_path.read_text())
            prefs.setdefault("profile", {})["exit_type"] = "Normal"
            for key, val in NAG_PREFS.items():
                prefs[key] = val
            prefs_path.write_text(json.dumps(prefs))
        except (OSError, ValueError):
            pass

    # ----------------------------------------------------------------- cache

    def purge_cache(self) -> int:
        """Remove cache directories; returns bytes reclaimed (approx)."""
        freed = 0
        for rel in CACHE_DIRS:
            d = self.profile / rel
            if d.is_dir():
                freed += _dir_size(d)
                shutil.rmtree(d, ignore_errors=True)
        return freed

    # ---------------------------------------------------------------- summary

    def summary(self) -> dict:
        self.recover_stale()
        m = self.read_manifest()
        return {
            "name": self.name,
            "state": m["state"],
            "last_opened_at": m.get("last_opened_at"),
        }


def list_sessions(root) -> list:
    r = Path(root)
    if not r.exists():
        return []
    out = []
    for child in sorted(r.iterdir()):
        if (child / MANIFEST).exists():
            out.append(Session(r, child.name).summary())
    return out
