"""Per-tab control arbiter - RFC-013 spike.

Implements the RFC-013 section 5 locked invariants as far as a
single-process spike exercises them:

1. Control unit = tab.
2. Operator sovereignty: operator_commandeer is legal whenever a tab is
   agent-held; the agent must always yield. Commandeer is an override for
   a specific purpose, not a tug-of-war move - an optional reason is
   recorded on the event.
3. Transitions are explicit named events, appended to a JSONL event log in
   fact shape (ts, seq, event, tab, actor, from, to) - Core integration
   comes later; this is the vocabulary dry-run.
4. Arbitration is local - no network, no Core round-trip.
5. The arbiter is the only path to the browser for agent INPUT: all agent
   input goes through Arbiter.guarded, which enforces the gating.
   Introspection (read-only evaluate) is deliberately NOT gated: control
   gates input, not reads.

The operator is never SILENTLY locked out: agent-held tabs may
soft-intercept physical input (in-page pane) to prevent inadvertent
keystrokes, but every interception must surface an immediate override
path (pane toast with a Commandeer button, or the terminal command).
Soft locks guard against accidents, not against the operator - they are
not an access-control mechanism.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from pathlib import Path

OPERATOR = "operator"
AGENT = "agent"


@dataclass
class TabControl:
    tab_id: int
    label: str
    state: str = OPERATOR
    pending_request: bool = False


class Arbiter:
    """Per-tab control state machine with a fact-shaped event log."""

    def __init__(self, event_log, on_transition=None):
        self.tabs = {}
        self.event_log = Path(event_log)
        self.on_transition = on_transition
        # Seq continues across daemon restarts: the Core drain (RFC-013
        # ingestion register, item B4) watermarks events by per-session
        # seq, so a reset would replay already-drained history.
        self._seq = self._last_seq()

    def _last_seq(self) -> int:
        """Highest seq already in the log (0 for a fresh file)."""
        if not self.event_log.exists():
            return 0
        seq = 0
        with self.event_log.open() as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    seq = max(seq, int(json.loads(line).get("seq", 0)))
                except ValueError:
                    continue
        return seq

    # ------------------------------------------------------------------ setup

    def register_tab(self, tab_id, label):
        self.tabs[tab_id] = TabControl(tab_id=tab_id, label=label)
        self._log("register_tab", tab_id, actor="daemon", frm=OPERATOR, to=OPERATOR)

    # ------------------------------------------------------------ transitions

    def agent_request(self, tab_id, actor="agent"):
        t = self.tabs[tab_id]
        if t.state != OPERATOR:
            return self._refuse_transition(tab_id, actor, "agent_request",
                                           "tab held by " + t.state)
        if t.pending_request:
            return self._refuse_transition(tab_id, actor, "agent_request",
                                           "request already pending")
        t.pending_request = True
        self._log("agent_request", tab_id, actor=actor, to="requested")
        self._notify(tab_id)
        return True

    def operator_grant(self, tab_id, actor="operator"):
        t = self.tabs[tab_id]
        if t.state != OPERATOR:
            return self._refuse_transition(tab_id, actor, "operator_grant",
                                           "tab held by " + t.state)
        t.pending_request = False
        t.state = AGENT
        self._log("operator_grant", tab_id, actor=actor, frm=OPERATOR, to=AGENT)
        self._notify(tab_id)
        return True

    def operator_commandeer(self, tab_id, actor="operator", reason=None):
        """Override for a specific purpose - always legal, agent always yields."""
        t = self.tabs[tab_id]
        if t.state != AGENT:
            return self._refuse_transition(tab_id, actor, "operator_commandeer",
                                           "tab already operator-held")
        t.state = OPERATOR
        t.pending_request = False
        extra = {"reason": reason} if reason else {}
        self._log("operator_commandeer", tab_id, actor=actor,
                  frm=AGENT, to=OPERATOR, **extra)
        self._notify(tab_id)
        return True

    def agent_release(self, tab_id, actor="agent"):
        t = self.tabs[tab_id]
        if t.state != AGENT:
            return self._refuse_transition(tab_id, actor, "agent_release",
                                           "tab not agent-held")
        t.state = OPERATOR
        self._log("agent_release", tab_id, actor=actor, frm=AGENT, to=OPERATOR)
        self._notify(tab_id)
        return True

    def unregister_tab(self, tab_id, actor="daemon", reason="tab closed"):
        """Log a tab leaving the session (user closed it). Not a control
        transition - a bookkeeping event, still fact-shaped."""
        if tab_id not in self.tabs:
            return False
        frm = self.tabs[tab_id].state
        self._log("unregister_tab", tab_id, actor=actor,
                  frm=frm, to="closed", reason=reason)
        del self.tabs[tab_id]
        return True

    # --------------------------------------------------------------- refusals

    def refuse_dispatch(self, tab_id, reason):
        """Public refusal for async dispatch paths (governed.py); the spike's
        guarded() logs through this too."""
        self._log("dispatch_refused", tab_id, actor="agent", reason=reason)
        return False

    def _refuse_transition(self, tab_id, actor, attempt, reason):
        self._log("transition_refused", tab_id, actor=actor,
                  attempt=attempt, reason=reason)
        return False

    def _notify(self, tab_id):
        if self.on_transition:
            self.on_transition(tab_id)

    # ----------------------------------------------------------------- gating

    def guarded(self, tab_id, page, action, description=""):
        """Dispatch ONE agent input action iff the tab is agent-held.

        action is a zero-arg callable performing Playwright calls; the gate
        is checked per call, so a mid-flight seize takes effect at the next
        dispatched action.
        """
        if self.tabs[tab_id].state != AGENT:
            self._log("dispatch_refused", tab_id, actor="agent",
                      reason="held by " + self.tabs[tab_id].state)
            return False
        action()
        return True

    # ------------------------------------------------------------- event log

    def emit(self, event, actor=None, **fields):
        """Append a SESSION-LEVEL lifecycle event (no tab): RFC-013
        lifecycle_facts vocabulary - download_captured, and later
        session_opened/dehydrated and friends. Same envelope as control
        events minus tab/label/from/to."""
        self._seq += 1
        rec = {"ts": round(time.time(), 3), "seq": self._seq, "event": event}
        if actor:
            rec["actor"] = actor
        rec.update(fields)
        with self.event_log.open("a") as f:
            f.write(json.dumps(rec) + "\n")
        print("  [%03d] %s" % (self._seq, event), flush=True)
        return rec

    def _log(self, event, tab_id, actor, frm=None, to=None, **extra):
        self._seq += 1
        label = self.tabs[tab_id].label if tab_id in self.tabs else "?"
        rec = {"ts": round(time.time(), 3), "seq": self._seq, "event": event,
               "tab": tab_id, "label": label, "actor": actor}
        if frm is not None:
            rec["from"] = frm
        if to is not None:
            rec["to"] = to
        if extra:
            rec.update(extra)
        with self.event_log.open("a") as f:
            f.write(json.dumps(rec) + "\n")
        span = "%s -> %s" % (frm, to) if (frm and to) else (to or frm or "")
        reason = extra.get("reason", "")
        suffix = " (%s)" % reason if reason else ""
        print("  [%03d] %-20s tab=%d %-26s actor=%s%s"
              % (self._seq, event, tab_id, span, actor, suffix))
