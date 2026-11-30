"""Bridge daemon (slice 3a) tests: arbiter transitions, dispatch refusal,
fact routing through a fake shell bridge, and cross-language state-machine
parity with shell/src/control.cjs.

Repo convention: no pytest-asyncio — async scenarios run via asyncio.run()
inside sync tests (test_visit_capture.py pattern).
"""
from __future__ import annotations

import asyncio
import json
import subprocess

from memogarden_sessions.bridge_daemon import (
    AGENT,
    CLAIMED,
    OPERATOR,
    PENDING,
    TRANSITIONS,
    Arbiter,
    BridgeConnection,
    BridgeDaemon,
    FrameStream,
    encode_frame,
)


async def _arbiter_with(facts: list):
    a = Arbiter()

    async def emit(session, event, fields):
        facts.append((session, event, fields))

    a.bind(emit)
    return a


# ---------------------------------------------------------------- arbiter


def test_request_grant_release_happy_path():
    facts: list[tuple[str, str, dict]] = []

    async def main():
        a = await _arbiter_with(facts)
        r1 = await a.transition("finance", 1, "request", "agent")
        r2 = await a.transition("finance", 1, "grant", "operator")
        r3 = await a.transition("finance", 1, "release", "agent")
        return r1, r2, r3

    out = asyncio.run(main())
    assert [r[1] for r in out] == [PENDING, "agent", OPERATOR]
    # success facts are emitted by the SHELL via the 'control' verb (single
    # writer) — the arbiter emits only refusals; no daemon-side copies
    assert facts == []


def test_commandeer_from_agent_and_pending():
    events: list[str] = []

    async def main():
        a = await _arbiter_with(events)
        await a.transition("s", 2, "request", "agent")
        ok, state, _ = await a.transition("s", 2, "commandeer", "operator")
        assert ok and state == OPERATOR
        await a.transition("s", 2, "request", "agent")
        await a.transition("s", 2, "grant", "operator")
        ok, state, _ = await a.transition("s", 2, "commandeer", "operator")
        assert ok and state == OPERATOR

    asyncio.run(main())
    assert events == []  # successes ride the shell 'control' verb; refusals only here


def test_actor_rules_and_refusal_facts():
    facts: list[tuple[str, str, dict]] = []

    async def main():
        a = await _arbiter_with(facts)
        ok, _s, reason = await a.transition("s", 1, "request", "operator")
        assert not ok and "agent move" in reason
        # grant's actor rule needs a pending state first: request (agent) ok,
        # then an agent attempting grant trips the actor rule
        ok, _s, _ = await a.transition("s", 1, "request", "agent")
        assert ok
        ok, _s, reason = await a.transition("s", 1, "grant", "agent")
        assert not ok and "operator move" in reason

    asyncio.run(main())
    assert facts[-1][1] == "transition_refused"


def test_dispatch_gate_and_drop():
    async def main():
        a = Arbiter()
        await a.transition("s", 1, "request", "agent")
        assert a.check("s", 1) == PENDING
        await a.transition("s", 1, "grant", "operator")
        assert a.check("s", 1) == AGENT
        a.drop_tab("s", 1)
        assert a.check("s", 1) == OPERATOR
        a.drop_session("s")
        assert a.check("s", 2) == OPERATOR

    asyncio.run(main())


# ------------------------------------------------------ cross-language parity


def test_state_machine_parity_with_shell_control_cjs():
    """shell/src/control.cjs TRANSITIONS must agree exactly."""
    out = subprocess.run(
        ["node", "-e",
         "const {TRANSITIONS} = require('./shell/src/control.cjs');"
         "console.log(JSON.stringify(TRANSITIONS))"],
        capture_output=True, text=True, timeout=15,
    )
    assert out.returncode == 0, out.stderr
    shell = json.loads(out.stdout)
    assert set(shell) == set(TRANSITIONS)
    for action, spec in TRANSITIONS.items():
        s = shell[action]
        assert s["from"] == spec["from"], action
        assert s["to"] == spec["to"], action
        assert s["event"] == spec["event"], action
        assert s["mover"] == spec["mover"], action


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
                        res["result"] = {"tabs": [{"id": 1, "control": "operator"}],
                                         "activeId": 1, "session": "x"}
                    elif frame["verb"] == "fill":
                        res["result"] = {"ok": True, "len": 1}
                    elif frame["verb"] == "new_tab":
                        res["result"] = {"tab": 7, "control": "agent"}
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


