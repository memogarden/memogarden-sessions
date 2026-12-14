// Issue #34: ctrl/middle-click background tab opening. Chromium hands the
// deny+create window-open handler a `disposition` — ctrl/middle-click rides
// 'background-tab' and Chrome keeps the CURRENT tab active through it; every
// other disposition (plain window.open / target=_blank 'foreground-tab',
// shift+click 'new-window', 'new-popup') foregrounds. Plain-node pins over
// the fake harness (opener-facade.test.mjs style). The handler wiring is
// pinned by BEHAVIOR — the one registered handler is invoked with each
// payload and the active slot is the verdict — never by string-matching src.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Tabs } = require('../src/tabs.cjs');

// Fake WebContentsView webContents — remembers what loaded/sent/executed
// (same shape as opener-facade.test.mjs: both suites must ride one harness
// so a harness drift cannot split the two verdicts).
function makeWc(url) {
  const wc = {
    currentUrl: url,
    scripts: [],
    sends: [],
    openHandlers: [],
    loadURL: async (u) => { wc.currentUrl = u; },
    getURL: () => wc.currentUrl,
    executeJavaScript: async (js) => { wc.scripts.push(js); return { ok: true }; },
    send: (ch, s) => wc.sends.push([ch, s]),
    on() {},
    setWindowOpenHandler(fn) { wc.openHandlers.push(fn); },
    close() {},
    navigationHistory: {
      getAllEntries: () => [{ url: wc.currentUrl, title: '' }],
      getActiveIndex: () => 0,
      restore: async () => {},
    },
  };
  return wc;
}

// A Tabs instance over fakes, scroll.test.mjs style.
function makeTabs() {
  const wcs = [];
  const makeView = () => {
    const wc = makeWc('about:blank');
    wcs.push(wc);
    return { setBounds() {}, webContents: wc };
  };
  const win = {
    on() {},
    getContentSize: () => [1280, 860],
    getContentBounds: () => ({ width: 1280, height: 860 }),
    setTitle() {},
    focus() {},
    webContents: { send() {} },
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const tabs = new Tabs({
    win,
    surface: {
      view: { create: () => makeView() },
      app: { quit() {} },
    },
    log: { emit() {} },
    sessionName: 'bg-open-test',
    machine: 'test',
    downloadsDir: '/tmp/d',
  });
  return { tabs, wcs };
}

/** Opener tab + a window-open-born child invoked with an explicit handler
 *  payload — the payload's disposition IS the test variable. Legacy callers
 *  that pass no disposition use openWith(tabs, wcs, {}). */
function openWith(tabs, wcs, payload) {
  const openerId = tabs.create('https://opener.example/page');
  const handler = wcs[0].openHandlers[0];
  assert.ok(handler, 'window-open handler registered');
  handler({ url: 'https://child.example/target', ...payload });
  const ids = [...tabs.views.keys()];
  assert.equal(ids.length, 2, 'window.open born a second tab');
  const childId = ids.find((i) => i !== openerId);
  return { openerId, childId };
}

// loadURL on the fake is fire-and-forget inside create() — one macrotask
// turn lets the committed URL land before state reads.
const settle = () => new Promise((r) => setImmediate(r));

test('background-tab births the tab off-active: opener keeps the active slot', async () => {
  const { tabs, wcs } = makeTabs();
  const { openerId, childId } = openWith(tabs, wcs, { disposition: 'background-tab' });
  await settle();
  assert.equal(tabs.activeId, openerId, 'the OPENER stays active (Chrome parity for ctrl/middle-click)');
  // The born tab is a real strip citizen: full list entry, marked inactive.
  const list = tabs.list();
  assert.equal(list.activeId, openerId);
  assert.equal(list.tabs.length, 2);
  const childRow = list.tabs.find((t) => t.id === childId);
  assert.equal(childRow.active, false, 'born tab sits in the strip off-active');
  assert.equal(childRow.url, 'https://child.example/target', 'born tab carries its navigation');
  // #33/#34 compose: the facade wiring is disposition-agnostic — a
  // background birth is still opener-born (preload + openerId + count).
  assert.equal(tabs.views.get(childId).openerId, openerId);
  assert.equal(tabs._openerBornCount, 1);
});

test('foreground-tab births the tab active (window.open parity unchanged)', () => {
  const { tabs, wcs } = makeTabs();
  const { childId } = openWith(tabs, wcs, { disposition: 'foreground-tab' });
  assert.equal(tabs.activeId, childId, 'plain window.open still switches (pre-#34 behavior)');
});

test('legacy payload without disposition still activates (back-compat)', () => {
  // The existing opener-facade tests invoke handlers as handler({url}) —
  // exactly this shape — so they must stay green unchanged.
  const { tabs, wcs } = makeTabs();
  const { childId } = openWith(tabs, wcs, {});
  assert.equal(tabs.activeId, childId, 'no disposition = foreground birth');
});

test('shift+click new-window (and new-popup) foreground the born tab', () => {
  for (const disposition of ['new-window', 'new-popup']) {
    const { tabs, wcs } = makeTabs();
    const { childId } = openWith(tabs, wcs, { disposition });
    assert.equal(tabs.activeId, childId, disposition + ' births activate (only background-tab stays off-active)');
  }
});

test('background-born tab is a full tab: serialize, activate, close all work', async () => {
  const { tabs, wcs } = makeTabs();
  const { openerId, childId } = openWith(tabs, wcs, { disposition: 'background-tab' });
  await settle();
  // serialize() carries the background tab's navigation entries — a restart
  // would restore it like any other tab.
  const snaps = tabs.serialize();
  assert.equal(snaps.length, 2);
  assert.equal(snaps[1].entries[0].url, 'https://child.example/target',
    'born tab rides serialize() despite never being active');
  // Clicking it in the strip takes the active slot.
  tabs.activate(childId);
  assert.equal(tabs.activeId, childId);
  // And closing it works: reopen stack gets its history, opener re-activates.
  tabs.close(childId);
  assert.equal(tabs.views.has(childId), false);
  assert.equal(tabs.closedStack[0].entries[0].url, 'https://child.example/target',
    'close snapshots the background tab for Ctrl+Shift+T like any tab');
  assert.equal(tabs.activeId, openerId, 'active falls back to the surviving opener');
});

test('wiring: the registered handler backgrounds ONLY for disposition background-tab', () => {
  // Behavioral pin of `background = disposition === 'background-tab'`: the
  // ONE handler instance gets every disposition Chromium emits and the
  // active-slot sequence is the full truth table.
  const { tabs, wcs } = makeTabs();
  const openerId = tabs.create('https://opener.example/page');
  const handler = wcs[0].openHandlers[0];
  const truthTable = [
    ['background-tab', false], // [disposition, born tab activates?]
    ['foreground-tab', true],
    [undefined, true],
    ['new-window', true],
    ['new-popup', true],
  ];
  for (const [disposition, activates] of truthTable) {
    const before = tabs.views.size;
    handler({ url: 'https://child.example/' + String(disposition), disposition });
    assert.equal(tabs.views.size, before + 1, 'a tab was born for ' + String(disposition));
    const ids = [...tabs.views.keys()];
    const bornId = ids[ids.length - 1];
    if (activates) {
      assert.equal(tabs.activeId, bornId, String(disposition) + ' must activate the born tab');
    } else {
      assert.equal(tabs.activeId, openerId, String(disposition) + ' must keep the opener active');
    }
  }
  assert.equal(tabs.views.size, truthTable.length + 1, 'every disposition birthed exactly one tab');
});
