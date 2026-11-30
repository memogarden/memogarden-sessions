import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { transition, canDispatch, TRANSITIONS } = require('../src/control.cjs');
const { Bridge, encodeFrame, createFrameSplitter, FACT_WHITELIST } = require('../src/bridge.cjs');
const { EventLog } = require('../src/events.cjs');

// ---- control-state machine ----

test('request: operator → pending (agent move)', () => {
  const t = transition('operator', 'request', 'agent');
  assert.equal(t.ok, true);
  assert.equal(t.state, 'pending');
  assert.equal(t.event, 'agent_request');
});

test('grant requires pending; commandeer works from pending+agent; release from agent', () => {
  assert.equal(transition('operator', 'grant', 'operator').ok, false);
  assert.equal(transition('pending', 'grant', 'operator').state, 'agent');
  assert.equal(transition('agent', 'commandeer', 'operator').state, 'operator');
  assert.equal(transition('pending', 'commandeer', 'operator').state, 'operator');
  assert.equal(transition('agent', 'release', 'agent').state, 'operator');
});

test('actor rules: agent cannot grant/commandeer; operator cannot request/release', () => {
  assert.equal(transition('operator', 'request', 'operator').ok, false);
  assert.equal(transition('pending', 'grant', 'agent').ok, false);
  assert.equal(transition('agent', 'commandeer', 'agent').ok, false);
  assert.equal(transition('agent', 'release', 'operator').ok, false);
});

test('canDispatch only when agent-held', () => {
  assert.equal(canDispatch('agent'), true);
  assert.equal(canDispatch('operator'), false);
  assert.equal(canDispatch('pending'), false);
});

// ---- bridge over a real unix socket ----

