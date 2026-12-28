"""CLI-ergonomics guards for bridge_agent (issue #6): help exists, bare
invocation is an error, arg mistakes produce usage — never an IndexError
traceback. Every case here exits BEFORE any daemon connection (the
client connects lazily), so these run daemon-free."""

import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent


def run_cli(*args):
    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO) + os.pathsep + env.get("PYTHONPATH", "")
    return subprocess.run(
        [sys.executable, "-m", "memogarden_sessions.bridge_agent", *args],
        capture_output=True, text=True, env=env, timeout=30,
    )


def test_help_verbs_print_usage_exit_zero():
    for h in ("-h", "--help", "help"):
        r = run_cli(h)
        assert r.returncode == 0, h
        assert "usage: bridge_agent" in r.stdout, h


def test_bare_invocation_is_an_error_not_a_silent_tabs():
    r = run_cli()
    assert r.returncode == 1
    assert "bare invocation is an error" in r.stderr
    assert "usage: bridge_agent" in r.stderr


def test_unknown_verb_names_the_verb():
    r = run_cli("frobnicate", "default")
    assert r.returncode == 1
    assert "unknown verb: frobnicate" in r.stderr


def test_snapshot_dash_arg_is_usage_not_a_traceback():
    r = run_cli("snapshot", "--help", "default")
    assert r.returncode == 1
    assert "bad argument" in r.stderr
    assert "usage: bridge_agent" in r.stderr
    assert "Traceback" not in r.stderr


def test_missing_tab_is_usage_not_a_traceback():
    r = run_cli("snapshot", "default")
    assert r.returncode == 1
    assert "missing arguments" in r.stderr
    assert "Traceback" not in r.stderr


def test_out_without_value_is_an_error():
    r = run_cli("snapshot", "default", "1", "--out")
    assert r.returncode == 1
    assert "--out needs a file argument" in r.stderr


def test_query_missing_args_is_usage_not_a_traceback():
    r = run_cli("query", "default", "1")
    assert r.returncode == 1
    assert "missing arguments" in r.stderr
    assert "Traceback" not in r.stderr


def test_query_bad_limit_is_usage_not_a_traceback():
    r = run_cli("query", "default", "1", "div", "--limit", "abc")
    assert r.returncode == 1
    assert "bad argument" in r.stderr
    assert "Traceback" not in r.stderr


def test_query_unknown_flag_is_usage():
    r = run_cli("query", "default", "1", "div", "--frob")
    assert r.returncode == 1
    assert "unknown flag: --frob" in r.stderr


def test_query_value_flag_without_value_is_usage():
    r = run_cli("query", "default", "1", "div", "--attrs")
    assert r.returncode == 1
    assert "--attrs needs a value" in r.stderr


def test_wait_for_no_condition_is_usage():
    r = run_cli("wait_for", "default", "1")
    assert r.returncode == 1
    assert "exactly one" in r.stderr


def test_wait_for_two_conditions_is_usage():
    r = run_cli("wait_for", "default", "1", "--text", "a", "--selector", "#b")
    assert r.returncode == 1
    assert "exactly one" in r.stderr


def test_wait_for_bad_timeout_is_usage_not_a_traceback():
    r = run_cli("wait_for", "default", "1", "--text", "a", "--timeout", "zzz")
    assert r.returncode == 1
    assert "bad argument" in r.stderr
    assert "Traceback" not in r.stderr


def test_screenshot_missing_args_is_usage_not_a_traceback():
    r = run_cli("screenshot", "default")
    assert r.returncode == 1
    assert "missing arguments" in r.stderr
    assert "Traceback" not in r.stderr


def test_screenshot_bad_clip_is_usage_not_a_traceback():
    r = run_cli("screenshot", "default", "1", "--clip", "1,2,3")
    assert r.returncode == 1
    assert "--clip needs x,y,w,h" in r.stderr


def test_screenshot_nonnumeric_clip_is_usage_not_a_traceback():
    r = run_cli("screenshot", "default", "1", "--clip", "1,2,x,y")
    assert r.returncode == 1
    assert "bad --clip" in r.stderr
    assert "Traceback" not in r.stderr


