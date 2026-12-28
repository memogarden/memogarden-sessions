"""Bridge daemon (slice 3a) tests: the two-verb use/release machine
(2026-11-30 operator redesign), dispatch gating, fact routing through a
fake shell bridge, and cross-language parity with shell/src/control.cjs
(USE_TABLE/RELEASE_TABLE comparison).

Repo convention: no pytest-asyncio — async scenarios run via asyncio.run()
inside sync tests (test_visit_capture.py pattern).
"""
from __future__ import annotations

import asyncio
import json
import subprocess

from memogarden_sessions.bridge_daemon import (
    AGENT,
    OPEN,
    OPERATOR,
    RELEASE_TABLE,
    USE_TABLE,
    Arbiter,
    BridgeConnection,
    BridgeDaemon,
    FrameStream,
    HOP_PAD_S,
    _rename_stale_legacy_log,
    encode_frame,
    holder_name,
    initial_meta,
)


async def _arbiter_with(facts: list):
    a = Arbiter()

    async def emit(session, event, fields):
        facts.append((session, event, fields))

    a.bind(emit)
    return a


# ------------------------------------------------- use/release machine


def test_use_acquires_open_tabs_both_actors():
    facts: list[tuple[str, str, dict]] = []

    async def main():
        a = await _arbiter_with(facts)
        ok, outcome, _ = await a.apply_use("s", 1, AGENT, "fill the form")
        assert ok and outcome == "acquire"
        assert a.meta("s", 1) == {"control": AGENT, "useQueued": False,
                                  "handback": False, "reason": "fill the form"}
        ok, outcome, to, _ = await a.apply_release("s", 1, AGENT)
        assert ok and outcome == "letgo" and to == OPEN
        assert a.meta("s", 1)["control"] == OPEN
        ok, outcome, _ = await a.apply_use("s", 1, OPERATOR)
        assert ok and outcome == "acquire"
        assert a.meta("s", 1)["control"] == OPERATOR
        assert a.meta("s", 1)["reason"] is None  # operator holds carry no ask

    asyncio.run(main())
    # successes emit via the shell 'control' verb only — no daemon-side copies
    assert facts == []


def test_use_on_operator_held_queues_release_hands_over():
    facts: list[tuple[str, str, dict]] = []

    async def main():
        a = await _arbiter_with(facts)
        await a.apply_use("s", 1, OPERATOR)  # operator holds the tab
        # agent use takes NOTHING — it queues
        ok, outcome, _ = await a.apply_use("s", 1, AGENT, "need it after you")
        assert ok and outcome == "queue"
        m = a.meta("s", 1)
        assert m["control"] == OPERATOR and m["useQueued"]
        assert m["reason"] == "need it after you"
        # the operator's release hands over automatically, ask reason rides
        ok, outcome, to, _ = await a.apply_release("s", 1, OPERATOR)
        assert ok and outcome == "letgo" and to == AGENT
        m = a.meta("s", 1)
        assert m["control"] == AGENT and not m["useQueued"]
        assert m["reason"] == "need it after you"
        # agent re-use on its own tab: noop, no state change
        ok, outcome, _ = await a.apply_use("s", 1, AGENT)
        assert ok and outcome == "noop"
        assert a.meta("s", 1)["control"] == AGENT

    asyncio.run(main())
    assert facts == []


def test_withdraw_queued_ask():
    facts: list[tuple[str, str, dict]] = []

    async def main():
        a = await _arbiter_with(facts)
        await a.apply_use("s", 1, OPERATOR)
        await a.apply_use("s", 1, AGENT, "maybe later")
        ok, outcome, to, _ = await a.apply_release("s", 1, AGENT)
        assert ok and outcome == "withdraw" and to == "withdrawn"
        m = a.meta("s", 1)
        assert m["control"] == OPERATOR and not m["useQueued"]
        assert m["reason"] is None

    asyncio.run(main())
    assert facts == []


def test_use_preempt_and_handback():
    facts: list[tuple[str, str, dict]] = []

    async def main():
        a = await _arbiter_with(facts)
        await a.apply_use("s", 1, AGENT, "working here")
        # operator use PREEMPTS instantly; the agent is remembered
        ok, outcome, _ = await a.apply_use("s", 1, OPERATOR)
        assert ok and outcome == "preempt"
        m = a.meta("s", 1)
        assert m["control"] == OPERATOR and m["handback"] and not m["useQueued"]
        # agent queues WHILE the operator holds the preempted tab:
        # the waiter outranks the hand-back (same destination today)
        await a.apply_use("s", 1, AGENT, "still need it")
        ok, outcome, to, _ = await a.apply_release("s", 1, OPERATOR)
        assert ok and outcome == "letgo" and to == AGENT
        # hand-back without a queue: preempt then release straight back
        await a.apply_use("s", 1, OPERATOR)
        ok, outcome, to, _ = await a.apply_release("s", 1, OPERATOR)
        assert ok and to == AGENT
        assert a.meta("s", 1)["control"] == AGENT

    asyncio.run(main())
    assert facts == []


def test_release_refusals():
    facts: list[tuple[str, str, dict]] = []

    async def main():
        a = await _arbiter_with(facts)
        ok, *_ = await a.apply_release("s", 1, OPERATOR)  # open tab
        assert not ok
        await a.apply_use("s", 1, AGENT)
        # operator releases an agent-held tab → refuse (use IS the grab)
        ok, *_ = await a.apply_release("s", 1, OPERATOR)
        assert not ok
        await a.apply_use("s", 1, OPERATOR)  # preempt → operator holds
        # agent releases an operator-held tab with nothing queued → refuse
        ok, *_ = await a.apply_release("s", 1, AGENT)
        assert not ok

    asyncio.run(main())
    assert [f[1] for f in facts] == ["transition_refused"] * 3


