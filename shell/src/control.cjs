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

// action → {from[], to, event, actor: 'agent'|'operator'}
const TRANSITIONS = {
  request: { from: [OPERATOR], to: PENDING, event: 'agent_request', mover: 'agent' },
  grant: { from: [PENDING], to: AGENT, event: 'operator_grant', mover: 'operator' },
  commandeer: { from: [PENDING, AGENT], to: OPERATOR, event: 'operator_commandeer', mover: 'operator' },
  release: { from: [AGENT], to: OPERATOR, event: 'agent_release', mover: 'agent' },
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

module.exports = { OPERATOR, PENDING, AGENT, TRANSITIONS, transition, canDispatch };
