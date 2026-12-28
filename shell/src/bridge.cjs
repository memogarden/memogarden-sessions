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
const { applyVerb, canDispatch, holderName, initialMeta } = require('./control.cjs');
const { toURL } = require('./urlnorm.cjs');
const custody = require('./custody.cjs'); // annotate_next_download queue

// Timeouts are per-verb and page-bound verbs race the clock (a hung
// renderer must never wedge the bridge; a late result is discarded —
// timeout is NOT cancellation, the action may still land in the page).
const VERB_TIMEOUT_MS = {
  snapshot: 10000, content: 10000, query: 10000, fill: 10000, click: 10000, scroll: 10000,
  navigate: 30000, // loadURL resolves on did-finish-load — slow pages eat budget
  press_key: 5000, set_files: 20000, screenshot: 20000, // CDP round-trips per file
  fetch: 30000, // page-context fetch — navigate's class (slow origin servers)
  new_tab: 10000, // create() is sync; loadURL inside it is fire-and-forget
  save_page: 60000, // page serialization + resource enumeration — navigate's class and then some
};
// wait_for's budget IS the caller's --timeout (≤60s) — the bridge pads it
// so the in-page deadline fires first and the structured {ok:false,
// timedOut} result wins the race (a bridge timeout would discard it).
const WAIT_FOR_MAX_S = 60;
const waitForBudgetMs = (timeoutS) =>
  (Number.isFinite(timeoutS) && timeoutS > 0 ? Math.min(timeoutS, WAIT_FOR_MAX_S) : 20) * 1000 + 5000;
function withTimeout(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => { const e = new Error(label + ' timed out after ' + ms + 'ms'); e.timedOut = true; rej(e); }, ms)),
  ]);
}