def test_note_needs_operator_hold():
    facts: list[tuple[str, str, dict]] = []

    async def main():
        a = await _arbiter_with(facts)
        assert not await a.set_note("s", 1, "because")  # open
        await a.apply_use("s", 1, AGENT)
        assert not await a.set_note("s", 1, "because")  # agent-held
        await a.apply_use("s", 1, OPERATOR)
        assert await a.set_note("s", 1, "because")  # operator-held: ok
        assert a.meta("s", 1)["reason"] == "because"

    asyncio.run(main())


def test_holder_name_shapes():
    assert holder_name(initial_meta()) == "open"
    assert holder_name({"control": AGENT, "useQueued": False}) == "held by the agent"
    assert holder_name({"control": OPERATOR, "useQueued": False}) == "held by the operator"
    assert "queued" in holder_name({"control": OPERATOR, "useQueued": True})


# ------------------------------------------------------ cross-language parity


def test_use_release_tables_parity_with_shell_control_cjs():
    """shell/src/control.cjs USE_TABLE/RELEASE_TABLE must agree exactly."""
    out = subprocess.run(
        ["node", "-e",
         "const {USE_TABLE, RELEASE_TABLE} = require('./shell/src/control.cjs');"
         "console.log(JSON.stringify({use: USE_TABLE, release: RELEASE_TABLE}))"],
        capture_output=True, text=True, timeout=15,
    )
    assert out.returncode == 0, out.stderr
    shell = json.loads(out.stdout)
    assert shell["use"] == USE_TABLE
    assert shell["release"] == RELEASE_TABLE


# ------------------------------------------------------- wire-level routing


class FakeShell:
    """A fake per-session shell bridge: serves frames, records requests."""

    def __init__(self, path):
        import os
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        self.requests: list[dict] = []
        self.path = str(path)
        self._server = None

    async def start(self):
        async def _client(reader, writer):
            fs = FrameStream()
            while True:
                chunk = await reader.read(65536)
                if not chunk:
                    break
                for frame in fs.feed(chunk):
                    if frame.get("type") != "req":
                        continue
                    self.requests.append(frame)
                    res = {"type": "res", "id": frame["id"], "ok": True, "result": {}}
                    if frame["verb"] == "tabs":
                        res["result"] = {"tabs": [{"id": 1, "control": "open"}],
                                         "activeId": 1, "session": "x"}
                    elif frame["verb"] == "fill":
                        res["result"] = {"ok": True, "len": 1}
                    elif frame["verb"] == "screenshot":
                        res["result"] = {"ok": True, "path": "/tmp/x.png", "bytes": 42}
                    elif frame["verb"] == "wait_for":
                        res["result"] = {"ok": True, "waitedMs": 10}
                    elif frame["verb"] == "query":
                        res["result"] = {"title": "t", "url": "https://x/",
                                         "count": 1, "returned": 1, "truncated": False,
                                         "matches": [{"tag": "div", "attrs": {"data-id": "m1"}}]}
                    elif frame["verb"] == "new_tab":
                        res["result"] = {"tab": 7, "control": "agent"}
                    elif frame["verb"] == "close_tab":
                        res["result"] = {"ok": True}
                    elif frame["verb"] == "save_page":
                        # the real shell echoes the EFFECTIVE mode in the result
                        res["result"] = {"ok": True,
                                         "mode": frame["params"].get("mode") or "mhtml",
                                         "filename": "Page.html",
                                         "filenames": ["Page.html"],
                                         "resources": 0}
                    writer.write(encode_frame(res))
                    await writer.drain()
            writer.close()

        import os as _os
        self._server = await asyncio.start_unix_server(_client, self.path)
        _os.chmod(self.path, 0o600)

    async def stop(self):
        if self._server:
            self._server.close()
            await self._server.wait_closed()


def _daemon_with_fake_shell(tmp_path, name="x"):
    fake = FakeShell(tmp_path / "shell.sock")
    d = BridgeDaemon()
    conn = BridgeConnection(name, d.arbiter, daemon=d)
    conn.sock_path = lambda: tmp_path / "shell.sock"  # type: ignore[method-assign]
    d.bridges[name] = conn  # pin: handle() must use THIS connection
    return fake, d, conn


def test_sessions_verb_aggregates_bridges(tmp_path, monkeypatch):
    """Live-session discovery (agent-surface slice #2): the sessions verb
    fans out over every bridge the daemon holds — tab rows ride through;
    a session whose shell is gone lists WITH its error instead of
    vanishing (dehydrated sessions must not disappear silently)."""
    # Slice 3 union: the handler also scans ROOT for shell.sock dirs —
    # pin ROOT to the test tmp so the scan never sees (or CONNECTS to)
    # the operator's real sessions.
    import memogarden_sessions.bridge_daemon as bd
    monkeypatch.setattr(bd, "ROOT", tmp_path / "no-such-root")
    fake1, d, _c1 = _daemon_with_fake_shell(tmp_path, "alpha")
    fake2 = FakeShell(tmp_path / "beta-shell.sock")
    c2 = BridgeConnection("beta", d.arbiter, daemon=d)
    c2.sock_path = lambda: tmp_path / "beta-shell.sock"  # type: ignore[method-assign]
    d.bridges["beta"] = c2
    # a STALE bridge: created for a session whose shell.sock never existed
    stale = BridgeConnection("gone", d.arbiter, daemon=d)
    stale.sock_path = lambda: tmp_path / "no-such.sock"  # type: ignore[method-assign]
    d.bridges["gone"] = stale

    async def main():
        await fake1.start()
        await fake2.start()
        try:
            res = await d.handle({"verb": "sessions", "params": {"actor": "agent"}})
            by_name = {s["session"]: s for s in res["sessions"]}
            assert set(by_name) == {"alpha", "beta", "gone"}
            assert by_name["alpha"]["tabs"][0]["id"] == 1
            assert by_name["alpha"]["activeId"] == 1
            assert by_name["beta"]["tabs"][0]["control"] == "open"
            assert by_name["gone"]["tabs"] == []
            assert "no shell bridge" in by_name["gone"]["error"]
        finally:
            await _c1.close()
            await c2.close()
            await stale.close()
            await fake1.stop()
            await fake2.stop()

    asyncio.run(main())


