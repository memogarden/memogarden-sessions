"""Post-close drain trigger (D-2/E3): staged captures detected, env-file
key used, failures swallowed (INV-4: never block on Core). Slice 4 adds
the structured trigger_drain return (ok/conflict/error + run_id), the
staged_files listing (the drain_status confirmation channel), and the
maybe_trigger_after_close return contract the daemon's _drain_events
funnel consumes."""

import asyncio
import json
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


# ---- slice 4: trigger_drain structured return + staged_files -------------

class _FakeResp:
    """Context-manager urlopen stand-in returning a fixed JSON body."""

    def __init__(self, payload):
        self._payload = json.dumps(payload).encode()

    def read(self):
        return self._payload

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def test_trigger_drain_202_returns_structured_ok(monkeypatch):
    """202 + JSON body {name, run_id, status} -> {ok: True, run_id,
    status}; the POST and the X-API-Key header ride exactly as before."""
    seen = {}

    def fake_urlopen(req, timeout=None):
        seen["url"] = req.full_url
        seen["method"] = req.get_method()
        seen["key"] = req.headers.get("X-api-key")
        return _FakeResp({"name": "sessions", "run_id": "run-42",
                          "status": "queued"})

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    res = trigger.trigger_drain("http://127.0.0.1:8600/", "mg_sk_agent_x")
    assert res == {"ok": True, "run_id": "run-42", "status": "queued"}
    assert seen["url"] == "http://127.0.0.1:8600/api/v1/providers/sessions/run"
    assert seen["method"] == "POST"
    assert seen["key"] == "mg_sk_agent_x"


def test_trigger_drain_409_is_conflict_not_raise(monkeypatch):
    """409 (a run is already active) -> {ok: False, conflict: True,
    error} — the 106/231-conflict storm becomes an explainable outcome
    instead of an exception with a timestamp-less print."""
    import urllib.error

    def fake_urlopen(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 409, "CONFLICT", None, None)

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    res = trigger.trigger_drain("http://127.0.0.1:8600", "k")
    assert res["ok"] is False
    assert res["conflict"] is True
    assert "409" in res["error"]


def test_trigger_drain_other_http_error_not_conflict(monkeypatch):
    import urllib.error

    def fake_urlopen(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 403, "FORBIDDEN", None, None)

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    res = trigger.trigger_drain("http://127.0.0.1:8600", "k")
    assert res["ok"] is False
    assert res.get("conflict") is False
    assert "403" in res["error"]


def test_trigger_drain_network_error_swallowed(monkeypatch):
    """URLError (connection refused) -> {ok: False, error} — no raise,
    no conflict flag."""
    import urllib.error

    def fake_urlopen(req, timeout=None):
        raise urllib.error.URLError("[Errno 111] Connection refused")

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    res = trigger.trigger_drain("http://127.0.0.1:8600", "k")
    assert res["ok"] is False
    assert "Connection refused" in res["error"]
    assert res.get("conflict") is not True


def test_trigger_drain_unparseable_body_still_ok(monkeypatch):
    """A 202 with a non-JSON body must not crash the trigger path — ok
    with null run_id/status (the heartbeat fallback covers the rest)."""

    class _RawResp:
        def read(self):
            return b"<html>gateway junk</html>"

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    monkeypatch.setattr("urllib.request.urlopen", lambda req, timeout=None: _RawResp())
    res = trigger.trigger_drain("http://127.0.0.1:8600", "k")
    assert res == {"ok": True, "run_id": None, "status": None}


def test_staged_files_lists_sorted_across_both_dirs(tmp_path):
    """The drain_status confirmation channel: flat sorted filenames across
    downloads/ + screenshots/, regular files only, .part INCLUDED (a
    .part on disk means capture-in-flight), directories never list."""
    s = Session.create(tmp_path, "sf")
    (s.dir / "downloads").mkdir()
    (s.dir / "screenshots").mkdir()
    (s.dir / "downloads" / "b.pdf").write_bytes(b"x")
    (s.dir / "downloads" / "a.pdf.part").write_bytes(b"x")
    (s.dir / "screenshots" / "qr.png").write_bytes(b"x")
    (s.dir / "downloads" / "subdir").mkdir()  # a directory never lists
    (s.dir / "downloads" / "subdir" / "nested.bin").write_bytes(b"x")
    assert trigger.staged_files(s.dir) == ["a.pdf.part", "b.pdf", "qr.png"]
    assert trigger.staged_captures(s.dir) is True  # bool view unchanged


def test_staged_files_empty_and_missing_dirs(tmp_path):
    s = Session.create(tmp_path, "sfempty")
    (s.dir / "downloads").mkdir()  # exists but empty
    assert trigger.staged_files(s.dir) == []
    assert trigger.staged_files(tmp_path / "no-such-session") == []


# ---- slice 4: maybe_trigger_after_close return contract ------------------

def test_maybe_trigger_returns_structured_result_and_prints(tmp_path, monkeypatch,
                                                            capsys):
    monkeypatch.setenv("MEMOGARDEN_SESSIONS_TRIGGER_ENV", _env_file(tmp_path))
    _session_with_captures(tmp_path)
    monkeypatch.setattr(
        trigger, "trigger_drain",
        lambda url, key, provider="sessions": {"ok": True, "run_id": "r-9",
                                               "status": "queued"})
    res = asyncio.run(trigger.maybe_trigger_after_close(tmp_path, ["dbs"]))
    assert res == {"ok": True, "run_id": "r-9", "status": "queued"}
    assert "drain triggered for dbs -> run r-9" in capsys.readouterr().out


def test_maybe_trigger_conflict_prints_failure_log_continuity(tmp_path, monkeypatch,
                                                              capsys):
    """A structured 409 result prints the SAME 'drain trigger failed …'
    line the old exception path printed — log continuity for the
    bridge-daemon-stdout.log tail."""
    monkeypatch.setenv("MEMOGARDEN_SESSIONS_TRIGGER_ENV", _env_file(tmp_path))
    _session_with_captures(tmp_path)
    monkeypatch.setattr(
        trigger, "trigger_drain",
        lambda url, key, provider="sessions": {
            "ok": False, "conflict": True, "error": "HTTP Error 409: CONFLICT"})
    res = asyncio.run(trigger.maybe_trigger_after_close(tmp_path, ["dbs"]))
    assert res["ok"] is False and res["conflict"] is True
    assert ("drain trigger failed (HTTP Error 409: CONFLICT) - heartbeat "
            "will drain dbs") in capsys.readouterr().out


def test_maybe_trigger_no_env_returns_error_dict(tmp_path, monkeypatch):
    monkeypatch.setenv("MEMOGARDEN_SESSIONS_TRIGGER_ENV",
                       str(tmp_path / "absent.env"))
    _session_with_captures(tmp_path)
    res = asyncio.run(trigger.maybe_trigger_after_close(tmp_path, ["dbs"]))
    assert res["ok"] is False
    assert "no trigger env" in res["error"]
    assert res.get("conflict") is None


def test_maybe_trigger_nothing_staged_returns_none(tmp_path, monkeypatch):
    """None = the daemon's 'skipped' outcome (timer fired, nothing to
    POST) — the trigger path stayed a no-op."""
    monkeypatch.setenv("MEMOGARDEN_SESSIONS_TRIGGER_ENV", _env_file(tmp_path))
    res = asyncio.run(trigger.maybe_trigger_after_close(tmp_path, ["ghost"]))
    assert res is None