const FACT_WHITELIST = new Set([
  'tab_used', 'tab_released', 'use_note',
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
        // Agent-created tabs are BORN AGENT-HELD (a `use` at birth — the
        // composition-era design rule carried into the shell era). The
        // daemon mirrors its arbiter from the returned id; the operator
        // sees the held banner + reason and can take over as always.
        const url = params.url ? toURL(params.url) : null;
        if (params.url && !url) {
          throw new Error('cannot parse URL: ' + String(params.url).slice(0, 120));
        }
        const id = this.tabs.create(url, null, 'agent');
        this.tabs.setControl(id, { control: 'agent', useQueued: false, handback: false, reason: params.reason || null });
        this.log.emit('tab_opened', {
          tab: id, actor: 'agent', born: 'agent',
          url: url || undefined, reason: params.reason || undefined,
          session: this.sessionName, machine: this.machine,
        });
        return { tab: id, control: 'agent' };
      }
      case 'close_tab': {
        // Agent close of its OWN held tab (issue #1 — the tidy-up half of
        // new_tab). Refused on open AND operator-held tabs: closing is not
        // "light" input, it destroys the tab — agent-held only. The daemon
        // gates the same way (defense in depth); the shell's tab_closed
        // event drops the daemon's arbiter entry + resolves waiters.
        this.gateClose(params.tab);
        this.tabs.close(params.tab);
        return { ok: true };
      }
      case 'snapshot': return withTimeout(this.tabs.snapshot(params.tab), VERB_TIMEOUT_MS.snapshot, 'snapshot');
      case 'content': return { text: await withTimeout(this.tabs.content(params.tab), VERB_TIMEOUT_MS.content, 'content') };
      case 'query': {
        // Ungated (introspection): a selector read sees what content sees,
        // structured — no input reaches the page (issue #2).
        return withTimeout(this.tabs.query(params.tab, params.selector, {
          limit: params.limit, attrs: params.attrs, html: params.html,
        }), VERB_TIMEOUT_MS.query, 'query');
      }
      case 'wait_for': {
        // Ungated (introspection): reads state until a condition holds
        // (issue #4) — composes with snapshot: click → wait_for → snapshot.
        return withTimeout(this.tabs.waitFor(params.tab, params.kind,
          params.value, params.timeout), waitForBudgetMs(params.timeout), 'wait_for');
      }
      case 'screenshot': {
        // Ungated (introspection): pixels are a LOOK (issue #18) — lands in
        // the session's screenshots/ custody stream (drains like downloads).
        return withTimeout(this.tabs.screenshot(params.tab, params.out, params.clip),
          VERB_TIMEOUT_MS.screenshot, 'screenshot');
      }
      case 'fill': {
        this.gate(params.tab);
        return withTimeout(this.tabs.fill(params.tab, params.target, params.value), VERB_TIMEOUT_MS.fill, 'fill');
      }
      case 'click': {
        this.gate(params.tab);
        // real_click (issue #28): explicit override of the real-input
        // dispatch path — undefined lets the shell decide (refs default
        // real, CSS selectors synthetic). The daemon forwards params
        // generically, so this rides the wire unchanged.
        return withTimeout(this.tabs.click(params.tab, params.target, { real: params.real_click }),
          VERB_TIMEOUT_MS.click, 'click');
      }
      case 'scroll': {
        this.gate(params.tab);
        return withTimeout(
          this.tabs.scroll(params.tab, params.selector || null, {
            top: params.top,
            by: params.by,
          }),
          VERB_TIMEOUT_MS.scroll,
          'scroll',
        );
      }
      case 'fetch': {
        // DISPATCH-gated (agent-surface slice #4): in-page JS can mutate
        // page state (service workers, caches, preflight side effects).
        // Page-context fetch — the session's cookies ride along exactly
        // as the page's own fetch would; CORS applies (cross-origin
        // reads need the server's allow, honestly documented).
        this.gate(params.tab);
        return withTimeout(this.tabs.fetchPage(params.tab, params.url, params.max_bytes),
          VERB_TIMEOUT_MS.fetch, 'fetch');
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
        // The daemon arbiter's decision: mirror the verb + emit the §12.1
        // fact (single custody writer)
        const { tab, verb: cv, actor, reason } = params;
        return this.applyControl(tab, cv, actor, reason, { broadcast: false });
      }
      case 'note': {
        // The operator's late grab note (typed AFTER a one-click take-over):
        // attach to the operator-held tab + emit the use_note fact
        const { tab, actor, reason } = params;
        const meta = this.tabs.controlMeta(tab) || initialMeta();
        if (meta.control !== 'operator') {
          throw new Error('note needs an operator-held tab');
        }
        this.tabs.setNote(tab, reason);
        this.log.emit('use_note', {
          tab, actor, reason,
          session: this.sessionName, machine: this.machine,
        });
        return { ok: true };
      }
      case 'annotate_next_download': {
        // Pre-arm download context (whatsapp-attachment slice): the agent
        // arms wa_chat_jid/wa_message_id BEFORE clicking a message's
        // download button; custody QUEUES the entry on the tab (per-tab
        // FIFO, cap 16 — batch-aware slice 5, so "Download all" fan-outs
        // arm N entries before one click) and the tab's next downloads
        // consume entries in arm order, stamped into
        // download_captured.annotations (drain forwards into
        // File.metadata). The arm result carries queued (depth after the
        // push) + expires_at (epoch ms) so the agent can see its own
        // arming state; a queue-full arm throws the structured
        // `annotation queue full (16)` — surfaced by the handleReq catch
        // as the plain error line. Dispatch-gated like input verbs:
        // refused on operator-held tabs.
        this.gate(params.tab);
        const armed = custody.setPendingAnnotation(params.tab, params.annotations);
        if (!armed) {
          throw new Error('annotate_next_download needs an integer tab and a JSON-object annotations payload');
        }
        return { ok: true, tab: params.tab, queued: armed.queued, expires_at: armed.expires_at };
      }
      case 'save_page': {
        // Save-page custody capture as an agent verb (R5): the same
        // three-mode orchestration the operator modal drives, gated like
        // input verbs (defense in depth — the daemon arbiter already
        // refused operator-held tabs). Mode validation is the planner's
        // modeFor throw inside tabs.savePage, surfaced as the verb error
        // by the handleReq catch (the non-refused error shape). Annotations
        // ride the verb arg directly — annotate_next_download's slot is
        // consumed on will-download, which savePage never fires. Actor is
        // NEVER a verb param: tabs.savePage resolves it from tab control
        // state at capture time (R4, issue #31 — one resolver, no
        // hardcoded second path).
        this.gate(params.tab);
        return withTimeout(this.tabs.savePage({
          tab: params.tab,
          name: params.name || undefined,
          mode: params.mode || 'mhtml',
          annotations: params.annotation,
        }), VERB_TIMEOUT_MS.save_page, 'save_page');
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
   * Apply a §12.1 verb shell-side (use/release). Daemon-initiated control
   * requests come through route('control') with broadcast:false (the
   * daemon already mirrored its own arbiter). OPERATOR-INITIATED verbs
   * (tab UI buttons) call operatorControl(): the shell is the state
   * authority + single custody writer, and the daemon's arbiter mirror
   * syncs from the control_changed broadcast.
   */
  applyControl(tab, verb, actor, reason, { broadcast }) {
    const cur = this.tabs.controlMeta(tab) || initialMeta();
    const r = applyVerb(cur, verb, actor, reason);
    if (!r.ok) {
      this.log.emit('transition_refused', {
        tab, actor, verb, reason: r.reason,
        session: this.sessionName, machine: this.machine,
      });
      const e = new Error(r.reason); e.refused = true; throw e;
    }
    this.log.emit(r.event, {
      tab, ...r.fields,
      session: this.sessionName, machine: this.machine,
    });
    this.tabs.setControl(tab, r.meta);
    if (broadcast) {
      this.broadcast({ type: 'event', event: 'control_changed', tab, verb, actor, meta: r.meta });
    }
    if (actor === 'agent' && this.notify) this.notifyAgentMove(tab, r.event, r.fields || {});
    return { control: r.meta.control, outcome: r.outcome };
  }

  /** Agent-actor control moves ping the operator's desktop (a queued ask
   *  is critical: the agent is waiting on their release). Operator-actor
   *  moves never notify — the operator just did them. */
  notifyAgentMove(tab, event, fields) {
    const summary =
      event === 'tab_used' && fields.outcome === 'queued' ? 'Terrarium: agent wants a tab'
        : event === 'tab_used' ? 'Terrarium: agent took a tab'
        : event === 'tab_released' && fields.to === 'withdrawn' ? 'Terrarium: agent withdrew its ask'
        : event === 'tab_released' ? 'Terrarium: agent released a tab'
        : null;
    if (!summary) return;
    let title = null;
    try { title = (this.tabs.list().tabs.find((t) => t.id === tab) || {}).title || null; } catch {}
    const what = this.sessionName + ' · tab ' + tab + (title ? ' — ' + title : '');
    const body = fields.reason ? what + '\n' + fields.reason : what;
    const urgency = fields.outcome === 'queued' ? 'critical' : 'normal';
    try { this.notify(summary, body, { urgency }); } catch {}
  }

  operatorControl(tab, verb, reason) {
    return this.applyControl(tab, verb, 'operator', reason, { broadcast: true });
  }

  /** The UI's late grab note (reason typed after a one-click take-over). */
  noteReason(tab, reason) {
    return this.route('note', { tab, actor: 'operator', reason });
  }

  /** Shell-side gating (defense in depth — the arbiter already decided).
   *  Agent input is refused ONLY on operator-held tabs. */
  gate(tab) {
    const meta = this.tabs.controlMeta(tab) || initialMeta();
    if (!canDispatch(meta.control)) {
      const e = new Error('tab ' + tab + ' is ' + holderName(meta));
      e.refused = true;
      throw e;
    }
  }

  /** close_tab gate (issue #1): agents may close only tabs they HOLD —
   *  open tabs are the operator's browsing, closing is destructive, not
   *  "light" input. Refusal is a fact (dispatch_refused) via the refused
   *  path in handleReq. */
  gateClose(tab) {
    const meta = this.tabs.controlMeta(tab) || initialMeta();
    if (meta.control !== 'agent') {
      const e = new Error('tab ' + tab + ' is ' + holderName(meta)
        + ' — agents close only agent-held tabs');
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
