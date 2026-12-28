// Screenshot capture-path pins (agent-surface slice, 2026-12-28): the P1
// bug was Page.captureScreenshot never returning on this Electron/Wayland
// stack (no compositor surface frame) — the agent got a generic "request
// failed" after ~20s on EVERY session, mapped or background. The fix reads
// wc.capturePage (backing store, no debugger) and bounds the capture so a
// DETACHED view (inactive tab of a shown window) fails fast with the
// honest reason instead of eating the bridge budget. These pins run
// debugger-free stubs — the "background-session screenshot must SUCCEED"
// shape is the repro contract; the live-scratch pixel truth ran through
// the e2e probe (background + mapped windows both captured real pages).
import { test, after } from 'node:test';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const { Tabs } = require('../src/tabs.cjs');

const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDirs = [];
function tmpDir(prefix = 'screenshot-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function newTabs(downloadsDir, screenshotsDir) {
  return new Tabs({
    win: { on() {} },
    surface: {},
    log: { emit() {} },
    sessionName: 'scratch',
    machine: 'testmach',
    downloadsDir,
    screenshotsDir,
  });
}

/** Stub NativeImage (the two members screenshot() touches). */
function fakeImage(png = Buffer.from('fake-png-bytes')) {
  return { isEmpty: () => false, toPNG: () => png };
}

/** Stub tab record shaped like tabs.cjs create() leaves it. debugger is
 *  ABSENT by default: if the implementation ever reaches for the CDP
 *  debugger path again, the TypeError is the loud failure — the verb must
 *  stay debugger-free (DevTools single-client conflict eliminated). */
function stubTab(tabs, { id = 1, url = 'https://example.com/', capturePage } = {}) {
  const wc = {
    id: 900 + id,
    getURL: () => url,
    ...(capturePage ? { capturePage } : {}),
  };
  tabs.views.set(id, { id, view: { webContents: wc }, title: 'Example', loading: false, pendingVisit: null });
  tabs.activeId = id;
  return tabs.views.get(id);
}

const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452000000640000006408060000', 'hex');


test('P1 repro shape: background-session screenshot must SUCCEED via capturePage, no debugger', async () => {
  const downloads = tmpDir();
  const shots = tmpDir();
  const tabs = newTabs(downloads, shots);
  const calls = [];
  stubTab(tabs, {
    id: 1,
    capturePage: async (rect) => {
      calls.push({ rect });
      return fakeImage(PNG_BYTES);
    },
  });
  const res = await tabs.screenshot(1);
  assert.equal(res.ok, true);
  assert.equal(res.bytes, PNG_BYTES.length);
  assert.ok(fs.existsSync(res.path), 'png written');
  assert.ok(fs.readFileSync(res.path).equals(PNG_BYTES), 'png bytes written verbatim');
  // default landing zone is the session's screenshots/ custody stream
  assert.ok(res.path.startsWith(shots + path.sep), 'lands in screenshotsDir: ' + res.path);
  assert.match(path.basename(res.path), /^shot-\d{8}T\d{6}\.png$/);
  assert.deepEqual(calls, [{ rect: undefined }], 'capturePage called once, full-window (no rect)');
});


test('clip rides through as a capturePage rect (viewport-relative CSS px, no scale key)', async () => {
  const tabs = newTabs(tmpDir(), tmpDir());
  const calls = [];
  stubTab(tabs, {
    id: 2,
    capturePage: async (rect) => { calls.push(rect); return fakeImage(PNG_BYTES); },
  });
  const res = await tabs.screenshot(2, null, [10, 20, 300, 200]);
  assert.equal(res.ok, true);
  assert.deepEqual(calls, [{ x: 10, y: 20, width: 300, height: 200 }]);
});


test('out override wins over the custody-stream default', async () => {
  const tabs = newTabs(tmpDir(), tmpDir());
  const out = path.join(tmpDir(), 'override.png');
  stubTab(tabs, { id: 3, capturePage: async () => fakeImage(PNG_BYTES) });
  const res = await tabs.screenshot(3, out);
  assert.equal(res.path, out);
  assert.ok(fs.existsSync(out));
});


test('DevTools holding the debugger no longer blocks capture (verb is debugger-free)', async () => {
  const tabs = newTabs(tmpDir(), tmpDir());
  stubTab(tabs, {
    id: 4,
    capturePage: async () => fakeImage(PNG_BYTES),
    // a DevTools-held debugger explodes on attach — the new path never touches it
  });
  const t = tabs.views.get(4);
  t.view.webContents.debugger = {
    isAttached: () => false,
    attach: () => { throw new Error('Another debugger is already attached'); },
    sendCommand: async () => { throw new Error('should not be reached'); },
  };
  const res = await tabs.screenshot(4);
  assert.equal(res.ok, true, 'capturePage path succeeds despite the held debugger');
});


test('unknown tab errors honestly (shape preserved)', async () => {
  const tabs = newTabs(tmpDir(), tmpDir());
  await assert.rejects(() => tabs.screenshot(999), /no such tab 999/);
});


test('bad clip shapes error before any capture attempt', async () => {
  const tabs = newTabs(tmpDir(), tmpDir());
  let called = 0;
  stubTab(tabs, { id: 5, capturePage: async () => { called++; return fakeImage(PNG_BYTES); } });
  await assert.rejects(() => tabs.screenshot(5, null, [1, 2, 3]), /clip needs x,y,width,height/);
  await assert.rejects(() => tabs.screenshot(5, null, [1, 2, 0, 9]), /clip width\/height must be > 0/);
  await assert.rejects(() => tabs.screenshot(5, null, [1, 2, 'a', 9]), /clip needs x,y,width,height/);
  assert.equal(called, 0, 'no capture attempted on invalid clip');
});


test('empty capture still errors honestly', async () => {
  const tabs = newTabs(tmpDir(), tmpDir());
  stubTab(tabs, { id: 6, capturePage: async () => ({ isEmpty: () => true, toPNG: () => { throw new Error('empty'); } }) });
  await assert.rejects(() => tabs.screenshot(6), /capture returned no image data/);
});


test('detached view (inactive tab of a shown window) fails FAST with the honest reason', async () => {
  const realBudget = Tabs.SCREENSHOT_CAPTURE_BUDGET_MS;
  Tabs.SCREENSHOT_CAPTURE_BUDGET_MS = 60; // shrink for the test
  try {
    const tabs = newTabs(tmpDir(), tmpDir());
    stubTab(tabs, { id: 7, capturePage: () => new Promise(() => {}) }); // never resolves
    const started = Date.now();
    await assert.rejects(
      () => tabs.screenshot(7),
      /no capture surface: tab 7 is inactive \(detached from the window\)/,
    );
    const took = Date.now() - started;
    assert.ok(took < 5000, `failed fast (${took}ms), not at the 20s bridge budget`);
  } finally {
    Tabs.SCREENSHOT_CAPTURE_BUDGET_MS = realBudget;
  }
});