def test_daemon_routes_and_refuses(tmp_path, monkeypatch):
    fake = FakeShell(tmp_path / "shell.sock")
    d = BridgeDaemon()
    facts: list[tuple[str, str, dict]] = []

    async def emit(session, event, fields):
        facts.append((session, event, fields))

    async def main():
        d.arbiter.bind(emit)
        conn = BridgeConnection("x", d.arbiter)
        conn.sock_path = lambda: tmp_path / "shell.sock"  # type: ignore[method-assign]
        d.bridges["x"] = conn  # pin: handle() must use THIS connection
        await fake.start()
        try:
            # tabs proxy → fake shell
            res = await d.handle({"verb": "tabs", "params": {"session": "x"}})
            assert res["tabs"][0]["id"] == 1

            # dispatch refused while operator-held (+ refusal fact via shell)
            try:
                await d.handle({"verb": "fill", "params": {
                    "session": "x", "tab": 1, "target": "#x", "value": "v", "actor": "agent"}})
                raise AssertionError("fill should have been refused")
            except RuntimeError as e:
                assert "dispatch_refused" in str(e)
            assert [r for r in fake.requests if r["verb"] == "fill"] == []

            # grant flow: agent requests, operator grants → dispatch proxies
            res = await d.handle({"verb": "request_tab",
                                  "params": {"session": "x", "tab": 1, "actor": "agent"}})
            assert res["state"] == PENDING
            res = await d.handle({"verb": "grant",
                                  "params": {"session": "x", "tab": 1, "actor": "operator"}})
            assert res["state"] == AGENT
            res = await d.handle({"verb": "fill", "params": {
                "session": "x", "tab": 1, "target": "#x", "value": "v", "actor": "agent"}})
            assert res == {"ok": True, "len": 1}
            assert any(r["verb"] == "fill" for r in fake.requests)

            # §12.1 facts reach the shell as `control` requests (the shell
            # is the single custody writer and emits them); the daemon's
            # own dispatch_refused rides emit-fact
            controls = [r["params"] for r in fake.requests if r["verb"] == "control"]
            assert [c["action"] for c in controls] == ["request", "grant"]
            emitted = [r["params"] for r in fake.requests if r["verb"] == "emit-fact"]
            assert [e["event"] for e in emitted] == ["dispatch_refused"]

            # operator-only verb refused for an agent actor
            try:
                await d.handle({"verb": "commandeer",
                                "params": {"session": "x", "tab": 1, "actor": "agent"}})
                raise AssertionError("agent commandeer should have been refused")
            except RuntimeError:
                pass
        finally:
            await conn.close()  # first: fake.stop() waits for connections to drain
            await fake.stop()

    asyncio.run(main())


