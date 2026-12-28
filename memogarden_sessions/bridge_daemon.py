"""memogarden-sessions bridge daemon (slice 3a) — the control plane.

Owns daemon.sock (one-JSON-request-per-connection, fs-perms auth — RFC-013
§4 spirit: no TCP ports, ever) and the ARBITER: per-tab control meta with
the two-verb §12.1 vocabulary (tab_used / tab_released / use_note;
refusals are facts too). 2026-11-30 operator redesign: use/release with an
operator-over-agent hierarchy — see USE_TABLE/RELEASE_TABLE below.

Dispatch commands proxy to the per-session shell bridge
(``<session>/shell.sock``, 0600 — the shell listens, the daemon is the sole
intended client). The shell remains the single custody/events writer:
control facts flow daemon→shell via the bridge's ``control`` verb, so the
§12.1 records land in events.jsonl with continuous seq.

Restart-cheap: this daemon owns no browser handles — a daemon restart costs
nothing (unlike the composition-stage CDP daemon, which forced a browser
restart and bank-auth loss on every restart).

Actor honesty: ``actor`` is client-asserted (fs perms on daemon.sock are
the real access control). RFC-010 entity mapping deferred (known limitation).

Machine parity with shell/src/control.cjs is asserted by
tests/test_bridge_daemon.py (cross-language table comparison).
"""
from __future__ import annotations

import asyncio
import json
import os
import signal
import stat
import sys
import time
from collections import deque
from pathlib import Path

from memogarden_sessions.trigger import (_ts, maybe_trigger_after_close,
                                         staged_files)

ROOT = Path(os.environ.get("MEMOGARDEN_SESSIONS_ROOT")
            or Path.home() / ".local" / "share" / "memogarden" / "sessions")
DAEMON_SOCK = ROOT / "daemon.sock"
PID_FILE = ROOT / "daemon.pid"

# Debounce windows for the drain trigger (seconds): a burst of downloads
# collapses into one POST; a session close triggers sooner.
DRAIN_TRIGGER_DELAY_DOWNLOAD = 5.0
DRAIN_TRIGGER_DELAY_CLOSE = 2.0

OPEN, OPERATOR, AGENT = "open", "operator", "agent"

# Two-verb control model (2026-11-30 operator redesign — use/release with
# an operator-over-agent hierarchy; the request→grant protocol, the claimed
# pin and commandeer were verb bloat). PARITY with shell/src/control.cjs
# USE_TABLE/RELEASE_TABLE — asserted by tests/test_bridge_daemon.py.
#
# Tab meta: {control: OPEN|OPERATOR|AGENT, useQueued, handback, reason}
#   useQueued: an agent use is queued against an operator-held tab (the
#     operator's release hands the tab over automatically)
#   handback: the operator holds a PREEMPTED tab (release returns it)
#   reason: the queued agent's ask reason / the operator's grab note

USE_TABLE: dict[str, dict[str, str]] = {
    "open":     {"agent": "acquire", "operator": "acquire"},
    "operator": {"agent": "queue",   "operator": "noop"},
    "agent":    {"agent": "noop",    "operator": "preempt"},
}

RELEASE_TABLE: dict[str, dict[str, str]] = {
    "open":     {"agent": "refuse", "operator": "refuse"},
    "operator": {"agent": "withdraw_or_refuse", "operator": "letgo"},
    "agent":    {"agent": "letgo", "operator": "refuse"},
}


def initial_meta() -> dict:
    return {"control": OPEN, "useQueued": False, "handback": False, "reason": None}


def holder_name(meta: dict) -> str:
    """Human-shaped holder for refusal messages."""
    control = (meta or {}).get("control", OPEN)
    queued = (meta or {}).get("useQueued", False)
    if control == OPERATOR:
        return ("held by the operator (your use is queued — they release it to you)"
                if queued else "held by the operator")
    if control == AGENT:
        return "held by the agent"
    return "open"


DISPATCH_VERBS = {"fill", "click", "scroll", "navigate", "press_key", "set_files",
                  "annotate_next_download", "save_page",
                  # fetch (agent-surface slice #4): in-page JS can mutate
                  # page state (service workers, caches, preflight side
                  # effects) — DISPATCH-class, not introspection
                  "fetch"}


