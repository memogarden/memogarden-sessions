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
import urllib.error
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


def staged_files(sdir: Path) -> list[str]:
    """Filenames still waiting to drain, across downloads/ + screenshots/
    (regular files only; .part included — a .part on disk means capture-
    in-flight). Slice 4: the listing IS the fact-minted confirmation
    channel for the drain_status verb — a file here has no File fact yet;
    files vanish when their facts commit. Sorted for stable output."""
    out: list[str] = []
    for dirname in ("downloads", "screenshots"):
        d = Path(sdir) / dirname
        if d.is_dir():
            out.extend(p.name for p in d.iterdir() if p.is_file())
    return sorted(out)


def trigger_drain(url: str, api_key: str, provider: str = "sessions") -> dict:
    """POST /providers/<provider>/run with the trigger-only key.

    Slice 4: returns a STRUCTURED dict instead of raising —
      202 -> {ok: True, run_id, status}   (parsed from the JSON body
              {name, run_id, status})
      409 -> {ok: False, conflict: True, error: str}  (a run is already
              active — the drain_status "conflict" outcome; heartbeat
              fallback unchanged)
      any other failure -> {ok: False, error: str}    (HTTPError str is
              "HTTP Error 409: CONFLICT"-shaped, so the timestamped log
              lines keep their old text — log continuity)
    INV-4 semantics unchanged: nothing raises to the close path.
    """
    req = urllib.request.Request(
        "%s/api/v1/providers/%s/run" % (url.rstrip("/"), provider),
        method="POST",
        headers={"X-API-Key": api_key},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            try:
                body = json.loads(resp.read().decode())
            except ValueError:
                body = {}
            return {"ok": True,
                    "run_id": body.get("run_id"),
                    "status": body.get("status")}
    except urllib.error.HTTPError as e:
        return {"ok": False,
                "conflict": e.code == 409,
                "error": str(e)}
    except Exception as e:
        return {"ok": False, "error": str(e)}


async def maybe_trigger_after_close(root: Path, names: list[str]) -> dict | None:
    """Fire the drain trigger for closed sessions with staged captures.

    Runs the HTTP call in a thread so the daemon loop never blocks on
    Core; every failure is logged and swallowed (INV-4).

    Slice 4 return contract (additive — old callers may ignore it): the
    trigger_drain result dict when a POST was attempted; {ok: False,
    error: "no trigger env …"} when captures were staged but the daemon
    is unconfigured; None when nothing was staged (the daemon records
    outcome "skipped" for that in _drain_events — bursts stay
    explainable). Prints are the SAME timestamped lines as before.
    """
    from memogarden_sessions.store import Session

    pending = []
    for name in names:
        s = Session(root, name)
        if s.exists() and staged_captures(s.dir):
            pending.append(name)
    if not pending:
        return None

    env = read_trigger_env()
    url = env.get("MEMOGARDEN_URL")
    key = env.get("MEMOGARDEN_API_KEY")
    if not (url and key):
        print("[%s] [daemon] %s staged capture(s) in %s; no trigger env "
              "(%s) - heartbeat will drain"
              % (_ts(), len(pending), ", ".join(pending), _env_path()),
              flush=True)
        return {"ok": False, "error": "no trigger env (%s)" % _env_path()}

    def _post():
        return trigger_drain(url, key)

    try:
        result = await asyncio.to_thread(_post)
    except Exception as exc:
        print("[%s] [daemon] drain trigger failed (%s) - heartbeat will "
              "drain %s" % (_ts(), exc, ", ".join(pending)), flush=True)
        return {"ok": False, "error": str(exc)}
    if result.get("ok"):
        print("[%s] [daemon] drain triggered for %s -> run %s"
              % (_ts(), ", ".join(pending), result.get("run_id")), flush=True)
    else:
        print("[%s] [daemon] drain trigger failed (%s) - heartbeat will "
              "drain %s" % (_ts(), result.get("error"), ", ".join(pending)),
              flush=True)
    return result
