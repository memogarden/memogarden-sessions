// Lifecycle verbs (session-per-task): begin --task/--scope, scope setter,
// dehydrate/rehydrate aliases, and the items.cjs scope/task parity fields.
// Spawn-based like cli-close.test.mjs (the CLI is a run-on-require script);
// begin uses --no-open so no electron is involved anywhere here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const shellDir = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const { renderItems } = require('../src/items.cjs');
const { pidReallyAlive } = require('../src/persist.cjs');

function spawnCli(args, root) {
  const { spawnSync } = require('node:child_process');
  return spawnSync(process.execPath, ['bin/terrarium.js', ...args, '--root', root], {
    cwd: shellDir, encoding: 'utf8',
  });
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-lifecycle-'));
  return root;
}

function readManifest(root, name) {
  return JSON.parse(fs.readFileSync(path.join(root, name, 'session.json'), 'utf8'));
}

const TADA = 'https://tada.ngjunsiang.me/i/01a2277a-beb7-71ba-8579-ea770f601e10';

test('begin --no-open stamps task + scope and prints the linkage summary', () => {
  const root = fixture();
  try {
    const r = spawnCli(['begin', '--name', 'scooter', '--task', TADA, '--scope', 'Household', '--no-open'], root);
    assert.equal(r.status, 0, r.stderr);
    const m = readManifest(root, 'scooter');
    assert.equal(m.state, 'dehydrated', 'no-open never spawns the shell');
    assert.deepEqual(m.task, { source: 'tada', source_id: '01a2277a-beb7-71ba-8579-ea770f601e10', url: TADA });
    assert.equal(m.scope, 'Household');
    const summary = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.deepEqual(summary.natural_key, {
      source: 'memogarden-sessions', session: 'scooter', machine: os.hostname(),
    });
    assert.equal(summary.task.source_id, '01a2277a-beb7-71ba-8579-ea770f601e10');
    assert.equal(summary.scope, 'Household');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('begin auto-names s-<UTC YYYYMMDDHHMMSS> and parses bare task uuids', () => {
  const root = fixture();
  try {
    const r = spawnCli(['begin', '--task', '01A2277A-BEB7-71BA-8579-EA770F601E10', '--no-open'], root);
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.match(summary.name, /^s-\d{14}$/);
    assert.equal(summary.task.source_id, '01a2277a-beb7-71ba-8579-ea770f601e10', 'uid lowercased');
    assert.ok(fs.existsSync(path.join(root, summary.name)), 'session dir created');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('begin refuses unparsable task refs and existing names', () => {
  const root = fixture();
  try {
    let r = spawnCli(['begin', '--name', 'x1', '--task', 'not-a-task', '--no-open'], root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /task uid/);
    // the failed begin must not leave a half-made session
    assert.ok(!fs.existsSync(path.join(root, 'x1')), 'no session dir on task parse failure');

    r = spawnCli(['begin', '--name', 'x2', '--no-open'], root);
    assert.equal(r.status, 0, r.stderr);
    r = spawnCli(['begin', '--name', 'x2', '--no-open'], root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /session exists/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('scope setter: set, show, clear — and refuses while open', () => {
  const root = fixture();
  try {
    spawnCli(['create', 'w1'], root);
    let r = spawnCli(['scope', 'w1', 'Personal'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readManifest(root, 'w1').scope, 'Personal');

    r = spawnCli(['scope', 'w1'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Personal/);

    r = spawnCli(['scope', 'w1', '--clear'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal('scope' in readManifest(root, 'w1'), false, 'cleared field removed');

    // open session (live pid) → the shell owns the manifest
    const m = readManifest(root, 'w1');
    m.state = 'open'; m.pid = process.pid; // provably alive
    fs.writeFileSync(path.join(root, 'w1', 'session.json'), JSON.stringify(m));
    r = spawnCli(['scope', 'w1', 'Nope'], root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /dehydrate first/);
    assert.equal(readManifest(root, 'w1').scope, undefined, 'refusal wrote nothing');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('dehydrate aliases close (same refusal/output class on a parked session)', () => {
  const root = fixture();
  try {
    spawnCli(['create', 'w2'], root);
    const r = spawnCli(['dehydrate', 'w2'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /not open/, 'dehydrate on a parked session mirrors close');
    const m = readManifest(root, 'w2');
    assert.equal(m.state, 'dehydrated');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('items.cjs entity proposal carries scope + task (drain parity)', () => {
  const root = fixture();
  try {
    spawnCli(['begin', '--name', 'par', '--task', TADA, '--scope', 'Household', '--no-open'], root);
    const d = path.join(root, 'par');
    const items = renderItems(d, 'par', os.hostname());
    const entity = items.find((x) => x.proposal === 'entity');
    assert.equal(entity.type, 'Session');
    assert.equal(entity.data.scope, 'Household');
    assert.equal(entity.data.task.source_id, '01a2277a-beb7-71ba-8579-ea770f601e10');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- cull ----

function parkWithTabs(root, name, tabs, extra = {}) {
  spawnCli(['create', name], root);
  const m = readManifest(root, name);
  m.tabs = tabs;
  Object.assign(m, extra);
  fs.writeFileSync(path.join(root, name, 'session.json'), JSON.stringify(m, null, 2));
  return m;
}

test('cull flattens tabs to the open-tab URL list and destroys profile/custody', () => {
  const root = fixture();
  try {
    parkWithTabs(root, 'done', [
      { entries: [
        { url: 'https://a.example/1', title: 'first' },
        { url: 'https://a.example/2', title: 'active' },
      ], index: 1 },
      { entries: [], index: 0 },
      { entries: [{ url: 'https://b.example/', title: 'only' }], index: 0 },
    ], { scope: 'Household', task: { source: 'tada', source_id: 'u1', url: TADA } });
    const d = path.join(root, 'done');
    fs.mkdirSync(path.join(d, 'profile', 'Cache'), { recursive: true });
    fs.writeFileSync(path.join(d, 'profile', 'Cache', 'c'), 'x');
    fs.writeFileSync(path.join(d, 'events.jsonl'), '{"seq":1}\n');
    // events aged past the drain window (as after a real dehydrate →
    // ingest-timer cycle); the events-grace guard must not fire here
    const aged = new Date(Date.now() - 3 * 60 * 60 * 1000);
    fs.utimesSync(path.join(d, 'events.jsonl'), aged, aged);

    // guard: refuses without --yes
    let r = spawnCli(['cull', 'done'], root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--yes/);

    r = spawnCli(['cull', 'done', '--yes'], root);
    assert.equal(r.status, 0, r.stderr);
    const m = readManifest(root, 'done');
    assert.equal(m.state, 'culled');
    assert.ok(m.culled_at);
    // active entry per tab; empty tabs survive as null rows
    assert.deepEqual(m.tabs, [
      { url: 'https://a.example/2', title: 'active' },
      { url: null, title: null },
      { url: 'https://b.example/', title: 'only' },
    ]);
    assert.equal(m.scope, 'Household', 'scope/task survive the cull');
    assert.equal(m.task.source_id, 'u1');
    for (const p of ['profile', 'downloads', 'screenshots', 'events.jsonl']) {
      assert.equal(fs.existsSync(path.join(d, p)), false, p + ' destroyed');
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cull guards undrained downloads (--force overrides)', () => {
  const root = fixture();
  try {
    parkWithTabs(root, 'hold', [], {});
    fs.writeFileSync(path.join(root, 'hold', 'downloads', 'statement.pdf'), 'PDF');
    let r = spawnCli(['cull', 'hold', '--yes'], root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /undrained artifact/);
    assert.equal(readManifest(root, 'hold').state, 'dehydrated', 'guarded cull wrote nothing');

    r = spawnCli(['cull', 'hold', '--yes', '--force'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readManifest(root, 'hold').state, 'culled');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cull refuses an open session', () => {
  const root = fixture();
  try {
    parkWithTabs(root, 'live', [], { state: 'open', pid: process.pid });
    const r = spawnCli(['cull', 'live', '--yes'], root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /dehydrate first/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cull --expired sweeps only stale dehydrated sessions', () => {
  const root = fixture();
  try {
    const old = '2026-01-01T00:00:00+00:00';
    parkWithTabs(root, 'stale', [], { last_closed_at: old });
    parkWithTabs(root, 'fresh', [], { last_closed_at: new Date().toISOString() });
    parkWithTabs(root, 'gone', [], { state: 'culled', culled_at: old });
    parkWithTabs(root, 'nodate', []); // never closed — not dateable, never swept

    const r = spawnCli(['cull', '--expired', '30', '--yes'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /culled 1 session\(s\)/);
    assert.equal(readManifest(root, 'stale').state, 'culled');
    assert.equal(readManifest(root, 'fresh').state, 'dehydrated');
    assert.equal(readManifest(root, 'gone').state, 'culled');
    assert.equal(readManifest(root, 'nodate').state, 'dehydrated');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cull --expired skips undrained sessions with a note, keeps sweeping', () => {
  const root = fixture();
  try {
    parkWithTabs(root, 'oldu', [], { last_closed_at: '2026-01-01T00:00:00+00:00' });
    parkWithTabs(root, 'oldc', [], { last_closed_at: '2026-01-02T00:00:00+00:00' });
    fs.writeFileSync(path.join(root, 'oldu', 'downloads', 'x.pdf'), 'PDF');

    const r = spawnCli(['cull', '--expired', '30', '--yes'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /skipped oldu/);
    assert.match(r.stdout, /culled 1 session\(s\)/);
    assert.equal(readManifest(root, 'oldu').state, 'dehydrated');
    assert.equal(readManifest(root, 'oldc').state, 'culled');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- review hardening: flag parsing, events grace, field preservation ----

test('begin dies on unknown flags and value flags without a value', () => {
  const root = fixture();
  try {
    let r = spawnCli(['begin', '--nme', 'typo', '--no-open'], root); // typo'd --name
    assert.equal(r.status, 1);
    assert.match(r.stderr, /unknown flag: --nme/);

    r = spawnCli(['begin', '--task'], root); // value flag starved
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--task needs a value/);

    r = spawnCli(['begin', '--scope', '--no-open'], root); // --leading "value"
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--scope needs a value/);
    assert.equal(fs.readdirSync(root).length, 0, 'no session dirs created');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('begin stdout is pure JSON; auto-name retries a same-second collision', () => {
  const root = fixture();
  try {
    const r1 = spawnCli(['begin', '--no-open'], root);
    const r2 = spawnCli(['begin', '--no-open'], root);
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(r2.status, 0, r2.stderr);
    // pure JSON stdout — whole-buffer parse must succeed
    const s1 = JSON.parse(r1.stdout);
    const s2 = JSON.parse(r2.stdout);
    assert.notEqual(s1.name, s2.name);
    assert.match(s2.name, /^s-\d{14}-2$/, 'collision retried with -2 suffix');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cull guards recent events.jsonl (drain window) and preserves last_opened_at', () => {
  const root = fixture();
  try {
    parkWithTabs(root, 'hot', [], {
      last_opened_at: '2026-11-29T09:00:00+00:00',
      last_closed_at: '2026-11-29T09:05:00+00:00',
    });
    fs.writeFileSync(path.join(root, 'hot', 'events.jsonl'), '{"seq":1,"ts":1,"event":"session_opened"}\n');

    // events touched NOW → within the drain window → refuse
    let r = spawnCli(['cull', 'hot', '--yes'], root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /drain window/);
    assert.equal(readManifest(root, 'hot').state, 'dehydrated');

    // aged events (drained long ago) → cull proceeds, timestamps preserved
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    fs.utimesSync(path.join(root, 'hot', 'events.jsonl'), old, old);
    r = spawnCli(['cull', 'hot', '--yes'], root);
    assert.equal(r.status, 0, r.stderr);
    const m = readManifest(root, 'hot');
    assert.equal(m.state, 'culled');
    assert.equal(m.last_opened_at, '2026-11-29T09:00:00+00:00');
    assert.equal(m.last_closed_at, '2026-11-29T09:05:00+00:00');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cull --expired rejects non-positive day counts', () => {
  const root = fixture();
  try {
    for (const bad of ['0', '-3', 'oops']) {
      const r = spawnCli(['cull', '--expired', bad, '--yes'], root);
      assert.equal(r.status, 1, 'expired=' + bad);
      assert.match(r.stderr, /positive day count/);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cull of a stale-open session (dead pid) proceeds', () => {
  const root = fixture();
  try {
    parkWithTabs(root, 'zomb', [], { state: 'open', pid: 2147483000 }); // nobody lives here
    const r = spawnCli(['cull', 'zomb', '--yes'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readManifest(root, 'zomb').state, 'culled');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- begin --pick-scope (the GUI chooser, stubbed headlessly) ----

// The stub plays src/picker.cjs's contract (see test/picker-stub.cjs);
// spawnCli doesn't pass env, so these tests wrap it.
function spawnPicked(args, root, env) {
  const { spawnSync } = require('node:child_process');
  return spawnSync(process.execPath, ['bin/terrarium.js', ...args, '--root', root], {
    cwd: shellDir, encoding: 'utf8',
    env: { ...process.env, TERRARIUM_PICKER_BIN: path.join(shellDir, 'test', 'picker-stub.cjs'), ...env },
  });
}

test('begin --pick-scope: stubbed picker choice lands in manifest + summary', () => {
  const root = fixture();
  try {
    const r = spawnPicked(['begin', '--pick-scope', '--no-open'], root, { STUB_PICK_SCOPE: 'Finances' });
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout); // stdout stays pure JSON
    assert.equal(summary.scope, 'Finances');
    assert.equal(readManifest(root, summary.name).scope, 'Finances');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('begin --pick-scope: picked triage (null) stays null — plain-begin parity', () => {
  const root = fixture();
  try {
    const r = spawnPicked(['begin', '--pick-scope', '--no-open'], root, { STUB_PICK_SCOPE: 'null' });
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.scope, null);
    assert.equal(readManifest(root, summary.name).scope, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('begin --pick-scope: cancel → exit 1, no session directory', () => {
  const root = fixture();
  try {
    const before = fs.readdirSync(root);
    const r = spawnPicked(['begin', '--pick-scope', '--no-open'], root, {}); // stub: no scope = cancel
    assert.equal(r.status, 1);
    assert.match(r.stderr, /cancelled|no session created/);
    assert.deepEqual(fs.readdirSync(root), before, 'cancel must leave no half-made session');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('begin --pick-scope: picker crash surfaces the picker stderr, no session', () => {
  const root = fixture();
  try {
    const before = fs.readdirSync(root);
    const r = spawnPicked(['begin', '--pick-scope', '--no-open'], root, { STUB_PICK_EXIT: '3' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /stub picker: scripted failure/);
    assert.deepEqual(fs.readdirSync(root), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('begin --pick-scope: unlaunchable picker dies with --scope guidance, no session', () => {
  const root = fixture();
  try {
    const before = fs.readdirSync(root);
    const r = spawnPicked(['begin', '--pick-scope', '--no-open'], root,
      { TERRARIUM_PICKER_BIN: '/nonexistent/terrarium-picker' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /pass --scope SCOPE/);
    assert.deepEqual(fs.readdirSync(root), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('begin --pick-scope: passes --class=terrarium-picker and carries optional picked label', () => {
  const root = fixture();
  const argsDump = path.join(root, 'picker-args.json');
  try {
    const r = spawnPicked(['begin', '--pick-scope', '--no-open'], root, {
      STUB_PICK_SCOPE: 'Finances',
      STUB_PICK_LABEL: 'Monthly statements',
      STUB_PICK_DUMP_ARGS: argsDump,
    });
    assert.equal(r.status, 0, r.stderr);
    const spawnedArgs = JSON.parse(fs.readFileSync(argsDump, 'utf8'));
    assert.ok(spawnedArgs.includes('--class=terrarium-picker'),
      'picker uses dedicated WM_CLASS, not terrarium: ' + JSON.stringify(spawnedArgs));
    assert.ok(!spawnedArgs.includes('--class=terrarium'));
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.scope, 'Finances');
    assert.equal(summary.label, 'Monthly statements');
    assert.equal(readManifest(root, summary.name).label, 'Monthly statements');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('begin --label + label verb: set, show, clear, refuse while open, items.cjs parity', () => {
  const root = fixture();
  try {
    let r = spawnCli(['begin', '--name', 'fin1', '--scope', 'Finances', '--label', 'Investments', '--no-open'], root);
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.label, 'Investments');
    assert.equal(readManifest(root, 'fin1').label, 'Investments');

    // items.cjs entity uses manifest.label for label/title while keeping immutable session key
    const items = renderItems(path.join(root, 'fin1'), 'fin1', os.hostname());
    const entity = items.find((x) => x.proposal === 'entity');
    assert.equal(entity.key.session, 'fin1');
    assert.equal(entity.data.session, 'fin1');
    assert.equal(entity.data.label, 'Investments');
    assert.equal(entity.data.title, 'Investments');

    // list displays scope and label
    r = spawnCli(['list'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /scope=Finances/);
    assert.match(r.stdout, /label="Investments"/);

    // label verb: show, update (multi-word), clear
    r = spawnCli(['label', 'fin1'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Investments/);

    r = spawnCli(['label', 'fin1', 'Q4', 'tax', 'prep'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readManifest(root, 'fin1').label, 'Q4 tax prep');

    r = spawnCli(['label', 'fin1', '--clear'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readManifest(root, 'fin1').label, null);

    // open session refuses CLI label mutation (shell owns manifest)
    const m = readManifest(root, 'fin1');
    m.state = 'open'; m.pid = process.pid;
    fs.writeFileSync(path.join(root, 'fin1', 'session.json'), JSON.stringify(m));
    r = spawnCli(['label', 'fin1', 'Blocked'], root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Session Pill|dehydrate first/);
    // read-only show still works while open
    r = spawnCli(['label', 'fin1'], root);
    assert.equal(r.status, 0, r.stderr);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('begin --pick-scope + explicit --scope: explicit wins, picker never runs', () => {
  const root = fixture();
  try {
    // A nonexistent picker binary would die loudly if the picker ran —
    // the pass proves the guard short-circuits on explicit --scope.
    const r = spawnPicked(['begin', '--pick-scope', '--scope', 'Work', '--no-open'], root,
      { TERRARIUM_PICKER_BIN: '/nonexistent/terrarium-picker' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).scope, 'Work');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