class Arbiter:
    """Per-tab control meta (keyed (session, tab_id)) + §12.1 facts.
    The pure use/release machine lives in USE_TABLE/RELEASE_TABLE above,
    mirrored from shell/src/control.cjs (parity-tested)."""

    def __init__(self) -> None:
        self.tabs: dict[tuple[str, int], dict] = {}
        self._emit = None  # async (session, event, fields) -> None, set by daemon

    def bind(self, emit) -> None:
        self._emit = emit

    def meta(self, session: str, tab: int) -> dict:
        return self.tabs.get((session, tab)) or initial_meta()

    async def apply_use(self, session: str, tab: int, actor: str, reason=None):
        """Returns (ok, outcome, reason?). On ok the caller sends the
        'control' verb to the shell, which mirrors applyVerb and emits the
        §12.1 fact (single custody writer — NO fact emission here; found
        live 2026-11-28: duplicate facts when both sides emitted)."""
        key = (session, tab)
        m = self.meta(session, tab)
        outcome = USE_TABLE.get(m["control"], USE_TABLE[OPEN]).get(actor)
        if outcome in (None, "refuse"):
            r = f"unknown actor {actor}"
            await self._refuse(session, tab, actor, r)
            return False, m["control"], r
        if outcome == "noop":
            return True, outcome, None
        if outcome == "acquire":
            self.tabs[key] = {"control": actor, "useQueued": False, "handback": False,
                              "reason": reason or None}
        elif outcome == "queue":
            self.tabs[key] = {"control": OPERATOR, "useQueued": True,
                              "handback": m["handback"], "reason": reason or m["reason"]}
        elif outcome == "preempt":
            self.tabs[key] = {"control": OPERATOR, "useQueued": False,
                              "handback": True, "reason": reason or None}
        return True, outcome, None

    async def apply_release(self, session: str, tab: int, actor: str):
        """Returns (ok, outcome, to, reason?) — to ∈ agent|open|withdrawn."""
        key = (session, tab)
        m = self.meta(session, tab)
        outcome = RELEASE_TABLE.get(m["control"], RELEASE_TABLE[OPEN]).get(actor)
        if outcome == "refuse" or (outcome == "withdraw_or_refuse" and not m["useQueued"]):
            r = f"nothing to release (tab {m['control']}, actor {actor})"
            await self._refuse(session, tab, actor, r)
            return False, None, None, r
        if outcome == "withdraw_or_refuse":
            self.tabs[key] = {"control": OPERATOR, "useQueued": False,
                              "handback": m["handback"], "reason": None}
            return True, "withdraw", "withdrawn", None
        to_agent = bool(m["useQueued"] or m["handback"])
        if to_agent:
            self.tabs[key] = {"control": AGENT, "useQueued": False, "handback": False,
                              "reason": m["reason"] if m["useQueued"] else None}
        else:
            self.tabs[key] = initial_meta()
        return True, "letgo", (AGENT if to_agent else OPEN), None

    async def set_note(self, session: str, tab: int, reason: str) -> bool:
        """The operator's late grab note — attaches to an operator-held tab."""
        m = self.meta(session, tab)
        if m["control"] != OPERATOR:
            await self._refuse(session, tab, "operator", "note needs an operator-held tab")
            return False
        m["reason"] = reason
        return True

    def set_meta(self, session: str, tab: int, meta: dict) -> None:
        """Mirror sync from a shell broadcast (operator UI moves)."""
        if tab is None:
            return
        self.tabs[(session, tab)] = {
            "control": meta.get("control", OPEN),
            "useQueued": bool(meta.get("useQueued")),
            "handback": bool(meta.get("handback")),
            "reason": meta.get("reason"),
        }

    async def _refuse(self, session: str, tab: int, actor: str, reason: str) -> None:
        await self._emit_maybe(session, "transition_refused",
                               {"tab": tab, "actor": actor, "reason": reason})

    async def _emit_maybe(self, session: str, event: str, fields: dict) -> None:
        if self._emit is not None:
            await self._emit(session, event, fields)

    def check(self, session: str, tab: int) -> str:
        return self.meta(session, tab)["control"]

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


