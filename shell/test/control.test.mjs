import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { applyVerb, canDispatch, holderName, initialMeta, USE_TABLE, RELEASE_TABLE, OPEN, OPERATOR, AGENT } = require('../src/control.cjs');
const { Bridge, encodeFrame, createFrameSplitter, FACT_WHITELIST } = require('../src/bridge.cjs');
const { EventLog } = require('../src/events.cjs');
const planner = require('../src/save-planner.cjs');

// ---- the two-verb machine (use/release, operator-over-agent) ----

test('use: open → held by either actor; reasons ride agent acquires', () => {
  const a = applyVerb(initialMeta(), 'use', 'agent', 'fill the form');
  assert.equal(a.ok, true);
  assert.equal(a.outcome, 'acquire');
  assert.equal(a.meta.control, AGENT);
  assert.equal(a.meta.reason, 'fill the form');
  assert.equal(a.event, 'tab_used');
  assert.equal(a.fields.outcome, 'acquired');
  const b = applyVerb(initialMeta(), 'use', 'operator', 'holding for the phone call');
  assert.equal(b.ok, true);
  assert.equal(b.meta.control, OPERATOR);
  assert.equal(b.meta.reason, 'holding for the phone call'); // pin notes ride the meta too
  const b2 = applyVerb(initialMeta(), 'use', 'operator');
  assert.equal(b2.meta.reason, null); // bare pin carries no reason
});

test('use: noop on own tab (no event); agent queue on operator-held; operator preempt', () => {
  // noop
  const mine = { control: AGENT, useQueued: false, handback: false, reason: null };
  const n = applyVerb(mine, 'use', 'agent');
  assert.equal(n.ok, true);
  assert.equal(n.outcome, 'noop');
  assert.equal(n.event, undefined);
  // queue: nothing taken, ask recorded
  const held = { control: OPERATOR, useQueued: false, handback: false, reason: null };
  const q = applyVerb(held, 'use', 'agent', 'need it after you');
  assert.equal(q.ok, true);
  assert.equal(q.outcome, 'queue');
  assert.equal(q.meta.control, OPERATOR);
  assert.equal(q.meta.useQueued, true);
  assert.equal(q.meta.reason, 'need it after you');
  // preempt: operator takes over instantly, agent remembered for hand-back
  const p = applyVerb({ control: AGENT, useQueued: false, handback: false, reason: 'their ask' }, 'use', 'operator');
  assert.equal(p.ok, true);
  assert.equal(p.outcome, 'preempt');
  assert.equal(p.meta.control, OPERATOR);
  assert.equal(p.meta.handback, true);
  assert.equal(p.meta.useQueued, false);
  assert.equal(p.meta.reason, null);
});

test('release: letgo opens; hands to queued agent (reason kept); hands back preempted agent', () => {
  // plain release → open
  const r1 = applyVerb({ control: OPERATOR, useQueued: false, handback: false, reason: null }, 'release', 'operator');
  assert.equal(r1.ok, true);
  assert.equal(r1.meta.control, OPEN);
  assert.equal(r1.fields.to, OPEN);
  // queued ask → handover, ask reason rides onto the held banner
  const r2 = applyVerb({ control: OPERATOR, useQueued: true, handback: false, reason: 'need it after you' }, 'release', 'operator');
  assert.equal(r2.meta.control, AGENT);
  assert.equal(r2.meta.reason, 'need it after you');
  assert.equal(r2.fields.to, AGENT);
  // preempted agent (no queue) → hand-back, no stale reason
  const r3 = applyVerb({ control: OPERATOR, useQueued: false, handback: true, reason: null }, 'release', 'operator');
  assert.equal(r3.meta.control, AGENT);
  assert.equal(r3.meta.reason, null);
  assert.equal(r3.fields.to, AGENT);
  // agent releases own tab → open
  const r4 = applyVerb({ control: AGENT, useQueued: false, handback: false, reason: null }, 'release', 'agent');
  assert.equal(r4.meta.control, OPEN);
  assert.equal(r4.fields.to, OPEN);
});

test('release: withdraw cancels a queued ask; refusals elsewhere', () => {
  const w = applyVerb({ control: OPERATOR, useQueued: true, handback: false, reason: 'x' }, 'release', 'agent');
  assert.equal(w.ok, true);
  assert.equal(w.outcome, 'withdraw');
  assert.equal(w.meta.control, OPERATOR);
  assert.equal(w.meta.useQueued, false);
  assert.equal(w.fields.to, 'withdrawn');
  // operator-held, nothing queued → agent release refuses
  assert.equal(applyVerb({ control: OPERATOR, useQueued: false, handback: false, reason: null }, 'release', 'agent').ok, false);
  // operator releasing an agent-held tab refuses (use is the grab)
  assert.equal(applyVerb({ control: AGENT, useQueued: false, handback: false, reason: null }, 'release', 'operator').ok, false);
  // releasing an open tab refuses
  assert.equal(applyVerb(initialMeta(), 'release', 'operator').ok, false);
});

