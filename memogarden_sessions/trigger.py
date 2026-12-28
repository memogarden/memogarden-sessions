"""Post-close drain trigger (RFC-013 ingestion register D-2/E3).

After a governed session closes with staged captures, ask the MemoGarden
server to run the sessions provider NOW — near-instant drain instead of
waiting for the heartbeat. The daemon holds a TRIGGER-ONLY API key
(capabilities=["provider_run"], the E3 restricted class) in a Tier-1 env
file: it can ask for drains, it can never read or write facts.

Fire-and-forget by construction: a failed trigger never blocks session
close (control-plane-never-blocks-on-Core, RFC-013 §5 INV-4) — the
server-side heartbeat is the fallback drain path.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
import urllib.request
from pathlib import Path

DEFAULT_ENV = Path.home() / ".local" / "share" / "memogarden" / "agents" / "sessions-daemon" / "env"


def _ts() -> str:
    """UTC timestamp for daemon log lines (log-hygiene slice): every
    stdout/stderr print in trigger.py and bridge_daemon.py is prefixed
    `[<ts>] ` so bridge-daemon-stdout.log lines sort and correlate."""
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def _env_path() -> Path:
    return Path(os.environ.get("MEMOGARDEN_SESSIONS_TRIGGER_ENV") or DEFAULT_ENV)


def read_trigger_env() -> dict:
    """Parse the Tier-1 env file (KEY=VALUE lines); {} if absent — the
    daemon runs fine without it, drains just wait for the heartbeat."""
    path = _env_path()
    try:
        lines = path.read_text().splitlines()
    except OSError:
        return {}
    out = {}
    for line in lines:
        if "=" in line and not line.startswith("#"):
            key, _, value = line.partition("=")
            out[key.strip()] = value.strip()
    return out


def staged_captures(sdir: Path) -> bool:
    """Any capture still waiting to drain? (downloads/ or screenshots/)"""
    for dirname in ("downloads", "screenshots"):
        d = Path(sdir) / dirname
        if d.is_dir() and any(p.is_file() for p in d.iterdir()):
            return True
    return False


def trigger_drain(url: str, api_key: str, provider: str = "sessions") -> dict:
    """POST /providers/<provider>/run with the trigger-only key."""
    req = urllib.request.Request(
        "%s/api/v1/providers/%s/run" % (url.rstrip("/"), provider),
        method="POST",
        headers={"X-API-Key": api_key},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode())


async def maybe_trigger_after_close(root: Path, names: list[str]) -> None:
    """Fire the drain trigger for closed sessions with staged captures.

    Runs the HTTP call in a thread so the daemon loop never blocks on
    Core; every failure is logged and swallowed (INV-4).
    """
    from memogarden_sessions.store import Session

    pending = []
    for name in names:
        s = Session(root, name)
        if s.exists() and staged_captures(s.dir):
            pending.append(name)
    if not pending:
        return

    env = read_trigger_env()
    url = env.get("MEMOGARDEN_URL")
    key = env.get("MEMOGARDEN_API_KEY")
    if not (url and key):
        print("[%s] [daemon] %s staged capture(s) in %s; no trigger env "
              "(%s) - heartbeat will drain"
              % (_ts(), len(pending), ", ".join(pending), _env_path()),
              flush=True)
        return

    def _post():
        return trigger_drain(url, key)

    try:
        result = await asyncio.to_thread(_post)
        print("[%s] [daemon] drain triggered for %s -> run %s"
              % (_ts(), ", ".join(pending), result.get("run_id")), flush=True)
    except Exception as exc:
        print("[%s] [daemon] drain trigger failed (%s) - heartbeat will "
              "drain %s" % (_ts(), exc, ", ".join(pending)), flush=True)
