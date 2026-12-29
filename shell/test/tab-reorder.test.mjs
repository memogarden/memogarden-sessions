// Tab-reorder slice (2026-12-28): move_tab_left/right hotkeys + chrome-strip
// pointer drag. Three layers pinned here:
// 1. keymap pins — the two bindings parse/canonicalize on BOTH sides
//    (accelerator string ⇄ DOM PageUp/PageDown via the registry's alias
//    canonicalization — no new alias work, per the spec ruling), labels,
//    menu placement (move commands grouped with switch commands), and the
//    HELD_TAB_POLICY allow classification (the coverage pin in
//    keymap.test.mjs keeps the whole table in lockstep with DEFAULT_KEYMAP);
// 2. reorder-model pins — BEHAVIOR over the background-open.test.mjs fake
//    harness (same harness shape so harness drift cannot split the
//    verdicts): moveTab/moveTabTo/moveActive clamp, no-op on a single tab,
//    never change the active id, only reorder the Map (no view destroyed,
//    same Map instance, control state survives), serialize order follows
//    Map order, push() re-renders;
// 3. source-scan pins (held-hotkeys.test.mjs discipline) — main.cjs RUNNERS
//    + reorder_tab invoke seam, renderer drag discipline (pointer events
//    only, threshold, control buttons excluded, capture-phase click
//    suppression, drag survives re-renders, horizontal-only followDrag
//    transform — literal 0 Y, operator ruling 2026-12-29), and the strip CSS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  DEFAULT_KEYMAP, MENU_SECTIONS, LABELS, buildMenuSpec,
  HELD_TAB_POLICY, heldTabPolicyOf, resolveKeymapInput, shieldKeyDecision,
} = require('../src/keymap.cjs');
const { Tabs } = require('../src/tabs.cjs');

const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const mainSrc = fs.readFileSync(path.join(srcDir, 'main.cjs'), 'utf8');
const rendererSrc = fs.readFileSync(path.join(srcDir, 'chrome', 'renderer.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(srcDir, 'chrome', 'index.html'), 'utf8');

// DOM-side input shape (before-input-event), the inverse of the registry
// grammar — deliberately independent of keymap.cjs internals (the
// keymap.test.mjs syntheticInput lesson).
const dom = (key, mods = {}) => ({
  type: 'keyDown', key,
  ctrl: false, alt: false, meta: false, shift: false, isAutoRepeat: false,
  ...mods,
});

// ---- 1. keymap pins ----

test('move_tab hotkeys: shipped bindings use the Electron accelerator grammar (Chrome Linux binding)', () => {
  assert.deepEqual(DEFAULT_KEYMAP.move_tab_left, ['Ctrl+Shift+PageUp']);
  assert.deepEqual(DEFAULT_KEYMAP.move_tab_right, ['Ctrl+Shift+PageDown']);
});

test('move_tab hotkeys: resolve on BOTH spellings — PageUp/PageDown ⇄ PgUp/PgDn (registry canonicalization, no alias work needed)', () => {
  // DOM side: the physical keys spell PageUp/PageDown — canonicalDomKey maps
  // them to PgUp/PgDn, and the accelerator side maps 'PageUp'→PgUp the same
  // way, so the shield gate matches with the shipped binding strings.
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, dom('PageUp', { ctrl: true, shift: true })), 'move_tab_left');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, dom('PageDown', { ctrl: true, shift: true })), 'move_tab_right');
  // A user rebind spelled PgUp/PgDn canonicalizes identically.
  const rebound = { ...DEFAULT_KEYMAP, move_tab_left: ['Ctrl+Shift+PgUp'], move_tab_right: ['Ctrl+Shift+PgDn'] };
  assert.equal(resolveKeymapInput(rebound, dom('PageUp', { ctrl: true, shift: true })), 'move_tab_left');
  assert.equal(resolveKeymapInput(rebound, dom('PageDown', { ctrl: true, shift: true })), 'move_tab_right');
  // Near-misses stay distinct: without Shift they land on prev/next_tab.
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, dom('PageUp', { ctrl: true })), 'prev_tab');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, dom('PageDown', { ctrl: true })), 'next_tab');
  // And without Ctrl they resolve nothing (raw Shift+PgUp is unbound).
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, dom('PageUp', { shift: true })), null);
});