test('dispatch gate: refused ONLY on operator-held', () => {
  assert.equal(canDispatch(OPEN), true);
  assert.equal(canDispatch(AGENT), true);
  assert.equal(canDispatch(OPERATOR), false);
  assert.match(holderName({ control: OPERATOR, useQueued: true }), /queued/);
  assert.equal(holderName({ control: OPEN }), 'open');
});

// ---- bridge over a real unix socket ----

function fakeTabs(controls) {
  const calls = [];
  return {
    calls,
    controlOf: (id) => (controls.get(id) || {}).control || 'open',
    controlMeta: (id) => controls.get(id) || null,
    setControl: (id, meta) => controls.set(id, { ...meta }),
    setNote: (id, reason) => { const m = controls.get(id); if (m) m.reason = reason; },
    create: (url) => { calls.push(['create', url]); return 9; },
    list: () => ({ tabs: [{ id: 1, title: 'T', control: (controls.get(1) || {}).control || 'open', useQueued: !!(controls.get(1) || {}).useQueued, handback: !!(controls.get(1) || {}).handback }], activeId: 1, session: 's' }),
    resetControls: () => controls.clear(),
    snapshot: async (tab) => ({ title: 'T', entries: [{ ref: 'e1', tag: 'a', name: 'link' }] }),
    content: async () => 'hello',
    fill: async (tab, target, value) => { calls.push(['fill', tab, target, value]); return { ok: true, len: value.length }; },
    click: async (tab, target) => { calls.push(['click', tab, target]); return { ok: true }; },
    // save_page's delegatee: the REAL planner validation throw (the
    // orchestration's first line is modeFor), then record + canned result
    // shaped like tabs.savePage's resolution.
    savePage: async (opts) => {
      planner.modeFor(opts.mode);
      calls.push(['savePage', opts]);
      return { ok: true, mode: opts.mode, filename: 'Doc.html', filenames: ['Doc.html'], resources: 0 };
    },
  };
}

function startBridge(tmp, controls, log) {
  const { Bridge } = require('../src/bridge.cjs');
  const b = new Bridge({
    socketPath: path.join(tmp, 'shell.sock'),
    tabs: fakeTabs(controls),
    log,
    sessionName: 's',
    machine: 'm',
  });
  b.start();
  return b;
}

function client(sock) {
  const waiters = [];
  sock.on('data', createFrameSplitter((f) => {
    if (f.type === 'res' && waiters.length) waiters.shift()(f);
  }));
  return {
    req(verb, params = {}) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout ' + verb)), 4000);
        waiters.push((res) => { clearTimeout(timer); resolve(res); });
        sock.write(encodeFrame({ type: 'req', id: Math.floor(Math.random() * 1e9), verb, params }));
      });
    },
  };
}
const req = (sock, verb, params) => client(sock).req(verb, params);

