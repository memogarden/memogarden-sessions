"""memogarden-sessions bridge daemon (slice 3a) — the control plane.

Owns daemon.sock (one-JSON-request-per-connection, fs-perms auth — RFC-013
§4 spirit: no TCP ports, ever) and the ARBITER: per-tab control states with
the §12.1 transition vocabulary (agent_request / operator_grant /
operator_commandeer / agent_release; refusals are facts too).

Dispatch commands proxy to the per-session shell bridge
(``<session>/shell.sock``, 0600 — the shell listens, the daemon is the sole
intended client). The shell remains the single custody/events writer:
control facts flow daemon→shell via the bridge's ``control`` verb, so the
§12.1 records land in events.jsonl with continuous seq.

Restart-cheap: this daemon owns no browser handles — a daemon restart costs
nothing (unlike the composition-stage CDP daemon, which forced a browser
restart and bank-auth loss on every restart).

Actor honesty: ``actor`` is client-asserted (the agent client omits
operator verbs BY CONSTRUCTION; fs perms on daemon.sock are the real
access control). RFC-010 entity mapping deferred (known limitation).

State machine parity with shell/src/control.cjs is asserted by
tests/test_bridge_daemon.py (cross-language matrix comparison).
"""
from __future__ import annotations

import asyncio
import json
import os
import signal
import stat
import sys
import time
from pathlib import Path

ROOT = Path(os.environ.get("MEMOGARDEN_SESSIONS_ROOT")
            or Path.home() / ".local" / "share" / "memogarden" / "sessions")
DAEMON_SOCK = ROOT / "daemon.pid" and ROOT / "daemon.sock"
PID_FILE = ROOT / "daemon.pid"

OPERATOR, PENDING, AGENT, CLAIMED = "operator", "pending", "agent", "claimed"

# State machine — PARITY with shell/src/control.cjs TRANSITIONS.
TRANSITIONS: dict[str, dict] = {
    "request": {"from": [OPERATOR], "to": PENDING, "event": "agent_request", "mover": "agent"},
    "grant": {"from": [PENDING], "to": AGENT, "event": "operator_grant", "mover": "operator"},
    "commandeer": {"from": [PENDING, AGENT], "to": OPERATOR, "event": "operator_commandeer", "mover": "operator"},
    "release": {"from": [AGENT], "to": OPERATOR, "event": "agent_release", "mover": "agent"},
    # Direct agent acquisition (2026-11-30 operator request): takes an
    # UNCLAIMED tab immediately — no grant round-trip; the shell notifies
    # the operator instead. Refused from claimed (the pin holds) and from
    # pending (a pending request awaits the operator's decision, not a
    # self-grant).
    "claim": {"from": [OPERATOR], "to": AGENT, "event": "agent_claim", "mover": "agent"},
    # Operator pin (operator_unclaim releases it back). From pending it
    # doubles as the request DENIAL: the pending request dies as the tab
    # pins (the blocked agent's waiter resolves with an error).
    "operator_claim": {"from": [OPERATOR, PENDING], "to": CLAIMED, "event": "operator_claim", "mover": "operator"},
    "operator_unclaim": {"from": [CLAIMED], "to": OPERATOR, "event": "operator_unclaim", "mover": "operator"},
}

DISPATCH_VERBS = {"fill", "click", "navigate", "press_key", "set_files"}


def holder_name(state: str) -> str:
    """Human-shaped holder for refusal messages ('claimed-held' reads badly)."""
    return {
        OPERATOR: "operator-held",
        PENDING: "pending (agent request awaiting grant)",
        AGENT: "agent-held",
        CLAIMED: "claimed by the operator",
    }.get(state, state + "-held")


