'use strict';
// §12.1 control model — TWO VERBS (use/release), TWO STATES (open/held),
// operator-over-agent hierarchy. Redesign ruling 2026-11-30 (operator):
// request→grant, the claimed pin, and commandeer were verb bloat — control
// is implicit in WHO IS USING the tab:
//   use(actor):  open → held(actor). On a tab the OPERATOR holds, an
//     agent's use QUEUES (no control taken — a notification + amber chip
//     instead) and the operator's release hands over automatically. On a
//     tab the AGENT holds, the operator's use PREEMPTS immediately (fence
//     lifts); the tab returns to the agent when the operator releases.
//   release(actor): the holder lets go — to a queued agent, else to a
//     preempted agent (hand-back), else to open. An agent releasing while
//     only QUEUED withdraws its ask.
// Dispatch is likewise hierarchy-shaped: agent input is allowed on OPEN
// tabs (light, untracked, non-exclusive — §12.2 spirit) and refused only
// where the operator HOLDS (their use = exclusive hold).
// SHELL-SIDE MIRROR: the daemon's arbiter is the policy brain; this module
// mirrors state and gates dispatch locally (defense in depth, §8). Must
// stay in parity with memogarden_sessions/bridge_daemon.py (USE_TABLE/
// RELEASE_TABLE + rules) — parity is asserted by tests/test_bridge_daemon.py.
const OPEN = 'open';
const OPERATOR = 'operator';
const AGENT = 'agent';

// Tab control meta (per tab): {control, useQueued, handback, reason}
//   control:  OPEN | OPERATOR | AGENT  (OPERATOR/AGENT = tab is HELD)
//   useQueued: an agent use is queued against an operator-held tab
//   handback:  operator holds a PREEMPTED tab (release returns it to the agent)
//   reason:    the queued agent's ask reason, or (after a grab note) the
//              operator's reason surfaced back to the agent

// Parity-checked against the daemon (bridge_daemon.py USE_TABLE).
//   acquire → actor takes the tab (held by actor)
//   noop    → actor already holds it (no event, no state change)
//   queue   → agent's ask queues against an operator-held tab
//   preempt → operator takes over an agent-held tab (agent remembered)
const USE_TABLE = {
  open:     { agent: 'acquire', operator: 'acquire' },
  operator: { agent: 'queue',   operator: 'noop' },
  agent:    { agent: 'noop',    operator: 'preempt' },
};

// Parity-checked. operator/agent row: withdraw iff useQueued, else refuse.
//   letgo    → holder releases (to queued/preempted agent or open)
//   withdraw → agent cancels its queued ask (no control change)
//   refuse   → not the holder and nothing queued
const RELEASE_TABLE = {
  open:     { agent: 'refuse', operator: 'refuse' },
  operator: { agent: 'withdraw_or_refuse', operator: 'letgo' },
  agent:    { agent: 'letgo', operator: 'refuse' },
};

function initialMeta() {
  return { control: OPEN, useQueued: false, handback: false, reason: null };
}

// internal outcome code → the human form carried on the §12.1 fact
const OUTCOME_FIELD = { acquire: 'acquired', queue: 'queued', preempt: 'preempted' };

/** Pure verb application. Returns
 *   {ok, meta, event?, fields?, outcome?}  on success
 *   {ok: false, reason}                    on refusal (a fact, not a suggestion)
 * `reason` is the agent's ask reason on use, the operator's grab/pin note
 * (optional), unused on release. */
function applyVerb(meta, verb, actor, reason) {
  const m = meta || initialMeta();
  if (verb === 'use') {
    const outcome = (USE_TABLE[m.control] || USE_TABLE.open)[actor];
    if (outcome === 'refuse') return { ok: false, reason: 'unknown actor ' + actor };
    if (outcome === 'noop') return { ok: true, meta: m, outcome };
    if (outcome === 'acquire') {
      return {
        ok: true, outcome,
        meta: { control: actor, useQueued: false, handback: false,
                reason: reason || null },
        event: 'tab_used',
        fields: { actor, outcome: OUTCOME_FIELD[outcome], reason: reason || undefined },
      };
    }
    if (outcome === 'queue') {
      return {
        ok: true, outcome,
        meta: { control: OPERATOR, useQueued: true, handback: m.handback,
                reason: reason || m.reason },
        event: 'tab_used',
        fields: { actor, outcome: OUTCOME_FIELD[outcome], reason: reason || undefined },
      };
    }
    // preempt: operator takes over; the agent is remembered for hand-back.
    // An immediate CLI reason rides the meta too (the UI path fills it
    // afterwards via the late note)
    return {
      ok: true, outcome,
      meta: { control: OPERATOR, useQueued: false, handback: true, reason: reason || null },
      event: 'tab_used',
      fields: { actor, outcome: OUTCOME_FIELD[outcome], reason: reason || undefined },
    };
  }
  if (verb === 'release') {
    const outcome = (RELEASE_TABLE[m.control] || RELEASE_TABLE.open)[actor];
    if (outcome === 'refuse' ||
        (outcome === 'withdraw_or_refuse' && !m.useQueued)) {
      return { ok: false, reason: 'nothing to release (tab ' + m.control + ', actor ' + actor + ')' };
    }
    if (outcome === 'withdraw_or_refuse') {
      return {
        ok: true, outcome: 'withdraw',
        meta: { control: OPERATOR, useQueued: false, handback: m.handback, reason: null },
        event: 'tab_released',
        fields: { actor, to: 'withdrawn' },
      };
    }
    // letgo: to the queued agent, else the preempted agent, else open
    const toAgent = !!(m.useQueued || m.handback);
    return {
      ok: true, outcome: 'letgo',
      meta: toAgent
        ? { control: AGENT, useQueued: false, handback: false,
            reason: m.useQueued ? m.reason : null }
        : initialMeta(),
      event: 'tab_released',
      fields: { actor, to: toAgent ? AGENT : OPEN },
    };
  }
  return { ok: false, reason: 'unknown verb ' + verb };
}

/** Dispatch gate: agent input is refused ONLY where the operator holds.
 *  Open tabs accept light agent input (untracked, non-exclusive);
 *  agent-held tabs are the agent's by construction. */
function canDispatch(control) { return control !== OPERATOR; }

function holderName(meta) {
  const control = (meta || {}).control || OPEN;
  const queued = !!(meta || {}).useQueued;
  if (control === OPERATOR) return queued
    ? 'held by the operator (your use is queued — they release it to you)'
    : 'held by the operator';
  if (control === AGENT) return 'held by the agent';
  return 'open';
}

module.exports = { OPEN, OPERATOR, AGENT, USE_TABLE, RELEASE_TABLE, initialMeta, applyVerb, canDispatch, holderName };