test('move_tab: labels correct + grouped with the switch commands in MENU_SECTIONS', () => {
  assert.equal(LABELS.move_tab_left, 'Move tab left');
  assert.equal(LABELS.move_tab_right, 'Move tab right');
  const section = MENU_SECTIONS.find((entry) => entry.includes('next_tab'));
  assert.deepEqual(section, ['next_tab', 'prev_tab', 'move_tab_left', 'move_tab_right'],
    'Chrome groups move-commands with switch-commands');
  const spec = buildMenuSpec(DEFAULT_KEYMAP);
  const left = spec.filter((i) => i.action === 'move_tab_left');
  const right = spec.filter((i) => i.action === 'move_tab_right');
  assert.equal(left.length, 1);
  assert.equal(right.length, 1);
  assert.equal(left[0].label, 'Move tab left');
  assert.equal(right[0].label, 'Move tab right');
  assert.deepEqual(left[0].accelerators, ['Ctrl+Shift+PageUp']);
  assert.deepEqual(right[0].accelerators, ['Ctrl+Shift+PageDown']);
});

test('held-tab policy: move_tab_* classified allow (strip management, view-level); shield gate dispatches the physical keys', () => {
  assert.equal(HELD_TAB_POLICY.move_tab_left, 'allow');
  assert.equal(HELD_TAB_POLICY.move_tab_right, 'allow');
  assert.equal(heldTabPolicyOf('move_tab_left'), 'allow');
  assert.equal(heldTabPolicyOf('move_tab_right'), 'allow');
  assert.deepEqual(
    shieldKeyDecision(dom('PageUp', { ctrl: true, shift: true }), 'move_tab_left'),
    { verdict: 'dispatch', indicate: false });
  assert.deepEqual(
    shieldKeyDecision(dom('PageDown', { ctrl: true, shift: true }), 'move_tab_right'),
    { verdict: 'dispatch', indicate: false });
});

// ---- 2. reorder-model pins (background-open.test.mjs harness shape) ----

function makeWc(url, onClose) {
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
    close() { if (onClose) onClose(); },
    navigationHistory: {
      getAllEntries: () => [{ url: wc.currentUrl, title: '' }],
      getActiveIndex: () => 0,
      restore: async () => {},
    },
  };
  return wc;
}

