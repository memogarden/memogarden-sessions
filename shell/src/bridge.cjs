'use strict';
// Per-session control bridge: a 0600 unix socket the memogarden-sessions
// daemon connects to (sole intended client; fs perms are the access control
// — RFC-013 §4 spirit: no TCP ports, ever). Frame protocol both directions:
// 4-byte big-endian length + JSON. Shapes:
//   {type:'req', id, verb, params}  → {type:'res', id, ok, result|error}
//   {type:'event', event, ...}      (unsolicited, either direction)
//
// Gating: dispatch verbs (fill/click/navigate/press_key/set_files) are
// refused unless the tab is agent-held (shell-side enforcement — defense
// in depth on top of the daemon's arbiter). Control transitions arrive as
// 'control' requests from
// the daemon's arbiter and are mirrored + emitted into the custody event
// log (the shell is the single writer; emit-fact is whitelist-restricted).
const fs = require('fs');
const net = require('net');
const { transition, canDispatch } = require('./control.cjs');
const { toURL } = require('./urlnorm.cjs');

// Timeouts are per-verb and page-bound verbs race the clock (a hung
// renderer must never wedge the bridge; a late result is discarded —
// timeout is NOT cancellation, the action may still land in the page).
const VERB_TIMEOUT_MS = {
  snapshot: 10000, content: 10000, fill: 10000, click: 10000,
  navigate: 30000, // loadURL resolves on did-finish-load — slow pages eat budget
  press_key: 5000, set_files: 20000, // CDP round-trips per file
  new_tab: 10000, // create() is sync; loadURL inside it is fire-and-forget
};
function withTimeout(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => { const e = new Error(label + ' timed out after ' + ms + 'ms'); e.timedOut = true; rej(e); }, ms)),
  ]);
}

const FACT_WHITELIST = new Set([
  'agent_request', 'operator_grant', 'operator_commandeer', 'agent_release',
  'agent_claim', 'operator_claim', 'operator_unclaim',
  'dispatch_refused', 'transition_refused',
]);

function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(payload.length, 0);
  return Buffer.concat([head, payload]);
}

function createFrameSplitter(onFrame) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) break;
      const payload = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      try { onFrame(JSON.parse(payload.toString('utf8'))); } catch {}
    }
  };
}

class Bridge {
  constructor({ socketPath, tabs, log, sessionName, machine, notify }) {
    this.socketPath = socketPath;
    this.tabs = tabs;
    this.log = log;
    this.sessionName = sessionName;
    this.machine = machine;
    // Desktop-notification hook (2026-11-30 operator request): agent-actor
    // control moves ping the operator — visibility is the governance for
    // direct claims. Optional; tests inject a stub.
    this.notify = notify || null;
    this.conns = new Set();
    this.server = null;
  }

  start() {
    try { fs.unlinkSync(this.socketPath); } catch {}
    this.server = net.createServer((conn) => {
      this.conns.add(conn);
      conn.on('data', createFrameSplitter((frame) => { if (frame && frame.type === 'req') this.handleReq(frame, conn); }));
      conn.on('error', () => {});
      conn.on('close', () => this.conns.delete(conn));
      // The connecting daemon owns arbitration: reset the mirror (a fresh
      // arbiter knows nothing of grants made under a previous daemon).
      this.tabs.resetControls();
      try { conn.write(encodeFrame({ type: 'event', event: 'hello', session: this.sessionName })); } catch {}
    });
    this.server.listen(this.socketPath);
    this.server.on('listening', () => { try { fs.chmodSync(this.socketPath, 0o600); } catch {} });
  }

  broadcast(frame) {
    for (const c of this.conns) { try { c.write(encodeFrame(frame)); } catch {} }
  }

  reply(conn, id, ok, result, error) {
    try {
      const res = { type: 'res', id, ok };
      if (ok) res.result = result; else res.error = error;
      conn.write(encodeFrame(res));
    } catch {}
  }

  handleReq(req, conn) {
    const { id, verb, params = {} } = req;
    Promise.resolve(this.route(verb, params))
      .then((result) => this.reply(conn, id, true, result))
      .catch((e) => {
        if (e && e.refused) {
          this.log.emit('dispatch_refused', {
            tab: params.tab, verb, actor: params.actor || 'agent',
            reason: e.message, session: this.sessionName, machine: this.machine,
          });
          return this.reply(conn, id, false, null, 'dispatch_refused: ' + e.message);
        }
        return this.reply(conn, id, false, null, String((e && e.message) || e));
      });
  }