# ---- click --real (issue #28): flag parsing is daemon-free too — the
# parse errors below exit before any socket connect

def test_click_unknown_flag_is_usage_not_a_traceback():
    r = run_cli("click", "default", "1", "#sel", "--bogus")
    assert r.returncode == 1
    assert "unknown flag: --bogus" in r.stderr
    assert "Traceback" not in r.stderr


def test_click_real_without_target_is_usage_not_a_traceback():
    r = run_cli("click", "default", "1", "--real")
    assert r.returncode == 1
    assert "missing arguments" in r.stderr
    assert "Traceback" not in r.stderr


# ---- save_page (save-page slice R5): the parse errors below exit before
# any daemon connection (the client connects lazily)

def test_save_page_missing_args_is_usage_not_a_traceback():
    r = run_cli("save_page", "default")
    assert r.returncode == 1
    assert "missing arguments" in r.stderr
    assert "usage: bridge_agent" in r.stderr
    assert "Traceback" not in r.stderr


def test_save_page_unknown_flag_is_usage():
    r = run_cli("save_page", "default", "1", "--frob")
    assert r.returncode == 1
    assert "unknown flag: --frob" in r.stderr
    assert "Traceback" not in r.stderr


def test_save_page_value_flag_without_value_is_usage():
    r = run_cli("save_page", "default", "1", "--mode")
    assert r.returncode == 1
    assert "--mode needs a value" in r.stderr
    assert "Traceback" not in r.stderr


def test_save_page_annotation_bad_json_is_usage():
    r = run_cli("save_page", "default", "1", "--annotation", "{not json")
    assert r.returncode == 1
    assert "annotation is not valid JSON" in r.stderr
    assert "usage: bridge_agent" in r.stderr
    assert "Traceback" not in r.stderr


def test_save_page_bad_tab_int_is_usage_not_a_traceback():
    r = run_cli("save_page", "default", "xx")
    assert r.returncode == 1
    assert "bad argument" in r.stderr
    assert "Traceback" not in r.stderr


def test_save_page_flags_and_defaults_reach_the_daemon(tmp_path):
    """Full CLI chain against a fake daemon.sock: --mode/--name/--annotation
    parse and ride the request (actor stays client-stamped 'agent' from
    _call); defaults are mode=mhtml with NO name/annotation keys; the verb
    result is printed as JSON on stdout."""
    import asyncio
    import json as _json
    import threading

    root = tmp_path / "root"
    root.mkdir()
    sock_path = str(root / "daemon.sock")
    requests: list[dict] = []
    ready = threading.Event()

    def serve():
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)

        async def run():
            async def client(reader, writer):
                line = await reader.readline()
                requests.append(_json.loads(line))
                result = {"ok": True, "mode": "mhtml", "filename": "x.mhtml",
                          "filenames": ["x.mhtml"], "resources": 0}
                writer.write((_json.dumps({"ok": True, "result": result}) + "\n").encode())
                await writer.drain()
                writer.close()
            server = await asyncio.start_unix_server(client, sock_path)
            ready.set()
            async with server:
                await server.serve_forever()

        loop.run_until_complete(run())

    threading.Thread(target=serve, daemon=True).start()
    assert ready.wait(timeout=5), "fake daemon did not start"

    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO) + os.pathsep + env.get("PYTHONPATH", "")
    env["MEMOGARDEN_SESSIONS_ROOT"] = str(root)

    def cli(*args):
        return subprocess.run(
            [sys.executable, "-m", "memogarden_sessions.bridge_agent", *args],
            capture_output=True, text=True, env=env, timeout=30,
        )

    # explicit flags: everything rides the request
    r = cli("save_page", "s", "2", "--mode", "html", "--name", "Doc",
            "--annotation", '{"wa_chat_jid": "4915111@c.us"}')
    assert r.returncode == 0, r.stderr
    assert len(requests) == 1
    req = requests[0]
    assert req["verb"] == "save_page"
    p = req["params"]
    assert p["actor"] == "agent"  # client-asserted actor (_call stamps it)
    assert p["session"] == "s" and p["tab"] == 2
    assert p["mode"] == "html"
    assert p["name"] == "Doc"
    assert p["annotation"] == {"wa_chat_jid": "4915111@c.us"}
    # the verb result is the printed JSON
    out = _json.loads(r.stdout)
    assert out == {"ok": True, "mode": "mhtml", "filename": "x.mhtml",
                   "filenames": ["x.mhtml"], "resources": 0}

    # defaults: mode=mhtml; name/annotation keys ABSENT (no nulls)
    r2 = cli("save_page", "s", "2")
    assert r2.returncode == 0, r2.stderr
    p2 = requests[1]["params"]
    assert p2["mode"] == "mhtml"
    assert "name" not in p2
    assert "annotation" not in p2
    assert _json.loads(r2.stdout)["ok"] is True


