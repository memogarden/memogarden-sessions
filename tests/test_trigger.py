"""Post-close drain trigger (D-2/E3): staged captures detected, env-file
key used, failures swallowed (INV-4: never block on Core)."""

import asyncio
import re
import time
from pathlib import Path

import memogarden_sessions.trigger as trigger
from memogarden_sessions.store import Session


def _session_with_captures(tmp_path, name="dbs", staged=True):
    s = Session.create(tmp_path, name)
    if staged:
        d = s.dir / "downloads"
        d.mkdir()
        (d / "statement.pdf").write_bytes(b"%PDF-1.5")
    return s


def _env_file(tmp_path, url="http://127.0.0.1:8600", key="mg_sk_agent_x"):
    p = tmp_path / "env"
    p.write_text(f"MEMOGARDEN_URL={url}\nMEMOGARDEN_API_KEY={key}\n")
    return str(p)


def test_staged_captures_detected(tmp_path):
    s = _session_with_captures(tmp_path)
    assert trigger.staged_captures(s.dir) is True
    s2 = _session_with_captures(tmp_path, name="clean", staged=False)
    assert trigger.staged_captures(s2.dir) is False


def test_no_staged_captures_no_trigger(tmp_path, monkeypatch):
    monkeypatch.setenv("MEMOGARDEN_SESSIONS_TRIGGER_ENV", _env_file(tmp_path))
    called = []
    monkeypatch.setattr(trigger, "trigger_drain", lambda *a: called.append(a))
    asyncio.run(trigger.maybe_trigger_after_close(tmp_path, ["clean"]))
    assert called == []


def test_trigger_fires_with_env_key(tmp_path, monkeypatch):
    monkeypatch.setenv("MEMOGARDEN_SESSIONS_TRIGGER_ENV", _env_file(tmp_path))
    seen = {}
    monkeypatch.setattr(
        trigger, "trigger_drain",
        lambda url, key, provider="sessions": seen.update(
            url=url, key=key, provider=provider) or {"run_id": "r-1"})
    _session_with_captures(tmp_path)
    asyncio.run(trigger.maybe_trigger_after_close(tmp_path, ["dbs"]))
    assert seen == {"url": "http://127.0.0.1:8600", "key": "mg_sk_agent_x",
                    "provider": "sessions"}


def test_missing_env_swallowed(tmp_path, monkeypatch, capsys):
    """No trigger env = heartbeat fallback, no crash."""
    monkeypatch.setenv("MEMOGARDEN_SESSIONS_TRIGGER_ENV",
                       str(tmp_path / "absent.env"))
    _session_with_captures(tmp_path)
    asyncio.run(trigger.maybe_trigger_after_close(tmp_path, ["dbs"]))
    assert "heartbeat will drain" in capsys.readouterr().out


def test_trigger_failure_swallowed(tmp_path, monkeypatch):
    """INV-4: a failed trigger never propagates - close must not block."""
    monkeypatch.setenv("MEMOGARDEN_SESSIONS_TRIGGER_ENV", _env_file(tmp_path))

    def boom(url, key, provider="sessions"):
        raise ConnectionError("core down")

    monkeypatch.setattr(trigger, "trigger_drain", boom)
    _session_with_captures(tmp_path)
    asyncio.run(trigger.maybe_trigger_after_close(tmp_path, ["dbs"]))  # no raise


def test_ts_format_pinned():
    """The `_ts()` log stamp: UTC `YYYY-MM-DDTHH:MM:SSZ` (gmtime, fixed
    format) — the `[<ts>] ` prefix pinned on every daemon log line."""
    stamp = trigger._ts()
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", stamp), stamp
    assert len(stamp) == 20
    time.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ")  # parses back as UTC wall time
