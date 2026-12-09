import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { FindController } = require('../src/find.cjs');

/** Stubbed Tabs + webContents harness: records every findInPage /
 *  stopFindInPage call per tab id, and every chrome:* send. Plain node —
 *  no electron (seam rule). */
function harness() {
  const sends = [];
  const findCalls = [];
  const stopCalls = [];
  const mkWc = (id) => ({
    findInPage: (text, opts) => findCalls.push({ tabId: id, text, opts }),
    stopFindInPage: (action) => stopCalls.push({ tabId: id, action }),
  });
  const tabs = {
    activeId: 1,
    views: new Map([
      [1, { id: 1, view: { webContents: mkWc(1) } }],
      [2, { id: 2, view: { webContents: mkWc(2) } }],
    ]),
    activeWc: () => tabs.views.get(tabs.activeId).view.webContents,
  };
  const f = new FindController({ tabs, send: (ch, p) => sends.push([ch, p]) });
  const sent = (ch) => sends.filter((s) => s[0] === ch);
  const last = (arr) => arr[arr.length - 1];
  return { f, tabs, sends, findCalls, stopCalls, sent, last };
}

test('query: restart-style findInPage; empty query stops and zeroes the counter', () => {
  const h = harness();
  h.f.open();
  h.f.handle('find_query', { text: 'needle' });
  assert.deepEqual(h.last(h.findCalls), { tabId: 1, text: 'needle', opts: { findNext: false } });
  h.f.handle('find_query', { text: '' });
  assert.deepEqual(h.last(h.stopCalls), { tabId: 1, action: 'clearSelection' });
  assert.deepEqual(h.last(h.sent('chrome:find-result'))[1],
    { matches: 0, active: 0, finalUpdate: true });
});

test('step: Enter continues forward, Shift+Enter backward; closed/empty bars ignore', () => {
  const h = harness();
  assert.deepEqual(h.f.handle('find_next', { forward: true }), { ok: false, ignored: true });
  h.f.open();
  assert.deepEqual(h.f.handle('find_next', { forward: true }), { ok: false, ignored: true }); // no query yet
  h.f.handle('find_query', { text: 'x' });
  h.f.handle('find_next', { forward: true });
  assert.deepEqual(h.last(h.findCalls), { tabId: 1, text: 'x', opts: { findNext: true, forward: true } });
  h.f.handle('find_next', { forward: false });
  assert.deepEqual(h.last(h.findCalls), { tabId: 1, text: 'x', opts: { findNext: true, forward: false } });
});

test('close (user): stops with keepSelection, hides the bar; double-close ignored', () => {
  const h = harness();
  h.f.open();
  h.f.handle('find_query', { text: 'needle' });
  assert.deepEqual(h.f.close('user'), { ok: true });
  assert.deepEqual(h.last(h.stopCalls), { tabId: 1, action: 'keepSelection' });
  assert.equal(h.sent('chrome:find-hide').length, 1);
  assert.equal(h.f.openState, false);
  assert.deepEqual(h.f.close('user'), { ok: false, ignored: true });
  assert.equal(h.sent('chrome:find-hide').length, 1); // no duplicate hide
});

test('tab switch while open: clears the old tab, re-runs the query on the new one', () => {
  const h = harness();
  h.f.open();
  h.f.handle('find_query', { text: 'needle' });
  h.tabs.activeId = 2;
  const before = h.stopCalls.length;
  h.f.onTabActivated(2);
  assert.deepEqual(h.last(h.stopCalls), { tabId: 1, action: 'clearSelection' });
  assert.equal(h.stopCalls.length, before + 1); // exactly one stop, on the old tab
  assert.deepEqual(h.last(h.findCalls), { tabId: 2, text: 'needle', opts: { findNext: false } });
});

test('found-in-page: only the target tab counts; the result reaches the chrome UI', () => {
  const h = harness();
  h.f.open();
  // Electron 45 shape: FLAT payload (docs' nested shape does not exist —
  // found live 2026-12-09); the nested form stays tolerated.
  h.f.onFound(1, { requestId: 1, matches: 3, activeMatchOrdinal: 2, finalUpdate: true });
  assert.deepEqual(h.last(h.sent('chrome:find-result'))[1],
    { matches: 3, active: 2, finalUpdate: true });
  h.f.onFound(1, { requestId: 1, result: { matches: 4, activeMatchOrdinal: 3, finalUpdate: false } });
  assert.deepEqual(h.last(h.sent('chrome:find-result'))[1],
    { matches: 4, active: 3, finalUpdate: false });
  const n = h.sent('chrome:find-result').length;
  h.f.onFound(2, { requestId: 2, matches: 99, activeMatchOrdinal: 9, finalUpdate: true });
  assert.equal(h.sent('chrome:find-result').length, n); // other tab ignored
  h.f.close('user');
  h.f.onFound(1, { requestId: 3, matches: 5, activeMatchOrdinal: 1, finalUpdate: true });
  assert.equal(h.sent('chrome:find-result').length, n); // closed bar ignores results
});

test('find tab closed: id forgotten (no stop on a dead wc); survivor activation retargets', () => {
  const h = harness();
  h.f.open();
  h.f.handle('find_query', { text: 'needle' });
  h.f.onTabClosed(1);
  h.tabs.views.delete(1); // tabs.close() removed it before re-activating
  h.tabs.activeId = 2;
  const stopsBefore = h.stopCalls.length;
  h.f.onTabActivated(2);
  assert.equal(h.stopCalls.length, stopsBefore); // no stop against the dead tab
  assert.deepEqual(h.last(h.findCalls), { tabId: 2, text: 'needle', opts: { findNext: false } });
  assert.equal(h.f.tabId, 2);
});

test('navigation on the target tab re-runs the query; other tabs do not', () => {
  const h = harness();
  h.f.open();
  h.f.handle('find_query', { text: 'needle' });
  const n = h.findCalls.length;
  h.f.onPageLoaded(2);
  assert.equal(h.findCalls.length, n);
  h.f.onPageLoaded(1);
  assert.equal(h.findCalls.length, n + 1);
  assert.deepEqual(h.last(h.findCalls), { tabId: 1, text: 'needle', opts: { findNext: false } });
});

test('reopen: the open signal re-fires (renderer refocuses + re-selects)', () => {
  const h = harness();
  h.f.open();
  h.f.close('user');
  h.f.open();
  assert.equal(h.f.openState, true);
  assert.equal(h.sent('chrome:find-open').length, 2);
});

test('action surface: unknown actions are false; find_close routes to close', () => {
  const h = harness();
  assert.equal(h.f.handle('nope', {}), false);
  h.f.open();
  assert.deepEqual(h.f.handle('find_close', {}), { ok: true });
  assert.equal(h.f.openState, false);
});
