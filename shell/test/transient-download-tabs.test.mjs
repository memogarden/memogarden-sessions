// F2 transient download-born tabs (ruled 2026-12-11, Chrome parity): the
// auto-close guard contract (Tabs.isTransientDownloadTab) and the agent-
// visible fence state on the tabs verb output (list() `fenced`, F1
// introspection). Plain node, no electron — the DOM/DownloadItem execution
// itself is covered by smoke:transient-downloads + the live scratch check.
import { test, after } from 'node:test';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const { Tabs } = require('../src/tabs.cjs');

// Stub tab record shaped like tabs.cjs create() leaves it — only what the
// guard reads: openerId + the webContents committed URL.
const mk = (openerId, url, throws = false) => ({
  openerId,
  view: {
    webContents: {
      getURL: throws ? () => { throw new Error('Object destroyed'); } : () => url,
    },
  },
});

// ---- isTransientDownloadTab: opener-born AND zero committed document ----

test('guard: opener-born + zero committed document → transient (auto-close)', () => {
  assert.equal(Tabs.isTransientDownloadTab(mk(1, '')), true);
});

test('guard: never a tab that is not opener-born (same-tab downloads excluded categorically)', () => {
  assert.equal(Tabs.isTransientDownloadTab(mk(null, '')), false);
  assert.equal(Tabs.isTransientDownloadTab(mk(undefined, '')), false);
});

test('guard: never a tab with a committed document (<a download>, form POST, blob: exports)', () => {
  assert.equal(Tabs.isTransientDownloadTab(mk(1, 'https://x/page')), false);
  assert.equal(Tabs.isTransientDownloadTab(mk(1, 'about:blank')), false);
});

test('guard: destroyed webContents fails closed (no auto-close on uncertainty)', () => {
  assert.equal(Tabs.isTransientDownloadTab(mk(1, '', true)), false);
});

test('guard: null/undefined tab record', () => {
  assert.equal(Tabs.isTransientDownloadTab(null), false);
  assert.equal(Tabs.isTransientDownloadTab(undefined), false);
});

// ---- list() fence state (F1 introspection, 12-11 UX review) ----

// The stub's mkdtemp downloadsDir is swept at suite exit (no /tmp litter).
const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function stubTabs() {
  const downloadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fence-test-'));
  tmpDirs.push(downloadsDir);
  const tabs = new Tabs({
    win: { on() {} },
    surface: {},
    log: { emit() {}, pageVisited() {} },
    sessionName: 'scratch',
    machine: 'test',
    downloadsDir,
  });
  tabs.views.set(1, { id: 1, view: { webContents: { getURL: () => 'https://x/1' } }, title: 'one', loading: false });
  tabs.views.set(2, { id: 2, view: { webContents: { getURL: () => 'https://x/2' } }, title: 'two', loading: false });
  tabs.controls.set(1, { control: 'agent' });
  tabs.activeId = 1;
  return tabs;
}

test('list(): fenced=true exactly on the ACTIVE agent-held tab while the shield is up', () => {
  const tabs = stubTabs();
  tabs.shield = {}; // syncShield mounts it for the active-held tab
  const out = tabs.list();
  assert.equal(out.tabs.find((t) => t.id === 1).fenced, true);
  assert.equal(out.tabs.find((t) => t.id === 2).fenced, false);
});

test('list(): fenced=false once the shield is down (released / shield unmounted)', () => {
  const tabs = stubTabs();
  tabs.shield = null;
  const out = tabs.list();
  assert.equal(out.tabs.find((t) => t.id === 1).fenced, false, 'agent-held but shield down → not fenced');
  assert.equal(out.tabs.find((t) => t.id === 2).fenced, false);
});

test('list(): fenced=false for an INACTIVE agent-held tab (shield never covers it)', () => {
  const tabs = stubTabs();
  tabs.shield = {};
  tabs.activeId = 2; // the other tab is being viewed
  const out = tabs.list();
  assert.equal(out.tabs.find((t) => t.id === 1).fenced, false, 'held but not the shielded surface');
});

// ---- F1 shield mount bounds (12-11 UX review): the fence must exist the
// moment it mounts, not only after the next activate/resize ----

test('pageBoundsFor: chrome strip excluded, zero/negative clamped', () => {
  const { HEADER_H } = require('../src/tabs.cjs');
  assert.deepEqual(Tabs.pageBoundsFor({ width: 1280, height: 860 }),
    { x: 0, y: HEADER_H, width: 1280, height: 860 - HEADER_H });
  assert.equal(Tabs.pageBoundsFor({ width: 1280, height: 40 }).height, 0, 'window shorter than the strip clamps to 0');
  assert.deepEqual(Tabs.pageBoundsFor(undefined), { x: 0, y: HEADER_H, width: 0, height: 0 }, 'missing bounds fail closed');
});

test('syncShield bounds the shield at mount time (source-scan pin)', async () => {
  // The regression: a daemon `use` on the already-active tab mounts the
  // shield via setControl → syncShield, which never rode a layout() — the
  // view sat 0×0 and wheel/pointer hit-tests fell through to the page.
  // syncShield must setBounds at mount (the live bounds equality itself is
  // smoke:fence territory — real WebContentsView required).
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'tabs.cjs'), 'utf8');
  const syncShield = src.slice(src.indexOf('  syncShield() {'), src.indexOf('  /** Tab summaries'));
  assert.match(syncShield, /addChildView\(this\.shield\)[\s\S]*?setBounds\(Tabs\.pageBoundsFor/,
    'syncShield must setBounds the shield after stacking it (mount-time bounds)');
});