# daemon→shell hop pad over every mirrored shell budget (the layering
# invariant lives with BridgeConnection.SHELL_BUDGETS_S below)
HOP_PAD_S = 3.0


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
            # Shell gone = close/crash: staged captures should drain now
            # (presence-as-queue makes a drain of a live session harmless
            # too, so a transient bridge loss costs nothing).
            self.daemon._schedule_drain_trigger(self.session, DRAIN_TRIGGER_DELAY_CLOSE)

    # LAYERING (agent-surface slice, 2026-12-28): each layer must outwait
    # the layer below, so the layer closest to the failure — the one
    # holding the structured error message — replies before an outer
    # budget gives up. The daemon→shell hop therefore pads every
    # shell-side budget (shell/src/bridge.cjs VERB_TIMEOUT_MS, mirrored
    # here in seconds) by HOP_PAD: previously the two were EQUAL
    # (screenshot 20 == 20), the tie let the daemon's bare
    # asyncio.TimeoutError (str() == "") win the race, discard the
    # shell's structured "screenshot timed out after 20000ms", and the
    # agent rendered a generic "request failed".
    SHELL_BUDGETS_S = {
        "snapshot": 10.0, "content": 10.0, "query": 10.0,
        "fill": 10.0, "click": 10.0, "scroll": 10.0,
        "navigate": 30.0,  # loadURL resolves on did-finish-load — slow pages
        "press_key": 5.0, "set_files": 20.0, "screenshot": 20.0,
        "fetch": 30.0,  # page-context fetch — navigate's class (slow origin
        # servers); mirrors bridge.cjs VERB_TIMEOUT_MS.fetch
        "save_page": 60.0,  # page serialization + resource enumeration —
        # generous on purpose (navigate's 30s class and then some)
        "new_tab": 10.0,
    }
    # verbs the shell answers synchronously (no page round-trip → no
    # shell-side race): small daemon-side budgets, no pad needed
    SYNC_SHELL_VERBS_S = {
        "close_tab": 5.0,
        "tabs": 5.0, "control": 5.0, "emit-fact": 5.0, "note": 5.0,
        "annotate_next_download": 5.0,
    }
    # per-verb budgets (seconds) for the daemon→shell hop — trusted typing
    # later runs longer, so timeouts are per-verb, not one-size
    VERB_TIMEOUTS = {
        verb: budget + HOP_PAD_S
        for verb, budget in {**SHELL_BUDGETS_S, **SYNC_SHELL_VERBS_S}.items()
    }
    # wait_for is budget-shaped, not fixed: the shell pads the caller's
    # --timeout (≤60s) by +5s and the in-page deadline must win the race —
    # handle() overrides per call; this default covers an absent --timeout
    # (shell default budget 20s + its 5s pad + our 3s hop pad)
    VERB_TIMEOUTS["wait_for"] = 28.0

    def _handle_event(self, frame: dict) -> None:
        """Shell-pushed events: tab lifecycle + control mirror sync."""
        ev = frame.get("event")
        if ev == "download_captured":
            # custody.cjs mirrors capture completion (minimal frame): ask
            # Core to run the sessions provider NOW instead of waiting for
            # the heartbeat (RFC-013 register D-2, reconnected 2026-12-02 —
            # it had only ever been wired into the retired Playwright daemon).
            if self.daemon is not None:
                self.daemon._schedule_drain_trigger(self.session, DRAIN_TRIGGER_DELAY_DOWNLOAD)
        elif ev == "tab_closed":
            self.arbiter.drop_tab(self.session, frame.get("tab"))
            if self.daemon is not None:
                self.daemon._resolve_waiter(
                    self.session, frame.get("tab"), granted=False,
                    why="tab closed before the handover")
        elif ev == "control_changed":
            # operator-initiated verbs happen shell-side (tab UI buttons)
            # and broadcast here with the full meta — the arbiter mirror
            # syncs so agent gating stays correct
            t = frame.get("tab")
            if t is not None:
                self.arbiter.set_meta(self.session, t, frame.get("meta") or {})
                if self.daemon is not None:
                    if (frame.get("meta") or {}).get("control") == AGENT:
                        # release-to-agent (UI path) resolves a queued use
                        self.daemon._resolve_waiter(
                            self.session, t, granted=True,
                            actor=frame.get("actor") or "operator")
                    elif frame.get("verb") == "withdraw":
                        self.daemon._resolve_waiter(
                            self.session, t, granted=False,
                            why="use withdrawn")

    async def request(self, verb: str, params: dict, timeout: float | None = None) -> dict:
        timeout = timeout or self.VERB_TIMEOUTS.get(verb, 10.0)
        await self.ensure()
        self._req_id += 1
        rid = self._req_id
        fut: asyncio.Future = asyncio.get_event_loop().create_future()
        self._pending[rid] = fut
        self.writer.write(encode_frame({"type": "req", "id": rid, "verb": verb, "params": params}))
        await self.writer.drain()
        try:
            res = await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            # a bare asyncio.TimeoutError stringifies to "" — the daemon's
            # client handler would serialize {"ok": false, "error": ""} and
            # the agent renders a generic "request failed". Name the verb
            # and the layer (agent-surface slice, 2026-12-28); a LATE
            # structured shell reply still lands in _read_loop and is
            # discarded by design (timeout is not cancellation).
            raise RuntimeError(
                f"{verb} timed out on the daemon→shell hop after {timeout}s"
            ) from None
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
        self.started_at = _ts()
        self.arbiter = Arbiter()
        self.bridges: dict[str, BridgeConnection] = {}
        self._waiters: dict[tuple[str, int], asyncio.Future] = {}
        self._drain_timers: dict[str, asyncio.TimerHandle] = {}
        # Slice 4 (FG-4/FG-5): recent drain-trigger outcomes, appended at
        # every fired trigger (triggered | conflict | error | skipped) —
        # the trigger path used to be fire-and-forget-invisible. Bounded:
        # the last 64 attempts are the explainable window.
        self._drain_events: deque = deque(maxlen=64)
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
            print(f"[{_ts()}] [bridge-daemon] fact emission failed ({session}/{event}): {e}",
                  file=sys.stderr, flush=True)

    # ---- near-instant drain trigger (trigger.py D-2, reconnected) ----

    def _schedule_drain_trigger(self, session: str, delay: float) -> None:
        """Debounced fire-and-forget: ask Core to run the sessions provider
        for sessions with staged captures. Failures never surface to the
        caller (INV-4 — the heartbeat is the fallback drain path)."""
        old = self._drain_timers.pop(session, None)
        if old is not None:
            old.cancel()

        def _fire() -> None:
            self._drain_timers.pop(session, None)
            asyncio.ensure_future(self._drain_trigger(session))

        self._drain_timers[session] = asyncio.get_running_loop().call_later(delay, _fire)

    async def _drain_trigger(self, session: str) -> None:
        """Fired-timer funnel (slice 4): run the trigger and RECORD the
        outcome in _drain_events so drain_status can explain bursts —
        a 409 storm ("conflict" = a run is already active), fires that
        found nothing staged ("skipped" — files already drained by the
        heartbeat, or a spurious capture event), and real
        triggered/error outcomes with run ids. Every fired timer lands
        here exactly once (debounced). INV-4 unchanged: failures never
        propagate to the caller."""
        try:
            result = await maybe_trigger_after_close(ROOT, [session])
        except Exception as e:
            print(f"[{_ts()}] [bridge-daemon] drain trigger failed ({session}): {e}",
                  file=sys.stderr, flush=True)
            self._drain_events.append({"ts": _ts(), "session": session,
                                       "outcome": "error", "error": str(e)})
            return
        if result is None:
            self._drain_events.append({"ts": _ts(), "session": session,
                                       "outcome": "skipped"})
        elif result.get("ok"):
            self._drain_events.append({"ts": _ts(), "session": session,
                                       "outcome": "triggered",
                                       "run_id": result.get("run_id")})
        elif result.get("conflict"):
            self._drain_events.append({"ts": _ts(), "session": session,
                                       "outcome": "conflict",
                                       "error": result.get("error")})
        else:
            self._drain_events.append({"ts": _ts(), "session": session,
                                       "outcome": "error",
                                       "error": result.get("error")})

    async def handle(self, req: dict) -> dict:
        verb = req.get("verb")
        params = req.get("params") or {}
        session = params.get("session")
        tab = params.get("tab")
        actor = params.get("actor", "operator")

        if verb == "ping":
            return {"ok": True, "sessions": sorted(self.bridges)}
        if verb == "sessions":
            # Live-session discovery (agent-surface slice #2, 2026-12-28):
            # aggregate the tab rows of every session the daemon holds a
            # shell bridge for — the router session burned real calls on
            # guess-and-check (ls of the sessions root). A session whose
            # shell is unreachable STILL lists, with the error — a
            # dehydrated/closed session must not vanish silently (the
            # agent learns the name is known-but-not-open instead of
            # guessing).
            #
            # Slice 3 union (FG-14, 2026-12-29): self.bridges is an
            # IN-MEMORY lazy map — a live session whose shell.sock exists
            # but which this daemon never served (shell started before the
            # daemon, or served by a previous daemon life) was invisible.
            # Union the bridge keys with a ROOT scan (directories
            # containing shell.sock; store.list_sessions precedent).
            # daemon.sock lives at ROOT itself, not in session dirs — a
            # ROOT/*/shell.sock scan excludes it naturally. Scanned-but-
            # unbridged sessions go through the same lazy-connect
            # bridge_for() path (connect never spawns: an existing
            # shell.sock means the shell is already alive) with the same
            # error tolerance — a present-but-unresponsive shell.sock
            # lists with the {session, tabs: [], error} shape.
            names = set(self.bridges)
            if ROOT.is_dir():
                for child in ROOT.iterdir():
                    if child.is_dir() and (child / "shell.sock").exists():
                        names.add(child.name)
            out = []
            for name in sorted(names):
                try:
                    res = await self.bridge_for(name).request("tabs", {})
                    out.append({"session": name,
                                "tabs": res.get("tabs", []),
                                "activeId": res.get("activeId")})
                except Exception as e:
                    out.append({"session": name, "tabs": [],
                                "error": str(e)})
            return {"sessions": out}
        if verb == "drain_status":
            # Slice 4 (FG-4/FG-5): daemon-local capture/drain truth. The
            # trigger path was fire-and-forget-invisible (106/231 triggers
            # 409'd in the 12-28 lanes; timestamp-less logs; no fact-minted
            # confirmation channel). Introspection class: NOT dispatch-
            # gated, NO shell hop — answered entirely from daemon memory
            # (timers, _drain_events) + the sessions root (staged files).
            # Post-drain run state is the api's (GET /providers/<name>/runs):
            # the SKILL.md recipe points there; this verb is the LOCAL half.
            names: set[str] = set(self.bridges) | set(self._drain_timers)
            for ev in self._drain_events:
                if ev.get("session"):
                    names.add(ev["session"])
            # every ROOT session dir with staged captures answers too — a
            # dehydrated session waiting on the heartbeat drain has NO
            # shell.sock and NO bridge, but its staged files are exactly
            # what the agent came to check
            if ROOT.is_dir():
                for child in ROOT.iterdir():
                    if not child.is_dir():
                        continue
                    if any((child / d).is_dir()
                           and any(p.is_file() for p in (child / d).iterdir())
                           for d in ("downloads", "screenshots")):
                        names.add(child.name)
            if session:
                # an asked-for session always answers, even with nothing
                names.add(session)
            sessions_out = {}
            for name in sorted(names):
                sdir = ROOT / name
                last: dict | None = None
                for ev in reversed(self._drain_events):
                    if ev.get("session") == name:
                        last = {"ts": ev.get("ts"),
                                "outcome": ev.get("outcome")}
                        if ev.get("run_id") is not None:
                            last["run_id"] = ev["run_id"]
                        if ev.get("error"):
                            last["error"] = ev["error"]
                        break
                sessions_out[name] = {
                    "staged": staged_files(sdir),
                    "dirs": [d for d in ("downloads", "screenshots")
                             if (sdir / d).is_dir()],
                    "pending_drain_timer": name in self._drain_timers,
                    "last_trigger": last,
                }
            return {"daemon": {"pid": os.getpid(),
                               "started_at": self.started_at,
                               "root": str(ROOT)},
                    "sessions": sessions_out}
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
                self.arbiter.tabs[(session, tab_id)] = {
                    "control": AGENT, "useQueued": False, "handback": False,
                    "reason": params.get("reason") or None,
                }
            return res
        if verb == "close_tab":
            # Agent close of its OWN held tab (issue #1 — the tidy-up half
            # of new_tab). Open tabs are the operator's browsing; closing
            # is not "light" input — agent-held only, mirrored by the
            # shell-side gateClose (defense in depth). The shell's
            # tab_closed event drops the arbiter entry + resolves waiters.
            if self.arbiter.check(session, tab) != AGENT:
                reason = f"tab {tab} is {holder_name(self.arbiter.meta(session, tab))}"
                await self._emit_fact(session, "dispatch_refused",
                                      {"tab": tab, "verb": verb, "actor": actor, "reason": reason})
                raise RuntimeError("dispatch_refused: " + reason)
            return await self.bridge_for(session).request("close_tab", params)
        if verb == "note":
            # the operator's late grab note (UI: reason typed AFTER the
            # one-click take-over landed) — attaches to the operator-held
            # tab and emits the use_note fact via the shell
            if not isinstance(tab, int) or not (params.get("reason") or "").strip():
                raise RuntimeError("note needs a tab and a reason")
            ok = await self.arbiter.set_note(session, tab, params["reason"].strip())
            if not ok:
                raise RuntimeError("note needs an operator-held tab")
            await self.bridge_for(session).request("note", {
                "tab": tab, "actor": actor, "reason": params["reason"].strip(),
            })
            return {"ok": True, "tab": tab}
        if verb in ("use", "release", "withdraw_use"):
            if verb == "withdraw_use":
                # internal: a blocking use timed out — withdraw the queued
                # ask (same shell path as an explicit agent release)
                ok, outcome, to, _ = await self.arbiter.apply_release(session, tab, AGENT)
                if not ok or outcome != "withdraw":
                    raise RuntimeError("no queued use to withdraw")
                await self.bridge_for(session).request("control", {
                    "tab": tab, "verb": "release", "actor": AGENT,
                })
                return {"ok": True, "tab": tab, "to": "withdrawn"}
            if verb == "use":
                ok, outcome, reason = await self.arbiter.apply_use(session, tab, actor, params.get("reason"))
                if not ok:
                    raise RuntimeError(reason)
                if outcome == "noop":
                    return {"ok": True, "tab": tab, "control": self.arbiter.check(session, tab)}
                await self.bridge_for(session).request("control", {
                    "tab": tab, "verb": "use", "actor": actor,
                    "reason": params.get("reason"),
                })
                if outcome == "queue" and actor == AGENT:
                    wait = params.get("wait")
                    if wait == 0:
                        return {"ok": True, "tab": tab, "control": OPERATOR,
                                "queued": True}
                    # block until the operator releases (default: no
                    # timeout — the operator ruling), or until the ask is
                    # withdrawn (a wait budget expiring withdraws it)
                    return await self._await_handover(session, tab, wait, actor)
                return {"ok": True, "tab": tab,
                        "control": self.arbiter.check(session, tab),
                        "outcome": outcome}
            # release
            ok, outcome, to, reason = await self.arbiter.apply_release(session, tab, actor)
            if not ok:
                raise RuntimeError(reason)
            await self.bridge_for(session).request("control", {
                "tab": tab, "verb": "release", "actor": actor,
                "reason": params.get("reason"),
            })
            if to == AGENT:
                self._resolve_waiter(session, tab, granted=True, actor=actor)
            elif to == "withdrawn":
                self._resolve_waiter(session, tab, granted=False, why="use withdrawn")
            return {"ok": True, "tab": tab, "to": to}
        if verb in DISPATCH_VERBS:
            if self.arbiter.check(session, tab) == OPERATOR:
                reason = f"tab {tab} is {holder_name(self.arbiter.meta(session, tab))}"
                await self._emit_fact(session, "dispatch_refused",
                                      {"tab": tab, "verb": verb, "actor": actor, "reason": reason})
                raise RuntimeError("dispatch_refused: " + reason)
            return await self.bridge_for(session).request(verb, params)
        if verb in ("snapshot", "content", "query", "screenshot"):
            # Introspection (RFC-013 §12.4): always allowed — a selector
            # read sees what `content` sees, structured (#2); pixels are a
            # LOOK too (#18, lands in the screenshots/ custody stream).
            return await self.bridge_for(session).request(verb, params)
        if verb == "wait_for":
            # Introspection too (issue #4): it only reads, never inputs —
            # composes with snapshot (click → wait_for → snapshot). The
            # shell pads the caller's budget by +5s (bridge.cjs
            # waitForBudgetMs) so the in-page deadline fires first; the
            # hop pads +3s MORE so the shell's structured {ok:false,
            # timedOut} always wins the race (layering — see
            # BridgeConnection.SHELL_BUDGETS_S).
            timeout = BridgeConnection.VERB_TIMEOUTS["wait_for"]
            try:
                t = float(params.get("timeout"))
                if t > 0:
                    timeout = min(t, 60.0) + 8.0
            except (TypeError, ValueError):
                pass
            return await self.bridge_for(session).request(verb, params, timeout=timeout)
        raise RuntimeError(f"unknown verb {verb}")

    # ---- queued use → agent notification (the blocking `use`) ----

    async def _await_handover(self, session: str, tab: int,
                              wait: float | None, actor: str) -> dict:
        """Block until the operator's release hands the tab over, the ask
        is withdrawn (timeout — the queue entry is withdrawn too, per the
        operator ruling), the tab closes, or the bridge is lost. `wait`
        None = no timeout (the ruling: unspecified timeout = block until
        released); N = withdraw after N seconds."""
        key = (session, tab)
        fut: asyncio.Future = asyncio.get_event_loop().create_future()
        self._waiters[key] = fut
        started = time.monotonic()
        try:
            if wait is None:
                granted_by = await fut
            else:
                granted_by = await asyncio.wait_for(fut, timeout=float(wait))
            return {"ok": True, "tab": tab, "control": AGENT,
                    "waited": round(time.monotonic() - started, 3),
                    "handed_by": granted_by}
        except asyncio.TimeoutError:
            # the ask expires WITH its queue entry — the operator is never
            # left with a stale amber chip; re-use re-queues cheaply
            try:
                await self.handle({"verb": "withdraw_use",
                                   "params": {"session": session, "tab": tab}})
            except Exception:
                pass
            raise RuntimeError(
                f"use timed out after {wait:g}s — ask withdrawn "
                "(use again to re-queue)")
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