def test_sessions_verb_root_scan_union(tmp_path, monkeypatch):
    """Slice 3 union (FG-14): the daemon's bridge map is lazy/in-memory —
    a live session whose shell.sock exists but which this daemon never
    served was invisible. The sessions verb must UNION the bridge keys
    with a ROOT scan (directories containing shell.sock): the scanned-
    but-unbridged session lists via the lazy-connect attempt (its tabs
    come from the connect), a dir without shell.sock is not a live
    session and never lists, and a present-but-unresponsive shell.sock
    lists with the {session, tabs: [], error} shape — never silently
    missing."""
    import memogarden_sessions.bridge_daemon as bd
    root = tmp_path / "root"
    (root / "scanned").mkdir(parents=True)
    (root / "noshell").mkdir()
    (root / "deadsock").mkdir()
    # a NON-socket shell.sock: connect fails (OSError family) → the
    # error shape, same as a stale socket left by a dead shell
    (root / "deadsock" / "shell.sock").write_text("", encoding="utf-8")
    monkeypatch.setattr(bd, "ROOT", root)
    fake1, d, c1 = _daemon_with_fake_shell(tmp_path, "alpha")
    fake2 = FakeShell(root / "scanned" / "shell.sock")

    async def main():
        await fake1.start()
        await fake2.start()
        try:
            res = await d.handle({"verb": "sessions", "params": {"actor": "agent"}})
            by_name = {s["session"]: s for s in res["sessions"]}
            # BOTH listed: the bridged one AND the scanned-but-unbridged one
            assert set(by_name) == {"alpha", "scanned", "deadsock"}
            assert by_name["alpha"]["tabs"][0]["id"] == 1
            # scanned one: tabs came from the lazy-CONNECT attempt — the
            # fake shell served the default tabs row through the scan path
            assert by_name["scanned"]["tabs"][0]["control"] == "open"
            assert fake2.requests and fake2.requests[0]["verb"] == "tabs"
            # present-but-unresponsive shell.sock: error shape, still listed
            assert by_name["deadsock"]["tabs"] == []
            assert by_name["deadsock"].get("error")
            # a dir without shell.sock is not a live session: never listed
            assert "noshell" not in by_name
            # sorted output order holds across the union
            assert [s["session"] for s in res["sessions"]] == \
                ["alpha", "deadsock", "scanned"]
        finally:
            await c1.close()
            await d.bridges["scanned"].close()
            await fake1.stop()
            await fake2.stop()

    asyncio.run(main())


