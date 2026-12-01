// webNavigation-shape visit enrichment: the pure folding statics on Tabs —
// plain node, no electron (the wc.on wiring itself is covered by the smoke
// run + live scratch checks, same split as click.test.mjs).
import { test } from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const { Tabs } = require('../src/tabs.cjs');

// ---- isRealFailure: ERR_ABORTED is browsing, not failure

test('isRealFailure: ERR_ABORTED (-3) and 0 filtered, real errors pass', () => {
  assert.equal(Tabs.isRealFailure(-3), false); // ERR_ABORTED — stop/supersede
  assert.equal(Tabs.isRealFailure(0), false);
  assert.equal(Tabs.isRealFailure(-102), true); // ERR_CONNECTION_REFUSED
  assert.equal(Tabs.isRealFailure(-105), true); // ERR_NAME_NOT_RESOLVED
  assert.equal(Tabs.isRealFailure(-118), true); // ERR_CONNECTION_TIMED_OUT
});

// ---- recordFrame: cross-origin hosts only, same-origin chrome skipped

test('recordFrame: cross-origin https frame lands in the accumulator', () => {
  const t = {};
  Tabs.recordFrame(t, 'https://cdn.example.com/frame', 'https://site.test/page');
  assert.ok(t.frames);
  assert.ok(t.frames.has('cdn.example.com'));
});

test('recordFrame: same-origin frame is app chrome — skipped', () => {
  const t = {};
  Tabs.recordFrame(t, 'https://site.test/app-frame', 'https://site.test/page');
  assert.ok(!t.frames);
});

test('recordFrame: same host, different port = cross-origin', () => {
  const t = {};
  Tabs.recordFrame(t, 'https://site.test:8443/frame', 'https://site.test/page');
  assert.ok(t.frames && t.frames.has('site.test:8443'));
});

test('recordFrame: non-http and opaque frames skipped', () => {
  const t = {};
  Tabs.recordFrame(t, 'about:blank', 'https://site.test/page');
  Tabs.recordFrame(t, 'chrome-extension://abc/panel', 'https://site.test/page');
  Tabs.recordFrame(t, 'file:///tmp/frame.html', 'https://site.test/page');
  Tabs.recordFrame(t, 'data:text/html,<b>x</b>', 'https://site.test/page');
  assert.ok(!t.frames);
});

test('recordFrame: file:// main + https frame = cross-origin, recorded', () => {
  const t = {};
  Tabs.recordFrame(t, 'https://example.com/frame', 'file:///tmp/host.html');
  assert.ok(t.frames && t.frames.has('example.com'));
});

test('recordFrame: garbage urls are silent no-ops', () => {
  const t = {};
  Tabs.recordFrame(t, null, 'https://site.test/page');
  Tabs.recordFrame(t, '::not a url::', 'https://site.test/page');
  Tabs.recordFrame(t, 'https://x.test/f', '::bad main::');
  assert.ok(!t.frames);
});

test('recordFrame: duplicate hosts dedup', () => {
  const t = {};
  Tabs.recordFrame(t, 'https://cdn.example.com/a', 'https://site.test/p');
  Tabs.recordFrame(t, 'https://cdn.example.com/b', 'https://site.test/p');
  assert.equal(t.frames.size, 1);
});

// ---- foldVisit: minimal facts — fields only when observed

test('foldVisit: empty window folds to {} (facts stay minimal)', () => {
  assert.deepEqual(Tabs.foldVisit({ inPage: false, domReadyTs: null }, null), {});
  assert.deepEqual(Tabs.foldVisit(null, null), {});
});

test('foldVisit: in_page only for SPA transitions', () => {
  assert.deepEqual(Tabs.foldVisit({ inPage: true, domReadyTs: null }, null), { in_page: true });
});

test('foldVisit: dom_ready_ms is the ms delta from nav commit, clamped ≥ 0', () => {
  assert.equal(Tabs.foldVisit({ navTs: 10.0, domReadyTs: 10.5 }, null).dom_ready_ms, 500);
  assert.equal(Tabs.foldVisit({ navTs: 5.0, domReadyTs: 4.99 }, null).dom_ready_ms, 0);
});

test('foldVisit: frame hosts capped, total stays truthful', () => {
  const frames = new Map();
  for (let i = 0; i < 30; i++) frames.set('h' + i + '.test', true);
  const out = Tabs.foldVisit({ inPage: false, domReadyTs: null }, frames);
  assert.equal(out.frame_hosts.length, 24);
  assert.equal(out.frame_hosts_total, 30);
});

test('foldVisit: full visit shape composes', () => {
  const frames = new Map([['cdn.example.com', true]]);
  const out = Tabs.foldVisit({ inPage: false, domReadyTs: 10.5, navTs: 10.0 }, frames);
  assert.deepEqual(out, { dom_ready_ms: 500, frame_hosts: ['cdn.example.com'], frame_hosts_total: 1 });
});

// ---- onFail: single load_failed source, actor stash survives failed commits

function fakeTabs() {
  const tabs = Object.create(Tabs.prototype);
  tabs.log = { events: [], emit(ev, fields) { this.events.push([ev, fields]); } };
  return tabs;
}

test('onFail: real failure emits once with error_code + stashed actor', () => {
  const tabs = fakeTabs();
  const t = { nextNavActor: 'agent' };
  tabs.onFail(t, -105, 'ERR_NAME_NOT_RESOLVED', 'https://down.test/x');
  assert.equal(tabs.log.events.length, 1);
  const [ev, fields] = tabs.log.events[0];
  assert.equal(ev, 'load_failed');
  assert.equal(fields.url, 'https://down.test/x');
  assert.equal(fields.error_code, -105);
  assert.equal(fields.error, 'ERR_NAME_NOT_RESOLVED');
  assert.equal(fields.actor, 'agent');
  assert.equal(t.nextNavActor, null); // stash consumed
});

test('onFail: no stash → actor operator; ERR_ABORTED silent; empty url silent', () => {
  const tabs = fakeTabs();
  const t = { nextNavActor: null };
  tabs.onFail(t, -102, 'ERR_CONNECTION_REFUSED', 'https://down.test/y');
  assert.equal(tabs.log.events[0][1].actor, 'operator');
  tabs.onFail(t, -3, 'ERR_ABORTED', 'https://down.test/y');
  tabs.onFail(t, 0, '', 'https://down.test/y');
  tabs.onFail(t, -105, 'ERR_NAME_NOT_RESOLVED', '');
  assert.equal(tabs.log.events.length, 1); // only the real failure landed
});