def _rename_stale_legacy_log(path: Path | None = None) -> Path | None:
    """Rename a STALE old-generation daemon log out of the way at startup
    (docs-day log hygiene): the documented `bridge-daemon.log` is a legacy
    pre-auto-spawn file; the LIVE log is `bridge-daemon-stdout.log` (the
    auto-spawn appends there — bridge_agent._ensure_daemon). The rename
    keeps the old bytes readable while freeing the confusing path — a
    rename, NEVER a delete, and `bridge-daemon-stdout.log` is never
    touched. A pre-existing `.stale` is overwritten (os.replace). Startup
    never fails on the rename: every OSError is swallowed."""
    src = path or (Path.home() / ".local" / "state" / "terrarium"
                   / "bridge-daemon.log")
    try:
        if src.exists():
            dst = src.parent / (src.name + ".stale")
            os.replace(src, dst)
            print(f"[{_ts()}] [bridge-daemon] legacy log renamed {src} -> {dst}",
                  flush=True)
            return dst
    except OSError:
        pass
    return None


def main() -> None:
    print(f"[{_ts()}] bridge-daemon starting pid={os.getpid()} root={ROOT} "
          f"python={sys.executable}", flush=True)
    _rename_stale_legacy_log()
    ROOT.mkdir(parents=True, exist_ok=True)
    try:
        DAEMON_SOCK.unlink()
    except FileNotFoundError:
        pass
    daemon = BridgeDaemon()
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)

    def _sigterm(*_):
        # Unlink ONLY if we still own the files: a hung daemon TERM'd twice
        # re-ran this handler after a successor had already taken over and
        # deleted the SUCCESSOR's pid+sock (found live 2026-11-30 during the
        # two-verb deploy — the replacement daemon became unreachable while
        # still listening on a vanished path).
        owned = False
        try:
            if PID_FILE.read_text().strip() == str(os.getpid()):
                owned = True
                PID_FILE.unlink()
        except (FileNotFoundError, OSError):
            pass
        if owned:
            try:
                DAEMON_SOCK.unlink()
            except OSError:
                pass
        loop.stop()

    signal.signal(signal.SIGTERM, _sigterm)
    signal.signal(signal.SIGINT, _sigterm)

    PID_FILE.write_text(str(os.getpid()))
    print(f"[{_ts()}] [bridge-daemon] listening on {DAEMON_SOCK} (pid {os.getpid()})", flush=True)
    loop.run_until_complete(daemon.serve())


if __name__ == "__main__":
    main()