# ---- agent-surface slice (2026-12-28): new_tab strict scanning, tabs
# --compact, BridgeError one-line. The usage-error cases below exit
# BEFORE any daemon connection; the wire cases run against a fake
# daemon.sock (test_save_page pattern).

def test_new_tab_unknown_flag_is_usage_not_a_omnibox_search():
    """`new_tab default --verb X` must error loudly — the old bypass fed the
    literal --verb to the omnibox (DuckDuckGo searched the flag string)."""
    r = run_cli("new_tab", "default", "--verb", "x")
    assert r.returncode == 1
    assert "unknown flag: --verb" in r.stderr
    assert "Traceback" not in r.stderr


def test_new_tab_value_flag_without_value_is_usage():
    r = run_cli("new_tab", "default", "--url")
    assert r.returncode == 1
    assert "--url needs a value" in r.stderr
    assert "Traceback" not in r.stderr


def test_new_tab_url_given_twice_is_usage():
    r = run_cli("new_tab", "default", "https://a.example/", "--url", "https://b.example/")
    assert r.returncode == 1
    assert "url given twice" in r.stderr
    assert "Traceback" not in r.stderr


def test_new_tab_too_many_positionals_is_usage():
    r = run_cli("new_tab", "default", "https://a.example/", "reason", "extra")
    assert r.returncode == 1
    assert "too many arguments" in r.stderr
    assert "Traceback" not in r.stderr


def _serve_fake_daemon(sock_path, requests, make_result, delay=0.0):
    """One-connection-at-a-time fake daemon.sock (save_page test pattern):
    records requests, replies make_result(req) -> full envelope after
    `delay` seconds (a slow reply simulates a daemon whose verb is still
    working — the socket must outwait it when the caller says BLOCKING)."""
    import asyncio
    import json as _json
    import threading

    ready = threading.Event()

    def serve():
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)

        async def run():
            async def client(reader, writer):
                line = await reader.readline()
                req = _json.loads(line)
                requests.append(req)
                if delay:
                    await asyncio.sleep(delay)
                writer.write((_json.dumps(make_result(req)) + "\n").encode())
                await writer.drain()
                writer.close()
            server = await asyncio.start_unix_server(client, sock_path)
            ready.set()
            async with server:
                await server.serve_forever()

        loop.run_until_complete(run())

    threading.Thread(target=serve, daemon=True).start()
    assert ready.wait(timeout=5), "fake daemon did not start"


def _cli_with_root(root):
    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO) + os.pathsep + env.get("PYTHONPATH", "")
    env["MEMOGARDEN_SESSIONS_ROOT"] = str(root)

    def cli(*args):
        return subprocess.run(
            [sys.executable, "-m", "memogarden_sessions.bridge_agent", *args],
            capture_output=True, text=True, env=env, timeout=30,
        )
    return cli