test('bridge over the socket: agent dispatch on OPEN tabs, operator hold refuses, queue → handover', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terr-use-'));
  const controls = new Map();
  const log = new EventLog(tmp, 0, 's', 'm');
  const b = startBridge(tmp, controls, log);
  await new Promise((r) => setTimeout(r, 120));

  const sock = net.connect(path.join(tmp, 'shell.sock'));
  await new Promise((r) => setTimeout(r, 120));

  // agent dispatch on an OPEN tab is allowed (light, non-exclusive input)
  const f1 = await req(sock, 'fill', { tab: 1, target: '#x', value: 'hi', actor: 'agent' });
  assert.equal(f1.ok, true);

  // operator takes the tab: agent dispatch refuses (holder-shaped)
  const u1 = await req(sock, 'control', { tab: 1, verb: 'use', actor: 'operator' });
  assert.equal(u1.ok, true);
  const f2 = await req(sock, 'fill', { tab: 1, target: '#x', value: 'hi', actor: 'agent' });
  assert.equal(f2.ok, false);
  assert.match(f2.error, /held by the operator/);

  // agent queues; operator release hands over (reason rides)
  const u2 = await req(sock, 'control', { tab: 1, verb: 'use', actor: 'agent', reason: 'for the export' });
  assert.equal(u2.ok, true);
  const rel = await req(sock, 'control', { tab: 1, verb: 'release', actor: 'operator' });
  assert.equal(rel.ok, true);
  const f3 = await req(sock, 'fill', { tab: 1, target: '#x', value: 'hi', actor: 'agent' });
  assert.equal(f3.ok, true);

  // grab-note route: only on operator-held tabs
  const nt = await req(sock, 'note', { tab: 1, actor: 'operator', reason: 'checking your work' });
  assert.equal(nt.ok, false); // agent-held now → refuse

  // §12.1 facts landed in the custody log (shell = single writer)
  const lines = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const names = lines.map((r) => r.event);
  for (const ev of ['tab_used', 'tab_released', 'dispatch_refused']) {
    assert.ok(names.includes(ev), ev + ' fact emitted');
  }
  const queued = lines.find((r) => r.event === 'tab_used' && r.outcome === 'queued');
  assert.equal(queued.reason, 'for the export');
  const hand = lines.find((r) => r.event === 'tab_released');
  assert.equal(hand.to, 'agent');
  for (const r of lines) { assert.equal(r.session, 's'); assert.equal(r.machine, 'm'); }

  // emit-fact whitelist: new vocabulary ok, arbitrary rejected
  const w1 = await req(sock, 'emit-fact', { event: 'use_note', fields: { tab: 1, actor: 'operator', reason: 'x' } });
  assert.equal(w1.ok, true);
  const w2 = await req(sock, 'emit-fact', { event: 'arbitrary_fact', fields: {} });
  assert.equal(w2.ok, false);

  sock.destroy();
  b.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('operatorControl: UI use takes over instantly; late note attaches; broadcast syncs daemon mirror', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terr-opctl-'));
  const controls = new Map();
  const log = new EventLog(tmp, 0, 's', 'm');
  const b = startBridge(tmp, controls, log);
  await new Promise((r) => setTimeout(r, 120));
  const sock = net.connect(path.join(tmp, 'shell.sock'));
  const frames = [];
  sock.on('data', createFrameSplitter((f) => frames.push(f)));
  await new Promise((r) => setTimeout(r, 120));

  // agent holds (via daemon path), operator clicks ⬅: instant take-over
  await req(sock, 'control', { tab: 1, verb: 'use', actor: 'agent', reason: 'working here' });
  const g = b.operatorControl(1, 'use');
  assert.equal(g.control, 'operator');
  assert.equal(controls.get(1).handback, true);
  await new Promise((r) => setTimeout(r, 150));
  const lines = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const used = lines.find((r) => r.event === 'tab_used' && r.outcome === 'preempted');
  assert.ok(used, 'preempt fact emitted');
  assert.equal(used.actor, 'operator');
  assert.ok(frames.some((f) => f.type === 'event' && f.event === 'control_changed' && f.meta && f.meta.control === 'operator'),
    'control_changed broadcast carries the meta for the daemon mirror');

  // late note: fact + attached to the tab meta (agent reads it via tabs)
  b.noteReason(1, 'checking your work');
  await new Promise((r) => setTimeout(r, 120));
  const lines2 = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const note = lines2.find((r) => r.event === 'use_note');
  assert.ok(note, 'use_note fact emitted');
  assert.equal(note.reason, 'checking your work');
  assert.equal(controls.get(1).reason, 'checking your work');

  // release hands back to the remembered agent
  const rel = b.operatorControl(1, 'release');
  assert.equal(rel.control, 'agent');

  // refusal: agent-held release by operator refuses with a fact
  try { b.operatorControl(1, 'release'); throw new Error('should refuse'); }
  catch (e) { assert.match(e.message, /nothing to release/); }
  const lines3 = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines3.some((r) => r.event === 'transition_refused'));

  sock.destroy();
  b.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('bridge: new_tab — tab born agent-held + tab_opened fact; bad URL fails loudly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terr-newtab-'));
  const controls = new Map();
  const log = new EventLog(tmp, 0, 's', 'm');
  const b = startBridge(tmp, controls, log);
  await new Promise((r) => setTimeout(r, 120));
  const sock = net.connect(path.join(tmp, 'shell.sock'));
  await new Promise((r) => setTimeout(r, 120));

  // bare host gets a scheme (omnibox semantics); the tab is born
  // agent-held with the reason carried for the held banner
  const r = await req(sock, 'new_tab', { url: 'example.com/pricing', actor: 'agent', reason: 'compare plans' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.result, { tab: 9, control: 'agent' });
  assert.deepEqual(b.tabs.calls.find((c) => c[0] === 'create'), ['create', 'https://example.com/pricing']);
  assert.equal(controls.get(9).control, 'agent');
  assert.equal(controls.get(9).reason, 'compare plans');
  let lines = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const opened = lines.find((x) => x.event === 'tab_opened');
  assert.ok(opened, 'tab_opened fact emitted');
  assert.equal(opened.tab, 9);
  assert.equal(opened.actor, 'agent');
  assert.equal(opened.born, 'agent');
  assert.equal(opened.reason, 'compare plans');
  assert.equal(opened.session, 's');
  assert.equal(opened.machine, 'm');

  // unparseable URL → honest error, no tab created
  const bad = await req(sock, 'new_tab', { url: '   ', actor: 'agent' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /cannot parse URL/);
  assert.equal(b.tabs.calls.filter((c) => c[0] === 'create').length, 1);

  // bare new_tab (no url) → blank tab, still born agent-held
  const bare = await req(sock, 'new_tab', { actor: 'agent' });
  assert.equal(bare.ok, true);
  assert.deepEqual(bare.result, { tab: 9, control: 'agent' });
  assert.deepEqual(b.tabs.calls[1], ['create', null]);
  assert.equal(controls.get(9).control, 'agent');

  sock.destroy();
  b.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('bridge: save_page — gated like input verbs, delegates {tab,name,mode,annotations}, bad mode errors plainly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terr-savepg-'));
  const controls = new Map();
  const log = new EventLog(tmp, 0, 's', 'm');
  const b = startBridge(tmp, controls, log);
  await new Promise((r) => setTimeout(r, 120));
  const sock = net.connect(path.join(tmp, 'shell.sock'));
  await new Promise((r) => setTimeout(r, 120));
  const saves = () => b.tabs.calls.filter((c) => c[0] === 'savePage');

  // OPEN tab: allowed (dispatch parity) — the delegation carries the verb
  // opts (annotation rides `annotation` → `annotations`) and the result
  // passes through with the captured filenames + mode
  const r1 = await req(sock, 'save_page', { tab: 1, mode: 'html', name: 'Doc', annotation: { k: 'v' }, actor: 'agent' });
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.result, { ok: true, mode: 'html', filename: 'Doc.html', filenames: ['Doc.html'], resources: 0 });
  assert.deepEqual(saves()[0][1], { tab: 1, name: 'Doc', mode: 'html', annotations: { k: 'v' } });

  // defaults: mode → mhtml; absent name/annotation stay undefined (the
  // orchestration plans the name itself)
  const r2 = await req(sock, 'save_page', { tab: 1, actor: 'agent' });
  assert.equal(r2.ok, true);
  assert.deepEqual(saves()[1][1], { tab: 1, name: undefined, mode: 'mhtml', annotations: undefined });

  // bad mode: the planner's modeFor throw surfaces as the PLAIN verb
  // error (not a refusal — no dispatch_refused fact for it)
  const r3 = await req(sock, 'save_page', { tab: 1, mode: 'pdf', actor: 'agent' });
  assert.equal(r3.ok, false);
  assert.match(r3.error, /unknown save mode/);

  // operator holds the tab → refused (holder-shaped dispatch_refused);
  // the refused attempt never reached tabs.savePage
  await req(sock, 'control', { tab: 1, verb: 'use', actor: 'operator' });
  const r4 = await req(sock, 'save_page', { tab: 1, actor: 'agent' });
  assert.equal(r4.ok, false);
  assert.match(r4.error, /dispatch_refused: tab 1 is held by the operator/);
  assert.equal(saves().length, 2, 'refusal precedes delegation');

  // agent holds again (queue + release handover) → allowed
  await req(sock, 'control', { tab: 1, verb: 'use', actor: 'agent', reason: 'export' });
  await req(sock, 'control', { tab: 1, verb: 'release', actor: 'operator' });
  const r5 = await req(sock, 'save_page', { tab: 1, mode: 'html+assets', actor: 'agent' });
  assert.equal(r5.ok, true);
  assert.equal(saves()[2][1].mode, 'html+assets');

  // exactly one dispatch_refused fact for save_page landed in the custody log
  const lines = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const refused = lines.filter((r) => r.event === 'dispatch_refused' && r.verb === 'save_page');
  assert.equal(refused.length, 1, 'the operator-held refusal emitted the fact');
  assert.equal(refused[0].actor, 'agent');
  assert.equal(refused[0].session, 's');
  assert.equal(refused[0].machine, 'm');

  sock.destroy();
  b.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('bridge: annotate_next_download — queue-aware arm result {ok,tab,queued,expires_at}, structured queue-full at cap', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terr-annot-'));
  const controls = new Map();
  const log = new EventLog(tmp, 0, 's', 'm');
  const b = startBridge(tmp, controls, log);
  await new Promise((r) => setTimeout(r, 120));
  const sock = net.connect(path.join(tmp, 'shell.sock'));
  await new Promise((r) => setTimeout(r, 120));

  // arm result carries the queue depth after the push + the newest entry's
  // expiry (epoch ms) — the agent sees its own arming state (slice 5)
  const a1 = await req(sock, 'annotate_next_download', { tab: 1, annotations: { wa_message_id: 'm1' }, actor: 'agent' });
  assert.equal(a1.ok, true);
  assert.equal(a1.result.tab, 1);
  assert.equal(a1.result.queued, 1);
  assert.equal(typeof a1.result.expires_at, 'number');
  const a2 = await req(sock, 'annotate_next_download', { tab: 1, annotations: { wa_message_id: 'm2' }, actor: 'agent' });
  assert.equal(a2.ok, true);
  assert.equal(a2.result.queued, 2, 'depth grows across arms on one tab');

  // bad payload keeps the plain payload error (not a queue-full)
  const bad = await req(sock, 'annotate_next_download', { tab: 1, annotations: 'not-an-object', actor: 'agent' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /needs an integer tab and a JSON-object annotations payload/);

  // cap: fill a fresh tab's queue to 16, the 17th arm fails with the
  // structured error line (the bridge agent sees it verbatim)
  for (let i = 0; i < 16; i++) {
    const r = await req(sock, 'annotate_next_download', { tab: 7, annotations: { n: i }, actor: 'agent' });
    assert.equal(r.ok, true, 'arms 1..16 succeed');
    assert.equal(r.result.queued, i + 1);
  }
  const full = await req(sock, 'annotate_next_download', { tab: 7, annotations: { n: 16 }, actor: 'agent' });
  assert.equal(full.ok, false);
  assert.equal(full.error, 'annotation queue full (16)');

  sock.destroy();
  b.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('annotate_next_download arm result shape (source pin): {ok, tab, queued, expires_at}', () => {
  const bridgeSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'bridge.cjs'), 'utf8');
  assert.match(bridgeSrc,
    /return \{ ok: true, tab: params\.tab, queued: armed\.queued, expires_at: armed\.expires_at \}/,
    'the annotate_next_download arm result literal must carry queued + expires_at',
  );
});