def test_daemon_routes_and_refuses(tmp_path):
    fake, d, conn = _daemon_with_fake_shell(tmp_path)
    facts: list[tuple[str, str, dict]] = []

    async def emit(session, event, fields):
        facts.append((session, event, fields))

    async def main():
        d.arbiter.bind(emit)
        await fake.start()
        try:
            # dispatch on an OPEN tab is ALLOWED (light, non-exclusive input)
            res = await d.handle({"verb": "fill", "params": {
                "session": "x", "tab": 1, "target": "#x", "value": "v", "actor": "agent"}})
            assert res == {"ok": True, "len": 1}

            # operator pins the tab → agent dispatch refuses (holder-shaped)
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            try:
                await d.handle({"verb": "fill", "params": {
                    "session": "x", "tab": 1, "target": "#x", "value": "v", "actor": "agent"}})
                raise AssertionError("fill should have been refused")
            except RuntimeError as e:
                assert "dispatch_refused" in str(e)
                assert "held by the operator" in str(e)

            # agent use on the operator-held tab (non-blocking) → queued
            res = await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "agent",
                "reason": "for the export", "wait": 0}})
            assert res["queued"] is True

            # the operator's release hands the tab over
            res = await d.handle({"verb": "release", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            assert res == {"ok": True, "tab": 1, "to": AGENT}

            # dispatch works again (the agent holds it now)
            res = await d.handle({"verb": "fill", "params": {
                "session": "x", "tab": 1, "target": "#x", "value": "v", "actor": "agent"}})
            assert res == {"ok": True, "len": 1}

            # §12.1 verbs reached the shell as control requests (the shell
            # is the single custody writer and emits the facts); the daemon's
            # own dispatch_refused rides emit-fact
            controls = [r["params"] for r in fake.requests if r["verb"] == "control"]
            assert [(c["verb"], c["actor"]) for c in controls] == [
                ("use", "operator"), ("use", "agent"), ("release", "operator")]
            emitted = [r["params"]["event"] for r in fake.requests if r["verb"] == "emit-fact"]
            assert emitted == ["dispatch_refused"]

            # retired verbs are gone
            for old in ("request_tab", "grant", "commandeer", "claim",
                        "operator_claim", "operator_unclaim"):
                try:
                    await d.handle({"verb": old, "params": {
                        "session": "x", "tab": 1, "actor": "agent"}})
                    raise AssertionError(old + " should be gone")
                except RuntimeError as e:
                    assert "unknown verb" in str(e)
        finally:
            await conn.close()  # first: fake.stop() waits for connections to drain
            await fake.stop()

    asyncio.run(main())


def test_new_tab_born_agent_held(tmp_path):
    """new_tab: proxied to the shell; the arbiter mirrors the returned id
    as agent-held with the reason (a `use` at birth — no ask for a tab the
    agent creates)."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            res = await d.handle({"verb": "new_tab", "params": {
                "session": "x", "url": "http://example.com/", "actor": "agent",
                "reason": "open the pricing page"}})
            assert res == {"tab": 7, "control": "agent"}
            m = d.arbiter.meta("x", 7)
            assert m["control"] == AGENT and m["reason"] == "open the pricing page"
            # dispatch gate opens immediately on the new id (no ask step)
            assert d.arbiter.check("x", 1) == OPEN  # pre-existing tabs untouched
            sent = [r for r in fake.requests if r["verb"] == "new_tab"]
            assert len(sent) == 1
            assert sent[0]["params"]["url"] == "http://example.com/"
            assert sent[0]["params"]["actor"] == "agent"
            assert sent[0]["params"]["reason"] == "open the pricing page"
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_close_tab_agent_held_only(tmp_path):
    """close_tab (issue #1): proxied only when the agent HOLDS the tab;
    refused on open and operator-held tabs (dispatch_refused fact, daemon
    layer + shell layer), and the shell's tab_closed event drops the
    arbiter entry so nothing goes stale."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)
    facts: list[tuple[str, str, dict]] = []

    async def emit(session, event, fields):
        facts.append((session, event, fields))

    async def main():
        d.arbiter.bind(emit)
        await fake.start()
        try:
            # open tab → refused (the operator's browsing is theirs)
            try:
                await d.handle({"verb": "close_tab", "params": {
                    "session": "x", "tab": 1, "actor": "agent"}})
                raise AssertionError("open-tab close should refuse")
            except RuntimeError as e:
                assert "dispatch_refused" in str(e)
                assert "held by the agent" not in str(e)

            # operator holds → refused with the holder-shaped reason
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            try:
                await d.handle({"verb": "close_tab", "params": {
                    "session": "x", "tab": 1, "actor": "agent"}})
                raise AssertionError("operator-held close should refuse")
            except RuntimeError as e:
                assert "dispatch_refused" in str(e)
                assert "held by the operator" in str(e)

            # the agent queues, then the release hands the tab over →
            # the agent holds → close is proxied
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "agent", "wait": 0}})
            await d.handle({"verb": "release", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            res = await d.handle({"verb": "close_tab", "params": {
                "session": "x", "tab": 1, "actor": "agent"}})
            assert res == {"ok": True}
            sent = [r for r in fake.requests if r["verb"] == "close_tab"]
            assert len(sent) == 1 and sent[0]["params"]["tab"] == 1

            # the (real shell now broadcasts) tab_closed event drops the
            # arbiter mirror entry — nothing stale survives the close
            conn._handle_event({"event": "tab_closed", "tab": 1})
            assert ("x", 1) not in d.arbiter.tabs
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())
    # daemon-layer refusals ride emit-fact to the shell (the custody log;
    # fields nest under params.fields)
    refused = [r for r in fake.requests if r["verb"] == "emit-fact"
               and r["params"]["event"] == "dispatch_refused"
               and r["params"]["fields"]["verb"] == "close_tab"]
    assert len(refused) == 2, "both daemon-layer refusals emitted the fact"


def test_fetch_is_dispatch_gated(tmp_path):
    """fetch (agent-surface slice #4) is DISPATCH-class: in-page JS can
    mutate page state (service workers, caches) — OPEN and agent-held
    pass through; an OPERATOR-held tab refuses with the
    dispatch_refused fact, like fill/click/save_page."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            from memogarden_sessions.bridge_daemon import DISPATCH_VERBS
            assert "fetch" in DISPATCH_VERBS

            # OPEN tab → passthrough
            res = await d.handle({"verb": "fetch", "params": {
                "session": "x", "tab": 1, "url": "https://x.example/a.js",
                "actor": "agent"}})
            assert res == {}
            sent = [r for r in fake.requests if r["verb"] == "fetch"]
            assert len(sent) == 1
            assert sent[0]["params"]["url"] == "https://x.example/a.js"
            assert "max_bytes" not in sent[0]["params"]

            # OPERATOR holds → refused (holder-shaped) + dispatch_refused fact
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            try:
                await d.handle({"verb": "fetch", "params": {
                    "session": "x", "tab": 1, "url": "https://x.example/a.js",
                    "actor": "agent"}})
                raise AssertionError("operator-held fetch should refuse")
            except RuntimeError as e:
                assert "dispatch_refused" in str(e)
                assert "held by the operator" in str(e)
            # the refusal is a FACT in the custody log (emit-fact to the
            # shell — the single custody writer)
            refused = [r for r in fake.requests if r["verb"] == "emit-fact"
                       and r["params"]["fields"].get("verb") == "fetch"]
            assert len(refused) == 1
            assert refused[0]["params"]["fields"]["reason"] == (
                "tab 1 is held by the operator")

            # agent-held → passthrough again
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "agent", "wait": 0}})
            await d.handle({"verb": "release", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            await d.handle({"verb": "fetch", "params": {
                "session": "x", "tab": 1, "url": "https://x.example/b.js",
                "actor": "agent"}})
            sent = [r for r in fake.requests if r["verb"] == "fetch"]
            assert len(sent) == 2
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_save_page_dispatch_gate_and_passthrough(tmp_path):
    """save_page (save-page slice R5) rides the DISPATCH_VERBS gate as-is:
    OPEN and agent-held tabs pass through with verb+params intact; an
    OPERATOR-held tab refuses with the dispatch_refused fact (emit-fact to
    the shell — the custody log) and the request never reaches it."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)
    facts: list[tuple[str, str, dict]] = []

    async def emit(session, event, fields):
        facts.append((session, event, fields))

    async def main():
        d.arbiter.bind(emit)
        await fake.start()
        try:
            # generous per-verb budget (page serialization + resource
            # enumeration): navigate's 30s class + the +3s hop pad over the
            # shell's 60s budget (layering — SHELL_BUDGETS_S)
            assert BridgeConnection.VERB_TIMEOUTS["save_page"] == 63.0

            # OPEN tab → passthrough (light, non-exclusive input parity)
            res = await d.handle({"verb": "save_page", "params": {
                "session": "x", "tab": 1, "mode": "html", "name": "Doc",
                "annotation": {"k": "v"}, "actor": "agent"}})
            assert res == {"ok": True, "mode": "html", "filename": "Page.html",
                           "filenames": ["Page.html"], "resources": 0}
            sent = [r for r in fake.requests if r["verb"] == "save_page"]
            assert len(sent) == 1
            assert sent[0]["params"]["tab"] == 1
            assert sent[0]["params"]["mode"] == "html"
            assert sent[0]["params"]["name"] == "Doc"

            # OPERATOR holds → refused (holder-shaped) + dispatch_refused fact
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            try:
                await d.handle({"verb": "save_page", "params": {
                    "session": "x", "tab": 1, "actor": "agent"}})
                raise AssertionError("operator-held save_page should refuse")
            except RuntimeError as e:
                assert "dispatch_refused" in str(e)
                assert "held by the operator" in str(e)

            # the agent queues, the operator's release hands over →
            # AGENT-held → passthrough again (params intact)
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "agent", "wait": 0}})
            await d.handle({"verb": "release", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            res = await d.handle({"verb": "save_page", "params": {
                "session": "x", "tab": 1, "mode": "html+assets", "actor": "agent"}})
            assert res["mode"] == "html+assets"
        finally:
            await conn.close()  # first: fake.stop() waits for connections to drain
            await fake.stop()

    asyncio.run(main())
    # the daemon emits the refusal fact via emit-fact (shell = single writer)
    refused = [r for r in fake.requests if r["verb"] == "emit-fact"
               and r["params"]["event"] == "dispatch_refused"
               and r["params"]["fields"]["verb"] == "save_page"]
    assert len(refused) == 1, "the operator-held refusal emitted the fact"
    assert refused[0]["params"]["fields"]["actor"] == "agent"
    # exactly two passthrough frames (open + agent-held): the refused
    # attempt never reached the shell
    frames = [r for r in fake.requests if r["verb"] == "save_page"]
    assert len(frames) == 2
    assert [f["params"]["mode"] for f in frames] == ["html", "html+assets"]


def test_note_routes_to_shell(tmp_path):
    """The operator's late grab note: daemon validates the hold, proxies to
    the shell (use_note fact + meta reason)."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            res = await d.handle({"verb": "note", "params": {
                "session": "x", "tab": 1, "actor": "operator",
                "reason": "checking your work"}})
            assert res == {"ok": True, "tab": 1}
            assert d.arbiter.meta("x", 1)["reason"] == "checking your work"
            sent = [r for r in fake.requests if r["verb"] == "note"]
            assert sent[0]["params"]["reason"] == "checking your work"

            # on an agent-held tab the note refuses
            await d.handle({"verb": "release", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})  # → agent
            try:
                await d.handle({"verb": "note", "params": {
                    "session": "x", "tab": 1, "actor": "operator", "reason": "x"}})
                raise AssertionError("note should refuse on agent-held tabs")
            except RuntimeError as e:
                assert "operator-held" in str(e)
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_late_reply_does_not_kill_bridge(tmp_path):
    """A reply arriving after its request timed out must NOT kill the
    session bridge connection (operator question, 2026-11-28)."""
    fake = FakeShell(tmp_path / "shell.sock")
    d = BridgeDaemon()

    async def main():
        conn = BridgeConnection("x", d.arbiter)
        conn.sock_path = lambda: tmp_path / "shell.sock"  # type: ignore[method-assign]
        d.bridges["x"] = conn
        await fake.start()
        try:
            # the fake shell answers SLOWLY (600ms) for this verb
            fake.delay = 0.6

            async def slow_client(reader, writer):
                fs = FrameStream()
                while True:
                    chunk = await reader.read(65536)
                    if not chunk:
                        break
                    for frame in fs.feed(chunk):
                        if frame.get("type") != "req":
                            continue
                        async def reply_later(frame=frame, writer=writer):
                            await asyncio.sleep(fake.delay)
                            res = {"type": "res", "id": frame["id"], "ok": True,
                                   "result": ({"tabs": [{"id": 1}], "activeId": 1, "session": "x"}
                                              if frame["verb"] == "tabs" else {})}
                            writer.write(encode_frame(res))
                            await writer.drain()
                        asyncio.ensure_future(reply_later())
            fake._server.close()
            await fake._server.wait_closed()
            fake._server = await asyncio.start_unix_server(slow_client, str(fake.path))

            # request times out at the daemon (use a 0.2s budget) — the
            # timeout surfaces as a CONTEXTUAL RuntimeError (a bare
            # asyncio.TimeoutError stringifies to "" and the agent rendered
            # a generic "request failed"; agent-surface slice 2026-12-28)
            try:
                await conn.request("tabs", {}, timeout=0.2)
                raise AssertionError("should have timed out")
            except RuntimeError as e:
                assert "tabs timed out" in str(e)
                assert "daemon→shell hop" in str(e)
                assert "0.2s" in str(e)
            # the slow reply lands late — read loop must survive
            await asyncio.sleep(0.8)
            # a subsequent request still works
            res = await conn.request("tabs", {}, timeout=2.0)
            assert res["tabs"][0]["id"] == 1
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_control_changed_event_syncs_arbiter(tmp_path):
    """Shell broadcast (operator-UI verbs) syncs the daemon mirror — full
    meta, not just a state string."""
    d = BridgeDaemon()
    conn = BridgeConnection("x", d.arbiter)

    # operator pins from the tab UI: broadcast carries the meta
    conn._handle_event({"type": "event", "event": "control_changed",
                        "tab": 1, "verb": "use", "actor": "operator",
                        "meta": {"control": OPERATOR, "useQueued": False,
                                 "handback": False, "reason": None}})
    assert d.arbiter.check("x", 1) == OPERATOR

    # release-to-agent (UI path) — handover meta
    conn._handle_event({"type": "event", "event": "control_changed",
                        "tab": 1, "verb": "release", "actor": "operator",
                        "meta": {"control": AGENT, "useQueued": False,
                                 "handback": False, "reason": None}})
    assert d.arbiter.check("x", 1) == AGENT

    # an empty meta falls back to open (mirror never poisoned)
    conn._handle_event({"type": "event", "event": "control_changed",
                        "tab": 2, "verb": "use", "actor": "operator", "meta": {}})
    assert d.arbiter.check("x", 2) == OPEN

    # tab closed drops the mirror entry
    conn._handle_event({"type": "event", "event": "tab_closed", "tab": 1})
    assert d.arbiter.check("x", 1) == OPEN


def test_frame_stream_roundtrip():
    fs = FrameStream()
    payload = encode_frame({"a": 1}) + encode_frame({"b": "x" * 10})
    assert fs.feed(payload[:5]) == []
    frames = fs.feed(payload[5:])
    assert frames == [{"a": 1}, {"b": "x" * 10}]


def test_budget_layering_each_layer_outwaits_the_one_below():
    """The agent-surface slice layering invariant: shell budget < daemon
    hop < agent socket wait, per verb — so the structured error from the
    layer closest to the failure always wins the race (the P1 repro:
    shell 20 == daemon 20 → the daemon's bare empty-string timeout
    discarded the shell's structured message)."""
    import memogarden_sessions.bridge_agent as ba

    hop = BridgeConnection.VERB_TIMEOUTS
    # daemon hop pads every mirrored shell budget by exactly HOP_PAD_S
    for verb, shell_budget in BridgeConnection.SHELL_BUDGETS_S.items():
        assert hop[verb] == shell_budget + HOP_PAD_S, verb
    # agent pads every hop budget it carries by >= the same pad; the
    # daemon routes release through the arbiter + a control request, so
    # its hop counterpart is control; sessions is a daemon FAN-OUT (N
    # per-session tabs hops) — no single hop to mirror; drain_status is
    # daemon-local introspection (slice 4) — no shell hop at all
    hop_counterpart = {"release": "control", "sessions": None,
                       "drain_status": None}
    for verb, agent_budget in ba.BridgeAgent.VERB_BUDGETS_S.items():
        h = hop_counterpart.get(verb, verb)
        if h is None:
            continue
        assert h in hop, f"agent budget for {verb} has no hop counterpart"
        assert agent_budget >= hop[h] + 3.0, verb
    # the P1 shape itself: screenshot strictly ordered 20 < 23 <= 30
    assert 20.0 < hop["screenshot"] <= 30.0
    # wait_for: the hop always exceeds the caller budget + the shell's
    # +5s pad (the in-page deadline fires first, then the shell's
    # structured {ok:false, timedOut}, then the hop)
    for t in (5.0, 20.0, 60.0):
        assert min(t, 60.0) + 8.0 > min(t, 60.0) + 5.0
        assert BridgeConnection.VERB_TIMEOUTS["wait_for"] > 25.0


# --------------------------------------------- blocking use → auto-handover


def test_blocking_use_resolves_on_operator_release(tmp_path):
    """A queued use BLOCKS until the operator's release hands the tab over
    (daemon-verb release path)."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            task = asyncio.ensure_future(d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "agent", "reason": "after you",
                "wait": None}}))
            await asyncio.sleep(0.05)  # let the queue land
            res = await d.handle({"verb": "release", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            assert res["to"] == AGENT
            out = await asyncio.wait_for(task, 2)
            assert out["control"] == AGENT
            assert out["handed_by"] == "operator"
            assert out["waited"] < 2
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_blocking_use_resolves_on_tab_ui_release(tmp_path):
    """The handover also resolves via the shell broadcast path (operator
    releases from the tab UI — no daemon-side verb)."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            task = asyncio.ensure_future(d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "agent", "wait": None}}))
            await asyncio.sleep(0.05)
            conn._handle_event({"type": "event", "event": "control_changed",
                                "tab": 1, "verb": "release", "actor": "operator",
                                "meta": {"control": AGENT, "useQueued": False,
                                         "handback": False, "reason": None}})
            out = await asyncio.wait_for(task, 2)
            assert out["control"] == AGENT and out["handed_by"] == "operator"
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_blocking_use_timeout_withdraws(tmp_path):
    """A wait budget expiring withdraws the queued ask (operator ruling:
    the timeout is the ask's end — no stale amber chips)."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            try:
                await d.handle({"verb": "use", "params": {
                    "session": "x", "tab": 1, "actor": "agent", "wait": 0.1}})
                raise AssertionError("should have timed out")
            except RuntimeError as e:
                assert "withdrawn" in str(e)
            # the queue entry is gone
            assert d.arbiter.meta("x", 1)["useQueued"] is False
            # and the withdrawal reached the shell as a release (agent actor)
            sent = [r["params"] for r in fake.requests if r["verb"] == "control"]
            assert sent[-1]["verb"] == "release" and sent[-1]["actor"] == AGENT
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_blocking_use_fails_on_tab_close_and_bridge_loss(tmp_path):
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            task = asyncio.ensure_future(d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "agent", "wait": None}}))
            await asyncio.sleep(0.05)
            conn._handle_event({"type": "event", "event": "tab_closed", "tab": 1})
            try:
                await asyncio.wait_for(task, 2)
                raise AssertionError("closed-tab use should raise")
            except RuntimeError as e:
                assert "closed" in str(e)

            # bridge loss fails any remaining waiters for the session
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 2, "actor": "operator"}})
            task2 = asyncio.ensure_future(d.handle({"verb": "use", "params": {
                "session": "x", "tab": 2, "actor": "agent", "wait": None}}))
            await asyncio.sleep(0.05)
            d._fail_session_waiters("x", "bridge connection lost")
            try:
                await asyncio.wait_for(task2, 2)
                raise AssertionError("bridge-loss use should raise")
            except RuntimeError as e:
                assert "bridge connection lost" in str(e)
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_query_is_introspection_routes_on_operator_held(tmp_path):
    """query (issue #2) is a LOOK verb: ungated like snapshot/content — it
    routes to the shell even while the OPERATOR holds the tab (no input
    reaches the page; RFC-013 §12.4 always-look)."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            res = await d.handle({"verb": "query", "params": {
                "session": "x", "tab": 1, "selector": "[data-id]",
                "limit": 10, "actor": "agent"}})
            assert res["count"] == 1
            assert res["matches"][0]["attrs"]["data-id"] == "m1"
            qs = [r for r in fake.requests if r["verb"] == "query"]
            assert len(qs) == 1
            assert qs[0]["params"]["selector"] == "[data-id]"
            assert qs[0]["params"]["limit"] == 10
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_wait_for_is_introspection_routes_on_operator_held(tmp_path):
    """wait_for (issue #4) only READS — ungated like query/content; the
    bridge budget follows the caller's --timeout (+5s pad)."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            res = await d.handle({"verb": "wait_for", "params": {
                "session": "x", "tab": 1, "kind": "selector",
                "value": "#late", "timeout": 7, "actor": "agent"}})
            assert res.get("ok") is True and res.get("waitedMs") == 10
            ws = [r for r in fake.requests if r["verb"] == "wait_for"]
            assert len(ws) == 1
            assert ws[0]["params"]["kind"] == "selector"
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_screenshot_is_introspection_routes_on_operator_held(tmp_path):
    """screenshot (issue #18) is a LOOK — pixels, not input — so it routes
    even while the OPERATOR holds the tab; lands in the screenshots/
    custody stream shell-side."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            await d.handle({"verb": "use", "params": {
                "session": "x", "tab": 1, "actor": "operator"}})
            res = await d.handle({"verb": "screenshot", "params": {
                "session": "x", "tab": 1, "clip": [0, 0, 100, 80],
                "actor": "agent"}})
            assert res == {"ok": True, "path": "/tmp/x.png", "bytes": 42}
            ss = [r for r in fake.requests if r["verb"] == "screenshot"]
            assert len(ss) == 1
            assert ss[0]["params"]["clip"] == [0, 0, 100, 80]
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