  async route(verb, params) {
    switch (verb) {
      case 'tabs': return this.tabs.list();
      case 'new_tab': {
        // Agent-created tabs are BORN AGENT-HELD (composition-era design
        // rule carried into the shell era): no grant round-trip. The
        // daemon mirrors its arbiter from the returned id; the operator
        // sees the held banner + reason and can commandeer as always.
        const url = params.url ? toURL(params.url) : null;
        if (params.url && !url) {
          throw new Error('cannot parse URL: ' + String(params.url).slice(0, 120));
        }
        const id = this.tabs.create(url);
        this.tabs.setControl(id, 'agent', params.reason);
        this.log.emit('tab_opened', {
          tab: id, actor: 'agent', born: 'agent',
          url: url || undefined, reason: params.reason || undefined,
          session: this.sessionName, machine: this.machine,
        });
        return { tab: id, control: 'agent' };
      }
      case 'snapshot': return withTimeout(this.tabs.snapshot(params.tab), VERB_TIMEOUT_MS.snapshot, 'snapshot');
      case 'content': return { text: await withTimeout(this.tabs.content(params.tab), VERB_TIMEOUT_MS.content, 'content') };
      case 'fill': {
        this.gate(params.tab);
        return withTimeout(this.tabs.fill(params.tab, params.target, params.value), VERB_TIMEOUT_MS.fill, 'fill');
      }
      case 'click': {
        this.gate(params.tab);
        return withTimeout(this.tabs.click(params.tab, params.target), VERB_TIMEOUT_MS.click, 'click');
      }
      case 'navigate': {
        this.gate(params.tab);
        return withTimeout(this.tabs.navigateTab(params.tab, params.url, params.actor), VERB_TIMEOUT_MS.navigate, 'navigate');
      }
      case 'press_key': {
        this.gate(params.tab);
        return withTimeout(this.tabs.pressKey(params.tab, params.key, params.modifiers, params.target), VERB_TIMEOUT_MS.press_key, 'press_key');
      }
      case 'set_files': {
        this.gate(params.tab);
        return withTimeout(this.tabs.setFiles(params.tab, params.target, params.paths, params.index), VERB_TIMEOUT_MS.set_files, 'set_files');
      }
      case 'control': {
        // The daemon arbiter's decision: mirror state + emit the §12.1 fact
        const { tab, action, actor, reason } = params;
        return this.applyControl(tab, action, actor, reason, { broadcast: false });
      }
      case 'emit-fact': {
        const { event, fields = {} } = params;
        if (!FACT_WHITELIST.has(event)) throw new Error('event not whitelisted: ' + event);
        this.log.emit(event, { ...fields, session: this.sessionName, machine: this.machine });
        return {};
      }
      default: throw new Error('unknown verb ' + verb);
    }
  }

  /**
   * Apply a §12.1 transition shell-side. Daemon-initiated control requests
   * come through route('control') with broadcast:false (the daemon already
   * mirrored its own arbiter). OPERATOR-INITIATED control (tab UI buttons)
   * calls operatorControl(): the shell is the state authority + single
   * custody writer, and the daemon's arbiter mirror syncs from the
   * control_changed broadcast.
   */
  applyControl(tab, action, actor, reason, { broadcast }) {
    const cur = this.tabs.controlOf(tab);
    const t = transition(cur, action, actor);
    this.log.emit(t.event, {
      tab, actor,
      reason: reason || (t.ok ? undefined : t.reason),
      from: t.ok ? cur : undefined,
      to: t.ok ? t.state : undefined,
      session: this.sessionName, machine: this.machine,
    });
    if (t.ok) {
      this.tabs.setControl(tab, t.state, action === 'request' ? reason : undefined);
      if (broadcast) {
        this.broadcast({ type: 'event', event: 'control_changed', tab, state: t.state, action, actor });
      }
      if (actor === 'agent' && this.notify) this.notifyAgentMove(tab, t.event, reason);
    }
    if (!t.ok) { const e = new Error(t.reason); e.refused = true; throw e; }
    return { state: t.state, event: t.event };
  }

  /** Agent-actor control moves ping the operator's desktop (request is
   *  critical: the agent is BLOCKED until the grant lands). Operator-actor
   *  moves never notify — the operator just did them. */
  notifyAgentMove(tab, event, reason) {
    const summary = {
      agent_request: 'Terrarium: agent requests a tab',
      agent_claim: 'Terrarium: agent claimed a tab',
      agent_release: 'Terrarium: agent released a tab',
    }[event];
    if (!summary) return;
    let title = null;
    try { title = (this.tabs.list().tabs.find((t) => t.id === tab) || {}).title || null; } catch {}
    const what = this.sessionName + ' · tab ' + tab + (title ? ' — ' + title : '');
    const body = event === 'agent_request'
      ? what + '\n' + (reason || '(no reason given)')
      : what + (reason ? '\n' + reason : '');
    try { this.notify(summary, body, { urgency: event === 'agent_request' ? 'critical' : 'normal' }); } catch {}
  }

  operatorControl(tab, action, reason) {
    return this.applyControl(tab, action, 'operator', reason, { broadcast: true });
  }

  /** Shell-side gating (defense in depth — the arbiter already decided). */
  gate(tab) {
    const state = this.tabs.controlOf(tab);
    if (!canDispatch(state)) {
      const holder = {
        operator: 'operator-held',
        pending: 'pending (agent request awaiting grant)',
        agent: 'agent-held',
        claimed: 'claimed by the operator',
      }[state] || state + '-held';
      const e = new Error('tab ' + tab + ' is ' + holder);
      e.refused = true;
      throw e;
    }
  }

  close() {
    try { this.server.close(); } catch {}
    try { fs.unlinkSync(this.socketPath); } catch {}
  }
}

module.exports = { Bridge, encodeFrame, createFrameSplitter, FACT_WHITELIST };
