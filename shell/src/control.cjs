'use strict';
// §12.1 control-state machine — SHELL-SIDE MIRROR. The daemon's arbiter is
// the policy brain; this module mirrors state and gates dispatch locally so
// the shell refuses dispatch on non-agent-held tabs even if the daemon errs
// (defense in depth, architecture §8). Must stay in parity with
// memogarden_sessions/bridge_daemon.py TRANSITIONS — parity is asserted by
// tests/control-parity.test.mjs.
const OPERATOR = 'operator';
const PENDING = 'pending';
const AGENT = 'agent';
// Operator-CLAIMED: the operator's pin on a tab — agents can neither
// request nor direct-claim it (the grab-proof guarantee). Not a fencing
// state: the operator uses the tab normally; only agent acquisition is
// blocked. Does not survive a daemon restart (same as grants — the daemon
// arbiter is the in-memory authority).
const CLAIMED = 'claimed';

// action → {from[], to, event, actor: 'agent'|'operator'}
const TRANSITIONS = {
  request: { from: [OPERATOR], to: PENDING, event: 'agent_request', mover: 'agent' },
  grant: { from: [PENDING], to: AGENT, event: 'operator_grant', mover: 'operator' },
  commandeer: { from: [PENDING, AGENT], to: OPERATOR, event: 'operator_commandeer', mover: 'operator' },
  release: { from: [AGENT], to: OPERATOR, event: 'agent_release', mover: 'agent' },
  // Direct agent acquisition (2026-11-30 operator request): takes an
  // UNCLAIMED tab immediately — no grant round-trip; the shell notifies
  // the operator instead. Refused from claimed (the pin holds) and from
  // pending (a pending request awaits the operator's decision, not a
  // self-grant).
  claim: { from: [OPERATOR], to: AGENT, event: 'agent_claim', mover: 'agent' },
  // Operator pin (unclaim = release it back). From pending it doubles as
  // the request DENIAL: the pending request dies as the tab pins.
  operator_claim: { from: [OPERATOR, PENDING], to: CLAIMED, event: 'operator_claim', mover: 'operator' },
  operator_unclaim: { from: [CLAIMED], to: OPERATOR, event: 'operator_unclaim', mover: 'operator' },
};

/** Pure transition: returns {ok, state, event, reason?}. */
function transition(state, action, actor) {
  const t = TRANSITIONS[action];
  if (!t) return { ok: false, state, event: 'transition_refused', reason: 'unknown action ' + action };
  if (!t.from.includes(state)) {
    return { ok: false, state, event: 'transition_refused', reason: action + ' requires ' + t.from.join('|') + ' (state=' + state + ')' };
  }
  if (actor !== t.mover) {
    return { ok: false, state, event: 'transition_refused', reason: action + ' is a ' + t.mover + ' move (actor=' + actor + ')' };
  }
  return { ok: true, state: t.to, event: t.event };
}

function canDispatch(state) { return state === AGENT; }

module.exports = { OPERATOR, PENDING, AGENT, CLAIMED, TRANSITIONS, transition, canDispatch };