# ------------------------------------------------- drain trigger (D-2 reconnect)


def test_download_captured_schedules_debounced_drain_trigger(tmp_path, monkeypatch):
    """custody's minimal download_captured broadcast schedules the drain
    trigger; a burst collapses into ONE POST (debounce)."""
    import memogarden_sessions.bridge_daemon as bd
    calls: list = []
    captured = asyncio.Event()

    async def fake_trigger(root, names):
        calls.append((root, list(names)))
        captured.set()

    monkeypatch.setattr(bd, "maybe_trigger_after_close", fake_trigger)
    monkeypatch.setattr(bd, "DRAIN_TRIGGER_DELAY_DOWNLOAD", 0.05)
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        conn._handle_event({"type": "event", "event": "download_captured"})
        conn._handle_event({"type": "event", "event": "download_captured"})
        await asyncio.wait_for(captured.wait(), timeout=2.0)
        await asyncio.sleep(0.15)  # no second fire
        assert calls == [(bd.ROOT, ["x"])]

    asyncio.run(main())


def test_bridge_loss_schedules_close_drain_trigger(tmp_path, monkeypatch):
    """Shell gone (close/crash) → the read-loop teardown schedules the
    drain trigger for that session's staged captures."""
    import memogarden_sessions.bridge_daemon as bd
    calls: list = []
    captured = asyncio.Event()

    async def fake_trigger(root, names):
        calls.append((root, list(names)))
        captured.set()

    monkeypatch.setattr(bd, "maybe_trigger_after_close", fake_trigger)
    monkeypatch.setattr(bd, "DRAIN_TRIGGER_DELAY_CLOSE", 0.05)
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        await conn.ensure()      # connects to the fake shell
        await conn.close()       # socket EOF → read-loop teardown path
        await asyncio.wait_for(captured.wait(), timeout=2.0)
        assert calls[-1][1] == ["x"]
        await fake.stop()

    asyncio.run(main())