function fakeTabs(controls) {
  const calls = [];
  return {
    calls,
    controlOf: (id) => controls.get(id) || 'operator',
    setControl: (id, st) => controls.set(id, st),
    gate: () => {},
    create: (url) => { calls.push(['create', url]); return 9; },
    list: () => ({ tabs: [{ id: 1, title: 'T', control: controls.get(1) || 'operator' }], activeId: 1, session: 's' }),
    resetControls: () => controls.clear(),
    snapshot: async (tab) => ({ title: 'T', entries: [{ ref: 'e1', tag: 'a', name: 'link' }] }),
    content: async () => 'hello',
    fill: async (tab, target, value) => { calls.push(['fill', tab, target, value]); return { ok: true, len: value.length }; },
    click: async (tab, target) => { calls.push(['click', tab, target]); return { ok: true }; },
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

test('bridge: tabs/snapshot/content/fill gating + emit-fact whitelist, over the socket', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terr-bridge-'));
  const controls = new Map([[1, 'operator']]);
  const log = new EventLog(tmp, 0, 's', 'm');
  const b = startBridge(tmp, controls, log);
  await new Promise((r) => setTimeout(r, 120));

  const sock = net.connect(path.join(tmp, 'shell.sock'));
  await new Promise((r) => setTimeout(r, 120));

  // tabs
  const t1 = await req(sock, 'tabs');
  assert.equal(t1.ok, true);
  assert.equal(t1.result.tabs[0].control, 'operator');

  // snapshot: UNGATED (introspection, §12.4)
  const snap = await req(sock, 'snapshot', { tab: 1 });
  assert.equal(snap.ok, true);
  assert.equal(snap.result.entries[0].ref, 'e1');

  // fill while operator-held: REFUSED + dispatch_refused fact
  const f1 = await req(sock, 'fill', { tab: 1, target: '#x', value: 'hi', actor: 'agent' });
  assert.equal(f1.ok, false);
  assert.match(f1.error, /dispatch_refused/);
  let lines = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.filter((r) => r.event === 'dispatch_refused').length, 1);

  // daemon transitions to agent-held → fill/click allowed
  const c1 = await req(sock, 'control', { tab: 1, action: 'request', actor: 'agent' });
  assert.equal(c1.ok, true);
  const c2 = await req(sock, 'control', { tab: 1, action: 'grant', actor: 'operator' });
  assert.equal(c2.ok, true);
  const f2 = await req(sock, 'fill', { tab: 1, target: '#x', value: 'hi', actor: 'agent' });
  assert.equal(f2.ok, true);
  assert.deepEqual(f2.result, { ok: true, len: 2 });
  const ck = await req(sock, 'click', { tab: 1, target: 'e1', actor: 'agent' });
  assert.equal(ck.ok, true);

  // §12.1 facts landed in the custody log (shell = single writer)
  lines = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const names = lines.map((r) => r.event);
  assert.ok(names.includes('agent_request'));
  assert.ok(names.includes('operator_grant'));
  assert.ok(names.includes('dispatch_refused'));
  for (const r of lines) { assert.equal(r.session, 's'); assert.equal(r.machine, 'm'); }

  // emit-fact whitelist: §12.1 ok, arbitrary rejected
  const w1 = await req(sock, 'emit-fact', { event: 'agent_release', fields: { tab: 1, actor: 'agent' } });
  assert.equal(w1.ok, true);
  const w2 = await req(sock, 'emit-fact', { event: 'arbitrary_fact', fields: {} });
  assert.equal(w2.ok, false);

  sock.destroy();
  b.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('operatorControl: UI-initiated grant/commandeer — local transition, fact, control_changed broadcast', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terr-opctl-'));
  const controls = new Map([[1, 'operator']]);
  const log = new EventLog(tmp, 0, 's', 'm');
  const b = startBridge(tmp, controls, log);
  await new Promise((r) => setTimeout(r, 120));
  const sock = net.connect(path.join(tmp, 'shell.sock'));
  const frames = [];
  sock.on('data', createFrameSplitter((f) => frames.push(f)));
  await new Promise((r) => setTimeout(r, 120));

  // operator grants from the tab UI while pending: ok, fact emitted, broadcast sent
  await req(sock, 'control', { tab: 1, action: 'request', actor: 'agent', reason: 'fill the form' });
  const g = b.operatorControl(1, 'grant');
  assert.equal(g.state, 'agent');
  await new Promise((r) => setTimeout(r, 150)); // broadcast lands async on the socket
  const lines = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const grant = lines.find((r) => r.event === 'operator_grant');
  assert.ok(grant, 'operator_grant fact emitted');
  assert.equal(grant.actor, 'operator');
  assert.ok(frames.some((f) => f.type === 'event' && f.event === 'control_changed' && f.state === 'agent'),
    'control_changed broadcast for the daemon mirror sync');

  // UI commandeer with reason: fact carries it, tab returns to operator
  const c = b.operatorControl(1, 'commandeer', 'I need the tab');
  assert.equal(c.state, 'operator');
  await new Promise((r) => setTimeout(r, 150));
  const lines2 = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const cmd = lines2.find((r) => r.event === 'operator_commandeer');
  assert.equal(cmd.reason, 'I need the tab');

  // invalid UI action (grant while operator) refuses with a fact
  try { b.operatorControl(1, 'grant'); throw new Error('should refuse'); }
  catch (e) { assert.match(e.message, /requires pending/); }
  const lines3 = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines3.some((r) => r.event === 'transition_refused'));

  sock.destroy();
  b.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('bridge: new_tab — tab born agent-held + tab_opened fact; bad URL fails loudly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terr-newtab-'));
  const controls = new Map([[1, 'operator']]);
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
  assert.equal(controls.get(9), 'agent');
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
  assert.equal(controls.get(9), 'agent');

  sock.destroy();
  b.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('FACT_WHITELIST is exactly the §12.1 set', () => {
  assert.deepEqual([...FACT_WHITELIST].sort(), [
    'agent_claim', 'agent_release', 'agent_request', 'dispatch_refused',
    'operator_claim', 'operator_commandeer', 'operator_grant',
    'operator_unclaim', 'transition_refused',
  ]);
});

// ---- claims (2026-11-30 slice): direct agent claim + operator pin ----

test('claim: direct agent acquisition, operator side only in operator state', () => {
  const t = transition('operator', 'claim', 'agent');
  assert.equal(t.ok, true);
  assert.equal(t.state, 'agent');
  assert.equal(t.event, 'agent_claim');
  // no self-grant over a pending request — that decision is the operator's
  assert.equal(transition('pending', 'claim', 'agent').ok, false);
  // the operator pin holds
  assert.equal(transition('claimed', 'claim', 'agent').ok, false);
  assert.equal(transition('agent', 'claim', 'agent').ok, false);
});

test('operator_claim pins (from pending it denies the request); unclaim frees', () => {
  const pin = transition('operator', 'operator_claim', 'operator');
  assert.equal(pin.ok, true);
  assert.equal(pin.state, 'claimed');
  assert.equal(pin.event, 'operator_claim');
  const deny = transition('pending', 'operator_claim', 'operator');
  assert.equal(deny.ok, true);
  assert.equal(deny.state, 'claimed');
  const free = transition('claimed', 'operator_unclaim', 'operator');
  assert.equal(free.ok, true);
  assert.equal(free.state, 'operator');
  assert.equal(free.event, 'operator_unclaim');
});

test('claim/pin actor rules; claimed is not dispatchable or grantable', () => {
  assert.equal(transition('operator', 'claim', 'operator').ok, false);
  assert.equal(transition('operator', 'operator_claim', 'agent').ok, false);
  assert.equal(transition('claimed', 'operator_unclaim', 'agent').ok, false);
  assert.equal(canDispatch('claimed'), false);
  assert.equal(transition('claimed', 'grant', 'operator').ok, false);
});

test('agent-actor control moves fire the notify hook; operator moves do not', () => {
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
  b.applyControl(1, 'request', 'agent', 'fill the form after your login', { broadcast: false });
  b.applyControl(1, 'grant', 'operator', undefined, { broadcast: false });
  b.applyControl(1, 'release', 'agent', undefined, { broadcast: false });
  b.applyControl(1, 'operator_claim', 'operator', undefined, { broadcast: false });
  b.applyControl(1, 'operator_unclaim', 'operator', undefined, { broadcast: false });
  b.applyControl(1, 'claim', 'agent', 're-running the export', { broadcast: false });
  assert.deepEqual(notes.map((n) => n.summary), [
    'Terrarium: agent requests a tab',
    'Terrarium: agent released a tab',
    'Terrarium: agent claimed a tab',
  ]);
  assert.match(notes[0].body, /fill the form after your login/);
  assert.equal(notes[0].opts.urgency, 'critical'); // the agent is blocked on the grant
  assert.equal(notes[2].opts.urgency, 'normal');
  assert.match(notes[2].body, /re-running the export/);
});

test('bridge over the socket: claim → dispatch opens; operator_claim pins it shut; unclaim reopens', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terr-claim-'));
  const controls = new Map([[1, 'operator']]);
  const log = new EventLog(tmp, 0, 's', 'm');
  const b = startBridge(tmp, controls, log);
  await new Promise((r) => setTimeout(r, 120));
  const sock = net.connect(path.join(tmp, 'shell.sock'));
  await new Promise((r) => setTimeout(r, 120));

  // direct claim: no request step, dispatch gate opens
  const c = await req(sock, 'control', { tab: 1, action: 'claim', actor: 'agent', reason: 'fill it now' });
  assert.equal(c.ok, true);
  const f = await req(sock, 'fill', { tab: 1, target: '#x', value: 'hi', actor: 'agent' });
  assert.equal(f.ok, true);

  // release, operator pins: dispatch + any agent acquisition refuse
  await req(sock, 'control', { tab: 1, action: 'release', actor: 'agent' });
  const pin = await req(sock, 'control', { tab: 1, action: 'operator_claim', actor: 'operator' });
  assert.equal(pin.ok, true);
  const f2 = await req(sock, 'fill', { tab: 1, target: '#x', value: 'hi', actor: 'agent' });
  assert.equal(f2.ok, false);
  assert.match(f2.error, /claimed by the operator/);
  const rq = await req(sock, 'control', { tab: 1, action: 'request', actor: 'agent' });
  assert.equal(rq.ok, false);

  // unclaim: the pin is gone, claim works again
  const un = await req(sock, 'control', { tab: 1, action: 'operator_unclaim', actor: 'operator' });
  assert.equal(un.ok, true);
  const c2 = await req(sock, 'control', { tab: 1, action: 'claim', actor: 'agent' });
  assert.equal(c2.ok, true);

  // §12.1 facts landed (shell = single writer)
  const lines = fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const names = lines.map((r) => r.event);
  for (const ev of ['agent_claim', 'agent_release', 'operator_claim', 'operator_unclaim']) {
    assert.ok(names.includes(ev), ev + ' fact emitted');
  }

  sock.destroy();
  b.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