def test_new_tab_flags_and_positionals_reach_the_daemon(tmp_path):
    import json as _json
    root = tmp_path / "root"
    root.mkdir()
    requests: list[dict] = []
    _serve_fake_daemon(str(root / "daemon.sock"), requests,
                       lambda req: {"ok": True, "result": {"tab": 7, "control": "agent"}})
    cli = _cli_with_root(root)

    # flag aliases
    r = cli("new_tab", "s", "--url", "https://x.example/", "--reason", "for the probe")
    assert r.returncode == 0, r.stderr
    p = requests[0]["params"]
    assert p["session"] == "s" and p["url"] == "https://x.example/"
    assert p["reason"] == "for the probe"
    assert _json.loads(r.stdout) == {"tab": 7, "control": "agent"}

    # bare positional form still works (back-compat)
    r2 = cli("new_tab", "s", "https://y.example/", "another reason")
    assert r2.returncode == 0, r2.stderr
    p2 = requests[1]["params"]
    assert p2["url"] == "https://y.example/" and p2["reason"] == "another reason"

    # flags only, no session positional → default session
    r3 = cli("new_tab", "--url", "https://z.example/")
    assert r3.returncode == 0, r3.stderr
    assert requests[2]["params"]["session"] == "default"
    assert requests[2]["params"]["url"] == "https://z.example/"
    assert "reason" not in requests[2]["params"]


def test_tabs_compact_renders_id_control_title_url_tsv(tmp_path):
    root = tmp_path / "root"
    root.mkdir()
    requests: list[dict] = []
    rows = {"tabs": [
        {"id": 1, "control": "open", "title": "Docs", "url": "https://docs.example/"},
        {"id": 2, "control": "agent", "title": "Scratch tab",
         "url": "file:///tmp/x.html", "loading": True, "active": True},
    ], "activeId": 2, "session": "s"}
    _serve_fake_daemon(str(root / "daemon.sock"), requests,
                       lambda req: {"ok": True, "result": rows})
    cli = _cli_with_root(root)

    r = cli("tabs", "s", "--compact")
    assert r.returncode == 0, r.stderr
    lines = r.stdout.strip().splitlines()
    assert lines == [
        "1\topen\tDocs\thttps://docs.example/",
        "2\tagent\tScratch tab\tfile:///tmp/x.html",
    ]

    # default (no --compact) stays full JSON
    r2 = cli("tabs", "s")
    assert r2.returncode == 0, r2.stderr
    import json as _json
    assert _json.loads(r2.stdout) == rows


def test_bridge_error_is_one_line_no_traceback(tmp_path):
    """The daemon's error message IS the content: one `bridge_agent: …`
    line on stderr, exit 1 — no agent-side traceback (agent-surface
    slice; the generic-"request failed" shape is gone with it)."""
    root = tmp_path / "root"
    root.mkdir()
    requests: list[dict] = []
    _serve_fake_daemon(str(root / "daemon.sock"), requests,
                       lambda req: {"ok": False, "error": "no such tab 9"})
    cli = _cli_with_root(root)
    r = cli("screenshot", "s", "9")
    assert r.returncode == 1
    assert r.stderr.strip() == "bridge_agent: no such tab 9"
    assert "Traceback" not in r.stderr
    assert "request failed" not in r.stderr


def test_fetch_flags_and_positionals_reach_the_daemon(tmp_path):
    """fetch (agent-surface slice #4): url positional + --max-bytes parse
    and ride the request; --max-bytes is optional (absent when unset)."""
    root = tmp_path / "root"
    root.mkdir()
    requests: list[dict] = []
    _serve_fake_daemon(str(root / "daemon.sock"), requests,
                       lambda req: {"ok": True, "result": {
                           "status": 200, "ok": True,
                           "contentType": "application/javascript",
                           "body": "const a=1;", "bytes": 10, "total": 10,
                           "truncated": False, "url": "https://x.example/a.js"}})
    cli = _cli_with_root(root)

    r = cli("fetch", "s", "2", "https://x.example/a.js", "--max-bytes", "4096")
    assert r.returncode == 0, r.stderr
    p = requests[0]["params"]
    assert p["session"] == "s" and p["tab"] == 2
    assert p["url"] == "https://x.example/a.js"
    assert p["max_bytes"] == 4096
    import json as _json
    out = _json.loads(r.stdout)
    assert out["status"] == 200 and out["truncated"] is False

    # default: no max_bytes key rides the wire
    r2 = cli("fetch", "s", "2", "https://x.example/b.js")
    assert r2.returncode == 0, r2.stderr
    assert "max_bytes" not in requests[1]["params"]