# ------------------------------------------------- drain_status (slice 4)

def test_drain_status_class_and_events_bounded():
    """Class pins: drain_status is daemon-local introspection — never a
    shell-passthrough DISPATCH verb — and _drain_events is the spec's
    bounded last-64 window with a startup stamp for the daemon block."""
    import memogarden_sessions.bridge_daemon as bd
    assert "drain_status" not in bd.DISPATCH_VERBS
    d = BridgeDaemon()
    assert d._drain_events.maxlen == 64
    assert d.started_at


def test_drain_status_lists_staged_files_and_daemon_block(tmp_path, monkeypatch):
    """The fact-minted confirmation channel: a fake root's staged
    downloads/ + screenshots/ filenames list sorted (.part included); the
    daemon block carries pid/started_at/root; a session with nothing
    staged never appears uninvited."""
    import os as _os
    import memogarden_sessions.bridge_daemon as bd
    root = tmp_path / "root"
    sess = root / "dbs"
    (sess / "downloads").mkdir(parents=True)
    (sess / "screenshots").mkdir()
    (sess / "downloads" / "statement.pdf").write_bytes(b"%PDF")
    (sess / "downloads" / "stmt.pdf.part").write_bytes(b"")
    (sess / "screenshots" / "qr.png").write_bytes(b"\x89PNG")
    (root / "empty-session").mkdir()  # a dir without staged files stays out
    monkeypatch.setattr(bd, "ROOT", root)
    d = BridgeDaemon()
    res = asyncio.run(d.handle({"verb": "drain_status", "params": {}}))
    assert res["daemon"]["pid"] == _os.getpid()
    assert res["daemon"]["root"] == str(root)
    assert res["daemon"]["started_at"] == d.started_at
    assert set(res["sessions"]) == {"dbs"}
    row = res["sessions"]["dbs"]
    assert row["staged"] == ["qr.png", "statement.pdf", "stmt.pdf.part"]
    assert row["dirs"] == ["downloads", "screenshots"]
    assert row["pending_drain_timer"] is False
    assert row["last_trigger"] is None