// A Tabs instance over fakes, with a counting chromeSend (push() pin) and a
// counting wc close (the never-destroy pin).
function makeTabs() {
  const wcs = [];
  let closes = 0;
  const stateSends = [];
  const makeView = () => {
    const wc = makeWc('about:blank', () => { closes++; });
    wcs.push(wc);
    return { setBounds() {}, webContents: wc };
  };
  const win = {
    on() {},
    getContentSize: () => [1280, 860],
    getContentBounds: () => ({ width: 1280, height: 860 }),
    setTitle() {},
    focus() {},
    webContents: {
      send(ch, s) { if (ch === 'chrome:state') stateSends.push(s); },
    },
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const tabs = new Tabs({
    win,
    surface: {
      view: {
        create: () => makeView(),
        createShield: () => ({
          setBounds() {},
          webContents: { on() {}, loadFile() {}, focus() {}, send() {} },
        }),
      },
      app: { quit() {} },
    },
    log: { emit() {} },
    sessionName: 'tab-reorder-test',
    machine: 'test',
    downloadsDir: '/tmp/d',
  });
  return { tabs, wcs, stateSends, wcCloses: () => closes };
}

/** Three tabs with distinct urls, in strip order [a, b, c]. create()
 *  activates each birth, so the active tab is c unless re-activated. */
function threeTabs(tabs) {
  const a = tabs.create('https://a.example/');
  const b = tabs.create('https://b.example/');
  const c = tabs.create('https://c.example/');
  return { a, b, c };
}
const orderOf = (tabs) => [...tabs.views.keys()];
const urlOrder = (tabs) => tabs.serialize().map((s) => s.entries[0].url);

test('moveTab reorders ONLY the views Map: same tab objects, same Map instance, no view destroyed, no wc closed', async () => {
  const { tabs, wcs, wcCloses } = makeTabs();
  const { a, b, c } = threeTabs(tabs);
  const mapInstance = tabs.views;
  const objects = new Map([[a, tabs.views.get(a)], [b, tabs.views.get(b)], [c, tabs.views.get(c)]]);
  assert.deepEqual(orderOf(tabs), [a, b, c]);
  assert.equal(tabs.moveTab(a, 1), true);
  assert.deepEqual(orderOf(tabs), [b, a, c], 'strip order changed');
  assert.equal(tabs.views, mapInstance, 'the SAME Map object (identity stable for holders of tabs.views)');
  for (const [id, obj] of objects) assert.equal(tabs.views.get(id), obj, 'tab ' + id + ' object untouched');
  assert.equal(tabs.views.size, 3);
  assert.equal(wcCloses(), 0, 'no webContents was closed/destroyed');
  assert.deepEqual(wcs.map((w) => w.currentUrl), ['https://a.example/', 'https://b.example/', 'https://c.example/']);
});

test('moveTab clamps at both ends (no wrap); a clamped-to-place move is a no-op', () => {
  const { tabs } = makeTabs();
  const { a, b, c } = threeTabs(tabs);
  assert.equal(tabs.moveTab(a, -5), false, 'first tab + negative delta clamps to place');
  assert.equal(tabs.moveTab(a, -1), false);
  assert.equal(tabs.moveTab(c, 9), false, 'last tab + big delta clamps to place');
  assert.equal(tabs.moveTab(c, 1), false);
  assert.deepEqual(orderOf(tabs), [a, b, c], 'order untouched by clamped no-ops');
  assert.equal(tabs.moveTab(a, 5), true, 'a clamp that LANDS elsewhere moves');
  assert.deepEqual(orderOf(tabs), [b, c, a]);
  assert.equal(tabs.moveTab(a, -5), true);
  assert.deepEqual(orderOf(tabs), [a, b, c]);
});

test('single tab: moveTab is a no-op (nothing to reorder)', () => {
  const { tabs, stateSends } = makeTabs();
  const only = tabs.create('https://only.example/');
  const before = stateSends.length;
  assert.equal(tabs.moveTab(only, 1), false);
  assert.equal(tabs.moveTab(only, -1), false);
  assert.equal(tabs.moveActive(1), false);
  assert.deepEqual(orderOf(tabs), [only]);
  assert.equal(stateSends.length, before, 'no push fired for a no-op');
});

test('active id never changes; moveActive moves the ACTIVE tab (the RUNNER seam)', () => {
  const { tabs } = makeTabs();
  const { a, b, c } = threeTabs(tabs);
  tabs.activate(a);
  assert.equal(tabs.activeId, a);
  assert.equal(tabs.moveActive(-1), false, 'already first — clamped');
  assert.equal(tabs.activeId, a);
  assert.equal(tabs.moveActive(1), true);
  assert.deepEqual(orderOf(tabs), [b, a, c]);
  assert.equal(tabs.activeId, a, 'reorder never changes the active id');
  assert.equal(tabs.moveActive(1), true);
  assert.deepEqual(orderOf(tabs), [b, c, a]);
  assert.equal(tabs.activeId, a);
  assert.deepEqual(urlOrder(tabs), ['https://b.example/', 'https://c.example/', 'https://a.example/']);
});

test('per-tab control state survives reorder (keyed by id, never touched)', () => {
  const { tabs } = makeTabs();
  const { a, b, c } = threeTabs(tabs);
  tabs.setControl(b, { control: 'agent', useQueued: false, handback: false, reason: 'reorder pin' });
  assert.equal(tabs.moveTab(b, 1), true);
  assert.deepEqual(orderOf(tabs), [a, c, b]);
  assert.equal(tabs.controlOf(b), 'agent', 'held state rides the move');
  assert.equal(tabs.controlMeta(b).reason, 'reorder pin');
  assert.equal(tabs.controlOf(a), 'open');
  assert.equal(tabs.controlOf(c), 'open');
});

test('serialize order follows Map order — persistence is free via insertion order', async () => {
  const { tabs } = makeTabs();
  const { a, b, c } = threeTabs(tabs);
  assert.deepEqual(urlOrder(tabs), ['https://a.example/', 'https://b.example/', 'https://c.example/']);
  tabs.moveTab(a, 2);
  assert.deepEqual(urlOrder(tabs), ['https://b.example/', 'https://c.example/', 'https://a.example/'],
    'serialize() iterates views.values() — the moved order IS the persisted order');
  tabs.moveTabTo(c, 0);
  assert.deepEqual(urlOrder(tabs), ['https://c.example/', 'https://b.example/', 'https://a.example/']);
});

test('moveTabTo (the reorder_tab invoke seam): drag index clamps; unknown id refused; same-position no-op pushes nothing', () => {
  const { tabs, stateSends } = makeTabs();
  const { a, b, c } = threeTabs(tabs);
  const before = stateSends.length;
  assert.equal(tabs.moveTabTo(a, 0), false, 'already at index 0');
  assert.equal(stateSends.length, before, 'no push for a same-position move');
  assert.equal(tabs.moveTabTo('nope', 0), false, 'unknown id refused');
  assert.equal(tabs.moveTabTo(b, -3), true, 'negative index clamps to 0');
  assert.deepEqual(orderOf(tabs), [b, a, c]);
  assert.equal(tabs.moveTabTo(b, 99), true, 'overshooting index clamps to last');
  assert.deepEqual(orderOf(tabs), [a, c, b]);
  assert.equal(tabs.moveTabTo(c, 'not-a-number'), false, 'garbage index = no move');
});

test('push fires on reorder and carries the new strip order', () => {
  const { tabs, stateSends } = makeTabs();
  const { a, b, c } = threeTabs(tabs);
  const before = stateSends.length;
  tabs.moveTab(a, 1);
  assert.equal(stateSends.length, before + 1, 'exactly one state push');
  const pushed = stateSends[stateSends.length - 1];
  assert.deepEqual(pushed.tabs.map((t) => t.id), [b, a, c], 'pushed chromeTabs follow the new Map order');
  assert.equal(pushed.activeId, tabs.activeId);
});

// ---- 3. source-scan pins (Electron-only wiring; comments may name the
//        tokens too — orderings below compare POSITIONS, not first hits) ----

test('renderer: followDrag is HORIZONTAL-only — literal 0 Y in the transform, no lastY in the transform expression (operator ruling 2026-12-29, Chrome parity)', () => {
  const followAt = rendererSrc.indexOf('function followDrag()');
  assert.ok(followAt >= 0, 'followDrag present');
  const followEnd = rendererSrc.indexOf('let lastActiveId', followAt);
  assert.ok(followEnd > followAt, 'followDrag region delimited');
  const region = rendererSrc.slice(followAt, followEnd).replace(/\/\/[^\n]*/g, '');
  assert.match(region,
    /el\.style\.transform = 'translate\(' \+ \(drag\.lastX - drag\.offsetX - r\.left\) \+ 'px, 0\)'/,
    'the transform carries a literal 0 Y — translate(Xpx, 0)');
  assert.doesNotMatch(region, /lastY/,
    'no drag.lastY in the transform expression — vertical pointer movement is ignored');
  // Y keeps TRACKING: only the transform ignores it. The engage gate stays
  // two-axis (a vertical-only wiggle past the threshold still engages), and
  // pointermove bookkeeping still records lastY.
  assert.match(rendererSrc, /drag\.lastY = e\.clientY;/, 'drag.lastY still tracked on pointermove');
  assert.match(rendererSrc, /Math\.hypot\(e\.clientX - drag\.startX, e\.clientY - drag\.startY\) < DRAG_THRESHOLD/,
    'the engage gate stays two-axis (hypot(dx,dy))');
});

test('main.cjs: RUNNERS wire move_tab_left/right to tabs.moveActive(∓1)', () => {
  assert.match(mainSrc, /move_tab_left:\s*\(\)\s*=>\s*tabs\.moveActive\(-1\)/);
  assert.match(mainSrc, /move_tab_right:\s*\(\)\s*=>\s*tabs\.moveActive\(\+1\)/);
});

test('main.cjs: reorder_tab is handled at the chrome:invoke seam BEFORE the tabs.handle fallthrough, via tabs.moveTabTo', () => {
  const invokeAt = mainSrc.indexOf("ipc.handle('chrome:invoke'");
  const reorderAt = mainSrc.indexOf("action === 'reorder_tab'");
  const fallthroughAt = mainSrc.indexOf('return tabs.handle(action, args || {})');
  assert.ok(invokeAt >= 0, 'chrome:invoke handler present');
  assert.ok(reorderAt > invokeAt, 'reorder_tab branch lives inside the invoke handler');
  assert.ok(reorderAt < fallthroughAt, 'reorder_tab intercepted BEFORE the tabs.handle fallthrough');
  const region = mainSrc.slice(reorderAt, fallthroughAt);
  assert.match(region, /tabs\.moveTabTo\(args && args\.id, args && args\.index\)/,
    'main-side clamp + apply through the model seam');
});

test('renderer: pointer drag discipline — threshold engage, control buttons excluded, pointer events only (no HTML5 DnD)', () => {
  assert.match(rendererSrc, /const DRAG_THRESHOLD = 5;/, 'engage only past a small threshold so plain clicks still activate');
  assert.match(rendererSrc, /e\.target\.closest\('\.tab'\)/);
  assert.match(rendererSrc, /e\.target\.closest\('button'\)/,
    '×, ⬅ grab, ⮕ release, 📌 use never start a drag — their handlers win');
  assert.match(rendererSrc, /addEventListener\('pointerdown'/);
  assert.match(rendererSrc, /addEventListener\('pointermove'/);
  assert.match(rendererSrc, /addEventListener\('pointerup'/);
  assert.doesNotMatch(rendererSrc, /draggable|dragstart|dataTransfer/i,
    'no HTML5 drag-and-drop APIs (spec invariant)');
});

test('renderer: live reorder rides the state-push pipeline — reorder_tab invoke, elementFromPoint slot hit-test, push-guarded', () => {
  assert.match(rendererSrc, /window\.terrarium\.invoke\('reorder_tab',\s*\{ id: drag\.id, index: overIdx \}\)/,
    'the drag only REQUESTS order changes; main-side clamps + push() re-renders');
  assert.match(rendererSrc, /document\.elementFromPoint/,
    'the slot under the pointer is hit-tested (the floating tab is pointer-events:none)');
  assert.match(rendererSrc, /lastSentIndex/, 'no re-send while a push is in flight');
  assert.match(rendererSrc, /dataset\.tabId = String\(t\.id\)/,
    'elements carry the tab id (the drag re-keys by it across re-renders)');
  const renderAt = rendererSrc.indexOf('function render()');
  const reattachAt = rendererSrc.indexOf('if (drag && drag.engaged) followDrag();');
  assert.ok(renderAt >= 0 && reattachAt > renderAt,
    'render() re-attaches the drag after rebuilding nodes — a mid-drag push cannot drop it');
});

test('renderer: trailing click after a real drag is suppressed at the capture phase; plain clicks pass', () => {
  const clickAt = rendererSrc.indexOf("tabsEl.addEventListener('click'");
  assert.ok(clickAt >= 0, 'capture-phase click interceptor present');
  const captureAt = rendererSrc.indexOf(', true)', clickAt);
  assert.ok(captureAt > clickAt && captureAt < clickAt + 300, 'registered with capture=true (wins over the per-element onclick)');
  const handler = rendererSrc.slice(clickAt, captureAt);
  assert.match(handler, /justDragged/, 'gated on the justDragged flag');
  assert.match(handler, /stopPropagation\(\)/, 'swallows the trailing activation click only');
  assert.match(rendererSrc, /justDragged = false/, 'the flag resets — later plain clicks pass');
});

test('chrome CSS: .dragging elevation rule keeps the floating tab off the hit-test; no display:none in the drag rule', () => {
  const m = htmlSrc.match(/\.tab\.dragging\s*\{([^}]*)\}/);
  assert.ok(m, '.tab.dragging rule present');
  assert.match(m[1], /pointer-events:\s*none/, 'elementFromPoint must see the sibling underneath');
  assert.doesNotMatch(m[1], /display:\s*none/, 'the tabstrip scanner contract (grab/release/close never hidden) untouched');
  assert.match(m[1], /position:\s*relative/, 'z-index applies inside the flex strip');
});

test('model purity: the reorder seam never touches Electron APIs (plain-node testable like the rest of tabs.cjs)', () => {
  const region = tabsReorderRegion();
  assert.doesNotMatch(region, /require\(/, 'no new requires in the reorder seam');
  assert.match(region, /this\.push\(\)/, 'push() afterwards — the strip re-renders from the state push');
  function tabsReorderRegion() {
    const src = fs.readFileSync(path.join(srcDir, 'tabs.cjs'), 'utf8');
    const start = src.indexOf('---- strip reorder');
    const end = src.indexOf('active() { return');
    return src.slice(start, end).replace(/\/\/[^\n]*/g, '');
  }
});