def test_fetch_missing_args_is_usage_not_a_traceback():
    r = run_cli("fetch", "default", "1")
    assert r.returncode == 1
    assert "missing arguments" in r.stderr
    assert "Traceback" not in r.stderr


def test_fetch_unknown_flag_is_usage():
    r = run_cli("fetch", "default", "1", "https://x/", "--frob")
    assert r.returncode == 1
    assert "unknown flag: --frob" in r.stderr
    assert "Traceback" not in r.stderr


# ---- daemon ensure (agent-surface slice #5): auto-spawn on first call.
# These run the REAL daemon (worktree code) against a scratch root —
# cleanup kills the spawned daemon by its recorded pid.

def test_daemon_auto_spawns_on_first_agent_call(tmp_path):
    import json as _json
    import os as _os
    import signal as _signal
    import time as _time
    root = tmp_path / "root"
    root.mkdir()
    cli = _cli_with_root(root)
    spawned_pid = None
    try:
        assert not (root / "daemon.sock").exists()
        r = cli("sessions")
        assert r.returncode == 0, r.stderr
        # the call COMPLETED against the auto-spawned daemon
        assert _json.loads(r.stdout) == {"sessions": []}
        assert (root / "daemon.sock").exists(), "daemon was auto-spawned"
        spawned_pid = int((root / "daemon.pid").read_text().strip())

        # a SECOND call reaches the same daemon (no re-spawn)
        r2 = cli("sessions")
        assert r2.returncode == 0, r2.stderr
        assert _json.loads(r2.stdout) == {"sessions": []}
        assert int((root / "daemon.pid").read_text().strip()) == spawned_pid
    finally:
        if spawned_pid is not None:
            try:
                _os.kill(spawned_pid, _signal.SIGTERM)
                for _ in range(50):
                    try:
                        _os.kill(spawned_pid, 0)
                        _time.sleep(0.1)
                    except ProcessLookupError:
                        break
                else:
                    _os.kill(spawned_pid, _signal.SIGKILL)
            except ProcessLookupError:
                pass


def test_daemon_spawn_failure_is_one_line_bridge_error(tmp_path):
    """Unspawnable root (a FILE where the sessions root must be a dir): the
    auto-spawn attempt fails and the verb surfaces a one-line BridgeError
    — no traceback, exit 1 (the Phase E rendering composes)."""
    root = tmp_path / "rootfile"
    root.write_text("not a directory")
    cli = _cli_with_root(root)
    r = cli("sessions")
    assert r.returncode == 1
    assert "bridge daemon unreachable" in r.stderr
    assert "Traceback" not in r.stderr


# ---- BLOCKING sentinel (agent-surface follow-up, 2026-12-28): the
# 2026-11-30 "blocking use" fix was a no-op — `_timeout or self.timeout`
# and its ternary rewrite were identical for None, so a blocking `use`
# (wait=None) died at the 10s constructor default while the daemon kept
# the queued ask. None now means "unspecified" (layering table); the
# sentinel carries "no timeout, wait for the operator's release".

def test_blocking_use_survives_a_slow_daemon(tmp_path):
    """wait=None `use` must STILL receive its reply when the daemon takes
    ~12s (the operator's release can be arbitrarily late) — not die at
    the 10s default with a socket timeout."""
    import time as _time
    from memogarden_sessions.bridge_agent import BridgeAgent

    root = tmp_path / "root"
    root.mkdir()
    requests: list[dict] = []
    _serve_fake_daemon(str(root / "daemon.sock"), requests,
                       lambda req: {"ok": True, "result": {"control": "operator"}},
                       delay=12.0)
    a = BridgeAgent(root=root / "daemon.sock")
    started = _time.monotonic()
    res = a.use("s", 1)  # wait=None → BLOCKING → settimeout(None)
    elapsed = _time.monotonic() - started
    assert res == {"control": "operator"}, "the 12s-slow reply must arrive"
    assert elapsed > 10.5, f"call survived past the old 10s default ({elapsed:.1f}s)"
    assert elapsed < 20.0, f"bounded ({elapsed:.1f}s)"
    assert requests[0]["verb"] == "use"
    assert requests[0]["params"]["wait"] is None