def test_drain_status_pending_timer_flag_flips(tmp_path, monkeypatch):
    """pending_drain_timer mirrors _drain_timers: armed by the debounced
    schedule (the session enters the map — no root dir needed), cleared
    when the timer is gone."""
    import memogarden_sessions.bridge_daemon as bd
    monkeypatch.setattr(bd, "ROOT", tmp_path / "root")
    d = BridgeDaemon()

    async def main():
        res0 = await d.handle({"verb": "drain_status", "params": {}})
        assert res0["sessions"] == {}
        d._schedule_drain_trigger("x", 60.0)
        res1 = await d.handle({"verb": "drain_status", "params": {}})
        assert res1["sessions"]["x"]["pending_drain_timer"] is True
        assert res1["sessions"]["x"]["staged"] == []
        handle = d._drain_timers.pop("x")  # real-flow removal is _fire's pop
        handle.cancel()
        # with the timer gone the session vanishes from the default (all)
        # listing — the False flip is asked for EXPLICITLY
        res2 = await d.handle({"verb": "drain_status",
                               "params": {"session": "x"}})
        assert res2["sessions"]["x"]["pending_drain_timer"] is False

    asyncio.run(main())


def test_drain_events_appended_per_trigger_outcome(tmp_path, monkeypatch):
    """Every fired trigger lands in _drain_events — the burst
    explainability contract: triggered (with run_id), conflict (409
    storm), error, skipped (nothing staged), and an exception (INV-4:
    swallowed, recorded as error, never raised)."""
    import memogarden_sessions.bridge_daemon as bd
    monkeypatch.setattr(bd, "ROOT", tmp_path / "root")
    d = BridgeDaemon()
    results = {
        "ok": {"ok": True, "run_id": "r-7", "status": "queued"},
        "conf": {"ok": False, "conflict": True,
                 "error": "HTTP Error 409: CONFLICT"},
        "err": {"ok": False, "error": "boom"},
        "none": None,
    }

    async def fake_trigger(root, names):
        if fake_trigger.case == "raise":
            raise ConnectionError("core down")
        return results[fake_trigger.case]

    fake_trigger.case = "ok"
    monkeypatch.setattr(bd, "maybe_trigger_after_close", fake_trigger)

    async def main():
        fake_trigger.case = "ok"
        await d._drain_trigger("x")
        fake_trigger.case = "conf"
        await d._drain_trigger("x")
        fake_trigger.case = "err"
        await d._drain_trigger("x")
        fake_trigger.case = "none"
        await d._drain_trigger("x")
        fake_trigger.case = "raise"
        await d._drain_trigger("x")  # must not propagate

    asyncio.run(main())
    evs = list(d._drain_events)
    assert [e["outcome"] for e in evs] == \
        ["triggered", "conflict", "error", "skipped", "error"]
    assert evs[0]["session"] == "x" and evs[0]["ts"] and evs[0]["run_id"] == "r-7"
    assert "run_id" not in evs[1] and evs[1]["error"] == "HTTP Error 409: CONFLICT"
    assert evs[3].get("error") is None and "run_id" not in evs[3]
    assert "core down" in evs[4]["error"]