def test_new_tab_born_agent_held(tmp_path):
    """new_tab: proxied to the shell; the arbiter mirrors the returned id
    as agent-held — agent-created tabs are born agent-held (the
    composition-era design rule), no grant round-trip."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            res = await d.handle({"verb": "new_tab", "params": {
                "session": "x", "url": "http://example.com/", "actor": "agent",
                "reason": "open the pricing page"}})
            assert res == {"tab": 7, "control": "agent"}
            assert d.arbiter.check("x", 7) == AGENT
            # dispatch gate opens immediately on the new id (no grant step)
            assert d.arbiter.check("x", 1) == OPERATOR  # pre-existing tabs untouched
            sent = [r for r in fake.requests if r["verb"] == "new_tab"]
            assert len(sent) == 1
            assert sent[0]["params"]["url"] == "http://example.com/"
            assert sent[0]["params"]["actor"] == "agent"
            assert sent[0]["params"]["reason"] == "open the pricing page"
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_late_reply_does_not_kill_bridge(tmp_path, monkeypatch):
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

            # request times out at the daemon (5s < 600ms? no — use 0.2s budget)
            try:
                await conn.request("tabs", {}, timeout=0.2)
                raise AssertionError("should have timed out")
            except asyncio.TimeoutError:
                pass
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
    """Shell broadcast (operator-UI control) syncs the daemon mirror."""
    d = BridgeDaemon()
    conn = BridgeConnection("x", d.arbiter)

    # operator granted from the tab UI: shell broadcasts the new state
    conn._handle_event({"type": "event", "event": "control_changed",
                        "tab": 1, "state": AGENT, "action": "grant"})
    assert d.arbiter.check("x", 1) == AGENT

    # unknown states are ignored (mirror never poisoned)
    conn._handle_event({"type": "event", "event": "control_changed",
                        "tab": 2, "state": "weird"})
    assert d.arbiter.check("x", 2) == OPERATOR

    # tab closed drops the mirror entry
    conn._handle_event({"type": "event", "event": "tab_closed", "tab": 1})
    assert d.arbiter.check("x", 1) == OPERATOR


def test_frame_stream_roundtrip():
    fs = FrameStream()
    payload = encode_frame({"a": 1}) + encode_frame({"b": "x" * 10})
    assert fs.feed(payload[:5]) == []
    frames = fs.feed(payload[5:])
    assert frames == [{"a": 1}, {"b": "x" * 10}]


# ------------------------------------------------- grant→agent notification


def _daemon_with_fake_shell(tmp_path, name="x"):
    fake = FakeShell(tmp_path / "shell.sock")
    d = BridgeDaemon()
    conn = BridgeConnection(name, d.arbiter, daemon=d)
    conn.sock_path = lambda: tmp_path / "shell.sock"  # type: ignore[method-assign]
    d.bridges[name] = conn  # pin: handle() must use THIS connection
    return fake, d, conn


def test_request_tab_wait_resolves_on_daemon_grant(tmp_path):
    """Blocking request_tab resolves when the operator grants via the CLI
    path (daemon-side transition)."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            task = asyncio.ensure_future(d.handle({"verb": "request_tab", "params": {
                "session": "x", "tab": 1, "actor": "agent", "wait": 30}}))
            await asyncio.sleep(0.05)  # let the request land (pending)
            res = await d.handle({"verb": "grant",
                                  "params": {"session": "x", "tab": 1, "actor": "operator"}})
            assert res["state"] == AGENT
            out = await asyncio.wait_for(task, 2)
            assert out["state"] == AGENT
            assert out["granted_by"] == "operator"
            assert out["waited"] < 30
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_request_tab_wait_resolves_on_tab_ui_grant(tmp_path):
    """Blocking request_tab also resolves via the shell broadcast path
    (operator grants from the tab UI — no daemon-side transition)."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            task = asyncio.ensure_future(d.handle({"verb": "request_tab", "params": {
                "session": "x", "tab": 1, "actor": "agent", "wait": 30}}))
            await asyncio.sleep(0.05)
            conn._handle_event({"type": "event", "event": "control_changed",
                                "tab": 1, "state": AGENT, "action": "grant",
                                "actor": "operator"})
            out = await asyncio.wait_for(task, 2)
            assert out["state"] == AGENT and out["granted_by"] == "operator"
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_request_tab_wait_rejects_on_commandeer(tmp_path):
    """Commandeer from PENDING overtakes a waiting request → error."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            task = asyncio.ensure_future(d.handle({"verb": "request_tab", "params": {
                "session": "x", "tab": 1, "actor": "agent", "wait": 30}}))
            await asyncio.sleep(0.05)
            await d.handle({"verb": "commandeer",
                            "params": {"session": "x", "tab": 1, "actor": "operator"}})
            try:
                await asyncio.wait_for(task, 2)
                raise AssertionError("overtaken request should raise")
            except RuntimeError as e:
                assert "overtaken" in str(e)
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_request_tab_wait_rejects_on_tab_close_and_bridge_loss(tmp_path):
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            task = asyncio.ensure_future(d.handle({"verb": "request_tab", "params": {
                "session": "x", "tab": 1, "actor": "agent", "wait": 30}}))
            await asyncio.sleep(0.05)
            conn._handle_event({"type": "event", "event": "tab_closed", "tab": 1})
            try:
                await asyncio.wait_for(task, 2)
                raise AssertionError("closed-tab request should raise")
            except RuntimeError as e:
                assert "closed" in str(e)

            # bridge loss fails any remaining waiters for the session
            task2 = asyncio.ensure_future(d.handle({"verb": "request_tab", "params": {
                "session": "x", "tab": 2, "actor": "agent", "wait": 30}}))
            await asyncio.sleep(0.05)
            d._fail_session_waiters("x", "bridge connection lost")
            try:
                await asyncio.wait_for(task2, 2)
                raise AssertionError("bridge-loss request should raise")
            except RuntimeError as e:
                assert "bridge connection lost" in str(e)
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_request_tab_wait_timeout_leaves_request_pending(tmp_path):
    """A wait timeout does NOT withdraw the request — the grant may still
    arrive (the agent surfaces the timeout, the operator can still grant)."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            try:
                await d.handle({"verb": "request_tab", "params": {
                    "session": "x", "tab": 1, "actor": "agent", "wait": 0.1}})
                raise AssertionError("should have timed out")
            except RuntimeError as e:
                assert "timed out" in str(e)
            assert d.arbiter.check("x", 1) == PENDING
            # the late grant still works (waiter is gone; state flips)
            res = await d.handle({"verb": "grant",
                                  "params": {"session": "x", "tab": 1, "actor": "operator"}})
            assert res["state"] == AGENT
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_request_tab_without_wait_stays_nonblocking(tmp_path):
    """Legacy contract: no wait param → immediate pending reply (the
    operator CLI path depends on this)."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            res = await d.handle({"verb": "request_tab", "params": {
                "session": "x", "tab": 1, "actor": "agent"}})
            assert res == {"ok": True, "state": PENDING, "tab": 1}
            assert d._waiters == {}
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