def test_unspecified_verb_uses_its_budget_table(tmp_path):
    """A verb that omits _timeout (None) gets its VERB_BUDGETS_S budget —
    pinned by patching the table to 1.2s against a daemon that never
    replies in that window: the call must time out at the TABLE value,
    not the 10s constructor default, and not block forever."""
    import time as _time
    from memogarden_sessions.bridge_agent import BridgeAgent

    root = tmp_path / "root"
    root.mkdir()
    requests: list[dict] = []
    _serve_fake_daemon(str(root / "daemon.sock"), requests,
                       lambda req: {"ok": True, "result": {}},
                       delay=30.0)  # reply lands long after the budget
    a = BridgeAgent(root=root / "daemon.sock")
    old = BridgeAgent.VERB_BUDGETS_S.get("tabs")
    BridgeAgent.VERB_BUDGETS_S["tabs"] = 1.2
    try:
        started = _time.monotonic()
        try:
            a.tabs("s")
            raise AssertionError("should have timed out at the table budget")
        except TimeoutError:  # socket.timeout IS TimeoutError (py3.10+)
            pass
        elapsed = _time.monotonic() - started
        assert 1.0 <= elapsed < 3.0, f"timed out at the table budget ({elapsed:.1f}s)"
    finally:
        BridgeAgent.VERB_BUDGETS_S["tabs"] = old


# ---- drain_status (slice 4): daemon-local capture/drain truth. The
# usage-error cases exit BEFORE any daemon connection; the wire case runs
# against a fake daemon.sock (the new_tab/fetch test pattern).

def test_drain_status_budget_pinned():
    """~10s local-call budget (the tabs class) — daemon-local verb, no
    shell hop to outwait."""
    from memogarden_sessions.bridge_agent import BridgeAgent
    assert BridgeAgent.VERB_BUDGETS_S.get("drain_status") == 11.0


def test_drain_status_rides_the_daemon_and_prints_json(tmp_path):
    """No session arg: the verb rides with NO session key (the daemon
    answers for everything — no implicit 'default'); an explicit session
    rides as params.session; the daemon response prints as JSON."""
    import json as _json
    root = tmp_path / "root"
    root.mkdir()
    requests: list[dict] = []
    payload = {
        "daemon": {"pid": 4242, "started_at": "2026-12-29T00:00:00Z",
                   "root": "/tmp/root"},
        "sessions": {"dbs": {"staged": ["a.pdf"], "dirs": ["downloads"],
                             "pending_drain_timer": False,
                             "last_trigger": None}},
    }
    _serve_fake_daemon(str(root / "daemon.sock"), requests,
                       lambda req: {"ok": True, "result": payload})
    cli = _cli_with_root(root)

    r = cli("drain_status")
    assert r.returncode == 0, r.stderr
    assert requests[0]["verb"] == "drain_status"
    assert requests[0]["params"]["actor"] == "agent"
    assert "session" not in requests[0]["params"]
    assert _json.loads(r.stdout) == payload

    r2 = cli("drain_status", "dbs")
    assert r2.returncode == 0, r2.stderr
    assert requests[1]["params"]["session"] == "dbs"
    assert _json.loads(r2.stdout) == payload


def test_drain_status_usage_guards():
    """Strict CLI: a stray --flag is an unknown-flag usage error, two
    positionals are too many — both exit before any daemon connection."""
    r = run_cli("drain_status", "--frob")
    assert r.returncode == 1
    assert "unknown flag: --frob" in r.stderr
    assert "Traceback" not in r.stderr

    r2 = run_cli("drain_status", "a", "b")
    assert r2.returncode == 1
    assert "too many arguments" in r2.stderr
    assert "Traceback" not in r2.stderr