class Arbiter:
    """Per-tab control states (keyed (session, tab_id)) + §12.1 facts."""

    def __init__(self) -> None:
        self.tabs: dict[tuple[str, int], str] = {}
        self._emit = None  # async (session, event, fields) -> None, set by daemon

    def bind(self, emit) -> None:
        self._emit = emit

    async def transition(self, session: str, tab: int, action: str, actor: str):
        key = (session, tab)
        cur = self.tabs.get(key, OPERATOR)
        t = TRANSITIONS.get(action)
        if t is None:
            await self._emit(session, "transition_refused",
                             {"tab": tab, "actor": actor, "reason": f"unknown action {action}"})
            return False, cur, f"unknown action {action}"
        if cur not in t["from"]:
            reason = f"{action} requires {'|'.join(t['from'])} (state={cur})"
            await self._refuse(session, tab, actor, reason)
            return False, cur, reason
        if actor != t["mover"]:
            reason = f"{action} is a {t['mover']} move (actor={actor})"
            await self._refuse(session, tab, actor, reason)
            return False, cur, reason
        self.tabs[key] = t["to"]
        # NO success-fact emission here: the 'control' verb the caller sends
        # to the shell makes the shell emit the §12.1 fact (single custody
        # writer, one copy). Emission on this side would duplicate it
        # (found live 2026-11-28: grant/release landed twice).
        return True, t["to"], None

    async def _refuse(self, session: str, tab: int, actor: str, reason: str) -> None:
        await self._emit_maybe(session, "transition_refused",
                               {"tab": tab, "actor": actor, "reason": reason})

    async def _emit_maybe(self, session: str, event: str, fields: dict) -> None:
        if self._emit is not None:
            await self._emit(session, event, fields)

    def check(self, session: str, tab: int) -> str:
        return self.tabs.get((session, tab), OPERATOR)

    def drop_session(self, session: str) -> None:
        for key in [k for k in self.tabs if k[0] == session]:
            del self.tabs[key]

    def drop_tab(self, session: str, tab: int) -> None:
        self.tabs.pop((session, tab), None)


def encode_frame(obj) -> bytes:
    payload = json.dumps(obj).encode()
    return len(payload).to_bytes(4, "big") + payload


class FrameStream:
    """Incremental 4-byte BE length-prefixed JSON frame parser."""

    def __init__(self) -> None:
        self.buf = b""

    def feed(self, chunk: bytes) -> list:
        self.buf += chunk
        out = []
        while len(self.buf) >= 4:
            n = int.from_bytes(self.buf[:4], "big")
            if len(self.buf) < 4 + n:
                break
            try:
                out.append(json.loads(self.buf[4:4 + n]))
            except ValueError:
                pass
            self.buf = self.buf[4 + n:]
        return out


class BridgeConnection:
    """Lazy per-session connection to <session>/shell.sock."""

    def __init__(self, session: str, arbiter: Arbiter, daemon=None) -> None:
        self.session = session
        self.arbiter = arbiter
        self.daemon = daemon  # back-ref: grant-waiter resolution on events/loss
        self.reader = None
        self.writer = None
        self._req_id = 0
        self._connected_once = False
        self._pending: dict[int, asyncio.Future] = {}

    def sock_path(self) -> Path:
        return ROOT / self.session / "shell.sock"

    async def ensure(self):
        if self.writer is not None and not self.writer.is_closing():
            return
        path = self.sock_path()
        if not path.exists():
            raise RuntimeError(f"no shell bridge for session {self.session!r} — is the session open?")
        self.reader, self.writer = await asyncio.open_unix_connection(str(path))
        asyncio.ensure_future(self._read_loop())
        # Reconnect (shell was lost and came back) → fresh shell, fresh tab
        # ids: drop stale arbiter entries. FIRST-ever connect is exempt —
        # on the cold-daemon path handle() has usually ALREADY transitioned
        # the arbiter (request → pending) before this connect runs, and a
        # wipe here silently un-did it, so the operator's grant was refused
        # with "requires pending (state=operator)" (found by the
        # grant-wait tests, 2026-11-29; masked in live use because
        # tabs/snapshot calls always warmed the connection first).
        if self._connected_once:
            self.arbiter.drop_session(self.session)
        self._connected_once = True

    async def _read_loop(self) -> None:
        fs = FrameStream()
        try:
            while True:
                chunk = await self.reader.read(65536)
                if not chunk:
                    break
                for frame in fs.feed(chunk):
                    if frame.get("type") == "res" and frame.get("id") in self._pending:
                        fut = self._pending.pop(frame["id"])
                        # a reply may arrive AFTER its request timed out —
                        # setting a cancelled future would kill this read
                        # loop and drop the session bridge (found by the
                        # operator's 2026-11-28 timeout question)
                        if not fut.done():
                            fut.set_result(frame)
                    elif frame.get("type") == "event":
                        self._handle_event(frame)
        except Exception:
            pass
        self.reader = self.writer = None
        for fut in self._pending.values():
            if not fut.done():
                fut.set_exception(RuntimeError("bridge connection lost"))
        self._pending.clear()
        if self.daemon is not None:
            self.daemon._fail_session_waiters(self.session, "bridge connection lost")

    # per-verb budgets (seconds) — trusted typing later runs longer, so
    # timeouts are per-verb, not one-size
    VERB_TIMEOUTS = {
        "snapshot": 10.0, "content": 10.0, "fill": 10.0, "click": 10.0,
        "navigate": 30.0,  # loadURL resolves on did-finish-load — slow pages
        "press_key": 5.0, "set_files": 20.0,
        "new_tab": 10.0,
        "tabs": 5.0, "control": 5.0, "emit-fact": 5.0,
    }

    def _handle_event(self, frame: dict) -> None:
        """Shell-pushed events: tab lifecycle + control mirror sync."""
        ev = frame.get("event")
        if ev == "tab_closed":
            self.arbiter.drop_tab(self.session, frame.get("tab"))
            if self.daemon is not None:
                self.daemon._resolve_waiter(
                    self.session, frame.get("tab"), granted=False,
                    why="request overtaken: tab closed before grant")
        elif ev == "control_changed":
            # operator-initiated transitions happen shell-side (tab UI
            # buttons) and broadcast here — the arbiter mirror syncs so
            # agent gating stays correct
            t = frame.get("tab")
            st = frame.get("state")
            if t is not None and st in (OPERATOR, PENDING, AGENT, CLAIMED):
                self.arbiter.tabs[(self.session, t)] = st
                if self.daemon is not None:
                    if st == AGENT:
                        self.daemon._resolve_waiter(
                            self.session, t, granted=True,
                            actor=frame.get("actor") or "operator")
                    elif st == OPERATOR and frame.get("action") == "commandeer":
                        self.daemon._resolve_waiter(
                            self.session, t, granted=False,
                            why="request overtaken: operator commandeered the tab")
                    elif st == CLAIMED and frame.get("action") == "operator_claim":
                        # the UI pin path (denying a pending request): unblock
                        # the agent's waiter the same as the daemon-verb path
                        self.daemon._resolve_waiter(
                            self.session, t, granted=False,
                            why="request denied: operator claimed the tab")

    async def request(self, verb: str, params: dict, timeout: float | None = None) -> dict:
        timeout = timeout or self.VERB_TIMEOUTS.get(verb, 10.0)
        await self.ensure()
        self._req_id += 1
        rid = self._req_id
        fut: asyncio.Future = asyncio.get_event_loop().create_future()
        self._pending[rid] = fut
        self.writer.write(encode_frame({"type": "req", "id": rid, "verb": verb, "params": params}))
        await self.writer.drain()
        res = await asyncio.wait_for(fut, timeout)
        if not res.get("ok"):
            raise RuntimeError(res.get("error") or "bridge request failed")
        return res.get("result") or {}

    async def close(self) -> None:
        if self.writer is not None:
            try:
                self.writer.close()
            except Exception:
                pass
        self.writer = self.reader = None