# ------------------------------------------------- claims (2026-11-30 slice)


def test_claim_direct_and_pin_refusals(tmp_path):
    """claim: the agent takes an UNCLAIMED tab immediately (no grant
    round-trip). Refused from claimed (the operator pin holds) and from
    pending (a self-grant would bypass the operator's decision)."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            res = await d.handle({"verb": "claim", "params": {
                "session": "x", "tab": 1, "actor": "agent",
                "reason": "fill the form now"}})
            assert res == {"ok": True, "state": AGENT, "tab": 1}
            assert d.arbiter.check("x", 1) == AGENT
            sent = [r["params"] for r in fake.requests if r["verb"] == "control"]
            assert [c["action"] for c in sent] == ["claim"]

            # release, operator pins: both agent acquisition verbs refuse
            await d.handle({"verb": "release",
                            "params": {"session": "x", "tab": 1, "actor": "agent"}})
            res = await d.handle({"verb": "operator_claim",
                                  "params": {"session": "x", "tab": 1, "actor": "operator"}})
            assert res["state"] == CLAIMED
            for verb in ("claim", "request_tab"):
                try:
                    await d.handle({"verb": verb, "params": {
                        "session": "x", "tab": 1, "actor": "agent"}})
                    raise AssertionError(f"{verb} on an operator-claimed tab should refuse")
                except RuntimeError as e:
                    assert "claimed" in str(e)

            # unclaim frees the tab; claim works again
            res = await d.handle({"verb": "operator_unclaim",
                                  "params": {"session": "x", "tab": 1, "actor": "operator"}})
            assert res["state"] == OPERATOR
            res = await d.handle({"verb": "claim", "params": {
                "session": "x", "tab": 1, "actor": "agent"}})
            assert res["state"] == AGENT
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_claim_refused_while_request_pending(tmp_path):
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            await d.handle({"verb": "request_tab",
                            "params": {"session": "x", "tab": 1, "actor": "agent"}})
            try:
                await d.handle({"verb": "claim",
                                "params": {"session": "x", "tab": 1, "actor": "agent"}})
                raise AssertionError("claim from pending should refuse (no self-grant)")
            except RuntimeError as e:
                assert "requires operator" in str(e)
            assert d.arbiter.check("x", 1) == PENDING
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_operator_claim_denies_pending_request(tmp_path):
    """Pinning from PENDING is the request DENIAL: the blocked agent's
    waiter resolves with an error instead of hanging until timeout."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            task = asyncio.ensure_future(d.handle({"verb": "request_tab", "params": {
                "session": "x", "tab": 1, "actor": "agent", "wait": 30}}))
            await asyncio.sleep(0.05)
            res = await d.handle({"verb": "operator_claim",
                                  "params": {"session": "x", "tab": 1, "actor": "operator"}})
            assert res["state"] == CLAIMED
            try:
                await asyncio.wait_for(task, 2)
                raise AssertionError("denied request should raise")
            except RuntimeError as e:
                assert "denied" in str(e)
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_operator_claim_denies_via_tab_ui_broadcast(tmp_path):
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            task = asyncio.ensure_future(d.handle({"verb": "request_tab", "params": {
                "session": "x", "tab": 1, "actor": "agent", "wait": 30}}))
            await asyncio.sleep(0.05)
            conn._handle_event({"type": "event", "event": "control_changed",
                                "tab": 1, "state": CLAIMED, "action": "operator_claim",
                                "actor": "operator"})
            try:
                await asyncio.wait_for(task, 2)
                raise AssertionError("denied request should raise")
            except RuntimeError as e:
                assert "denied" in str(e)
            assert d.arbiter.check("x", 1) == CLAIMED
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())


def test_claim_actor_rules_and_holder_refusal_message(tmp_path):
    """Agent attempting the operator pin refuses (mover rule); dispatch
    into a claimed tab carries the holder-shaped reason."""
    fake, d, conn = _daemon_with_fake_shell(tmp_path)

    async def main():
        await fake.start()
        try:
            await d.handle({"verb": "operator_claim",
                            "params": {"session": "x", "tab": 1, "actor": "operator"}})
            try:
                await d.handle({"verb": "fill", "params": {
                    "session": "x", "tab": 1, "target": "#x", "value": "v", "actor": "agent"}})
                raise AssertionError("fill should have been refused")
            except RuntimeError as e:
                assert "claimed by the operator" in str(e)
            try:
                await d.handle({"verb": "operator_claim",
                                "params": {"session": "x", "tab": 2, "actor": "agent"}})
                raise AssertionError("agent operator_claim should refuse")
            except RuntimeError as e:
                assert "operator move" in str(e)
        finally:
            await conn.close()
            await fake.stop()

    asyncio.run(main())