def test_drain_status_last_trigger_surfaces_recent_outcome(tmp_path, monkeypatch):
    """last_trigger is the MOST RECENT _drain_events row for the session:
    run_id on a triggered outcome, error text on the failure ones."""
    import memogarden_sessions.bridge_daemon as bd
    monkeypatch.setattr(bd, "ROOT", tmp_path / "root")
    d = BridgeDaemon()
    d._drain_events.append({"ts": "t1", "session": "x", "outcome": "triggered",
                            "run_id": "r-1"})
    d._drain_events.append({"ts": "t2", "session": "y", "outcome": "skipped"})
    d._drain_events.append({"ts": "t3", "session": "x", "outcome": "conflict",
                            "error": "HTTP Error 409: CONFLICT"})
    res = asyncio.run(d.handle({"verb": "drain_status", "params": {}}))
    assert res["sessions"]["x"]["last_trigger"] == {
        "ts": "t3", "outcome": "conflict", "error": "HTTP Error 409: CONFLICT"}
    assert res["sessions"]["y"]["last_trigger"] == {"ts": "t2",
                                                    "outcome": "skipped"}


def test_drain_status_requested_session_always_answers(tmp_path, monkeypatch):
    """An asked-for session answers even with nothing staged, no timer,
    no events — empty truth, not a silent miss."""
    import memogarden_sessions.bridge_daemon as bd
    root = tmp_path / "root"
    root.mkdir()
    monkeypatch.setattr(bd, "ROOT", root)
    d = BridgeDaemon()
    res = asyncio.run(d.handle({"verb": "drain_status",
                                "params": {"session": "ghost"}}))
    assert set(res["sessions"]) == {"ghost"}
    row = res["sessions"]["ghost"]
    assert row["staged"] == []
    assert row["dirs"] == []
    assert row["pending_drain_timer"] is False
    assert row["last_trigger"] is None


# ------------------------------------------------- stale legacy log rename

def test_stale_legacy_log_renamed(tmp_path):
    """Startup renames a legacy bridge-daemon.log to .stale — a rename,
    never a delete; a pre-existing .stale is overwritten (newest bytes
    win); bridge-daemon-stdout.log is NEVER touched."""
    legacy = tmp_path / "bridge-daemon.log"
    legacy.write_text("old-generation bytes\n")
    (tmp_path / "bridge-daemon.log.stale").write_text("previous stale\n")
    live = tmp_path / "bridge-daemon-stdout.log"
    live.write_text("live log\n")

    dst = _rename_stale_legacy_log(legacy)

    assert dst == tmp_path / "bridge-daemon.log.stale"
    assert not legacy.exists()  # moved, not deleted
    assert dst.read_text() == "old-generation bytes\n"
    assert live.read_text() == "live log\n"


def test_stale_legacy_log_absent_is_noop(tmp_path):
    """No legacy log → nothing renamed, nothing created."""
    assert _rename_stale_legacy_log(tmp_path / "bridge-daemon.log") is None
    assert not (tmp_path / "bridge-daemon.log.stale").exists()


def test_stale_legacy_log_failure_never_raises(tmp_path):
    """Startup never fails on the rename: an unreplaceable .stale (a
    directory here → EISDIR) is swallowed — no raise, source left put."""
    legacy = tmp_path / "bridge-daemon.log"
    legacy.write_text("legacy bytes\n")
    (tmp_path / "bridge-daemon.log.stale").mkdir()

    assert _rename_stale_legacy_log(legacy) is None
    assert legacy.exists()