test('agent-actor moves fire the notify hook; operator moves do not', () => {
  const controls = new Map();
  const notes = [];
  const b = new Bridge({
    socketPath: path.join(os.tmpdir(), 'terr-notify-' + process.pid + '.sock'),
    tabs: fakeTabs(controls),
    log: { emit: () => {} },
    sessionName: 's',
    machine: 'm',
    notify: (summary, body, opts) => notes.push({ summary, body, opts }),
  });
  b.applyControl(1, 'use', 'agent', 'fill the form after your login', { broadcast: false });
  b.applyControl(1, 'release', 'agent', undefined, { broadcast: false });
  b.applyControl(1, 'use', 'operator', undefined, { broadcast: false });       // pin — silent
  b.applyControl(1, 'use', 'agent', 'need it after you', { broadcast: false }); // queued — critical
  b.applyControl(1, 'release', 'operator', undefined, { broadcast: false });    // handover — silent
  b.applyControl(1, 'use', 'operator', undefined, { broadcast: false });        // preempt — silent
  assert.deepEqual(notes.map((n) => n.summary), [
    'Terrarium: agent took a tab',
    'Terrarium: agent released a tab',
    'Terrarium: agent wants a tab',
  ]);
  assert.match(notes[0].body, /fill the form after your login/);
  assert.equal(notes[0].opts.urgency, 'normal');
  assert.equal(notes[2].opts.urgency, 'critical'); // the agent is waiting on the release
  assert.match(notes[2].body, /need it after you/);
});

test('FACT_WHITELIST is exactly the §12.1 set', () => {
  assert.deepEqual([...FACT_WHITELIST].sort(), [
    'dispatch_refused', 'tab_released', 'tab_used', 'transition_refused', 'use_note',
  ]);
});

test('USE_TABLE/RELEASE_TABLE cover every state×actor cell', () => {
  for (const st of [OPEN, OPERATOR, AGENT]) {
    for (const actor of ['agent', 'operator']) {
      assert.ok(USE_TABLE[st][actor], 'use ' + st + '/' + actor);
      assert.ok(RELEASE_TABLE[st][actor], 'release ' + st + '/' + actor);
    }
  }
});