class BridgeDaemon:
    def __init__(self) -> None:
        self.arbiter = Arbiter()
        self.bridges: dict[str, BridgeConnection] = {}
        self._waiters: dict[tuple[str, int], asyncio.Future] = {}
        self.arbiter.bind(self._emit_fact)

    def bridge_for(self, session: str) -> BridgeConnection:
        if session not in self.bridges:
            self.bridges[session] = BridgeConnection(session, self.arbiter, daemon=self)
        return self.bridges[session]

    async def _emit_fact(self, session: str, event: str, fields: dict) -> None:
        try:
            await self.bridge_for(session).request(
                "emit-fact", {"event": event, "fields": fields}, timeout=5.0)
        except Exception as e:
            print(f"[bridge-daemon] fact emission failed ({session}/{event}): {e}",
                  file=sys.stderr, flush=True)

    async def handle(self, req: dict) -> dict:
        verb = req.get("verb")
        params = req.get("params") or {}
        session = params.get("session")
        tab = params.get("tab")
        actor = params.get("actor", "operator")

        if verb == "ping":
            return {"ok": True, "sessions": sorted(self.bridges)}
        if verb == "tabs":
            return await self.bridge_for(session).request("tabs", {})
        if verb == "new_tab":
            # Agent-created tabs are BORN AGENT-HELD (composition-era
            # design rule — no grant round-trip): the shell creates the
            # tab, sets its control state, and stamps the custody fact;
            # we mirror the arbiter from the returned id so the dispatch
            # gates open immediately.
            res = await self.bridge_for(session).request("new_tab", params)
            tab_id = res.get("tab")
            if isinstance(tab_id, int):
                self.arbiter.tabs[(session, tab_id)] = AGENT
            return res
        if verb in ("request_tab", "claim", "grant", "commandeer", "release",
                    "operator_claim", "operator_unclaim"):
            action = {"request_tab": "request"}.get(verb, verb)
            ok, state, reason = await self.arbiter.transition(session, tab, action, actor)
            if not ok:
                raise RuntimeError(reason)
            await self.bridge_for(session).request("control", {
                "tab": tab, "action": action, "actor": actor,
                "reason": params.get("reason"),
            })
            if verb == "request_tab":
                # F4/O2: block until the grant lands (either grant path —
                # daemon CLI or tab-UI control_changed) instead of making
                # the agent poll. wait<=0 keeps the legacy non-blocking
                # reply (operator-side CLI passes wait=0).
                wait = float(params.get("wait") or 0)
                if wait > 0:
                    return await self._await_grant(session, tab, wait, actor)
                return {"ok": True, "state": state, "tab": tab}
            if verb == "grant":
                self._resolve_waiter(session, tab, granted=True, actor=actor)
            elif verb == "commandeer":
                # commandeer from PENDING overtakes a waiting request
                self._resolve_waiter(session, tab, granted=False,
                                     why="request overtaken: operator commandeered the tab")
            elif verb == "operator_claim":
                # pinning from PENDING is the request DENIAL — a blocked
                # agent's waiter must not hang until timeout
                self._resolve_waiter(session, tab, granted=False,
                                     why="request denied: operator claimed the tab")
            return {"ok": True, "state": state, "tab": tab}
        if verb in DISPATCH_VERBS:
            if self.arbiter.check(session, tab) != AGENT:
                reason = f"tab {tab} is {holder_name(self.arbiter.check(session, tab))}"
                await self._emit_fact(session, "dispatch_refused",
                                      {"tab": tab, "verb": verb, "actor": actor, "reason": reason})
                raise RuntimeError("dispatch_refused: " + reason)
            return await self.bridge_for(session).request(verb, params)
        if verb == "snapshot" or verb == "content":
            return await self.bridge_for(session).request(verb, params)
        raise RuntimeError(f"unknown verb {verb}")

    # ---- grant→agent notification (ISSUES.md #1.4) ----

    async def _await_grant(self, session: str, tab: int, wait: float, actor: str) -> dict:
        """Block until the operator grants, the request is overtaken
        (commandeer / tab close / bridge loss), or the wait budget expires.
        A timeout leaves the request PENDING — the grant may still arrive."""
        key = (session, tab)
        fut: asyncio.Future = asyncio.get_event_loop().create_future()
        self._waiters[key] = fut
        started = time.monotonic()
        try:
            await asyncio.wait_for(fut, timeout=min(wait, 3600.0))
            return {"ok": True, "state": AGENT, "tab": tab,
                    "waited": round(time.monotonic() - started, 3),
                    "granted_by": fut.result()}
        except asyncio.TimeoutError:
            raise RuntimeError(
                f"grant wait timed out after {wait:g}s "
                "(request still pending — operator has not granted)")
        finally:
            if self._waiters.get(key) is fut:
                del self._waiters[key]

    def _resolve_waiter(self, session: str, tab: int, *, granted: bool,
                        actor: str | None = None, why: str | None = None) -> None:
        fut = self._waiters.get((session, tab))
        if fut is not None and not fut.done():
            if granted:
                fut.set_result(actor or "operator")
            else:
                fut.set_exception(RuntimeError(why or "request overtaken"))

    def _fail_session_waiters(self, session: str, why: str) -> None:
        for key in [k for k in self._waiters if k[0] == session]:
            self._resolve_waiter(key[0], key[1], granted=False, why=why)

    async def serve(self) -> None:
        server = await asyncio.start_unix_server(self._client, str(DAEMON_SOCK))
        os.chmod(str(DAEMON_SOCK), stat.S_IRUSR | stat.S_IWUSR)
        async with server:
            await server.serve_forever()

    async def _client(self, reader, writer) -> None:
        try:
            line = await asyncio.wait_for(reader.readline(), timeout=10.0)
            if not line:
                return
            req = json.loads(line)
            try:
                result = await self.handle(req)
                out = json.dumps({"ok": True, "result": result})
            except Exception as e:
                out = json.dumps({"ok": False, "error": str(e)})
            writer.write((out + "\n").encode())
            await writer.drain()
        except Exception:
            pass
        finally:
            try:
                writer.close()
            except Exception:
                pass


def main() -> None:
    ROOT.mkdir(parents=True, exist_ok=True)
    try:
        DAEMON_SOCK.unlink()
    except FileNotFoundError:
        pass
    daemon = BridgeDaemon()
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)

    def _sigterm(*_):
        try:
            PID_FILE.unlink()
        except FileNotFoundError:
            pass
        try:
            DAEMON_SOCK.unlink()
        except FileNotFoundError:
            pass
        loop.stop()

    signal.signal(signal.SIGTERM, _sigterm)
    signal.signal(signal.SIGINT, _sigterm)

    PID_FILE.write_text(str(os.getpid()))
    print(f"[bridge-daemon] listening on {DAEMON_SOCK} (pid {os.getpid()})", flush=True)
    loop.run_until_complete(daemon.serve())


if __name__ == "__main__":
    main()
