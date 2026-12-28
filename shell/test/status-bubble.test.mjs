// Unit pins for the status bubble (status-bubble slice, 2026-12-28).
// Three layers, certgate.test.mjs / background-open.test.mjs discipline:
// 1. pure arithmetic + gating (bubbleBoundsFor / shouldShowFor);
// 2. BEHAVIOR pins over a fake surface harness (background-open precedent):
//    show/hide lifecycle, the pass-through MIRROR (relay input → mirrored
//    sendInputEvent on the owning tab, move-before-press sequencing, wheel),
//    and every hide source (pointer-left, held flip, navigation);
// 3. source-scan pins (held-hotkeys.test.mjs discipline) — Electron-only
//    wiring: main.cjs gates, tabs.cjs hook emissions, surface.cjs factory,
//    the relay preload, and the no-detached-window / never-focusable pins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  StatusBubble, bubbleBoundsFor, shouldShowFor,
  BUBBLE_H, BUBBLE_MAX_W, BUBBLE_MIN_W,
} = require('../src/statusbubble.cjs');

const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const modSrc = fs.readFileSync(path.join(srcDir, 'statusbubble.cjs'), 'utf8');
const preloadSrc = fs.readFileSync(path.join(srcDir, 'chrome', 'bubble-preload.cjs'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(srcDir, 'chrome', 'bubble.html'), 'utf8');
const surfaceSrc = fs.readFileSync(path.join(srcDir, 'adapter', 'surface.cjs'), 'utf8');
const tabsSrc = fs.readFileSync(path.join(srcDir, 'tabs.cjs'), 'utf8');
const mainSrc = fs.readFileSync(path.join(srcDir, 'main.cjs'), 'utf8');

// ---- 1. bubbleBoundsFor: bottom-left of the page area ----

const PAGE = { x: 0, y: 76, width: 1280, height: 784 }; // 1280x860 window - 76 chrome

test('bubbleBoundsFor: flush bottom-left corner of the page bounds', () => {
  const b = bubbleBoundsFor(PAGE, 300);
  assert.equal(b.x, 0, 'flush left');
  assert.equal(b.y, 76 + 784 - BUBBLE_H, 'flush bottom of the PAGE area (not the window)');
  assert.equal(b.height, BUBBLE_H);
  assert.equal(b.width, 300, 'fit width passes through when in range');
});

test('bubbleBoundsFor: fit clamps — min floor, BUBBLE_MAX_W, page width', () => {
  assert.equal(bubbleBoundsFor(PAGE, 0).width, BUBBLE_MIN_W, 'zero fit → min-width floor');
  assert.equal(bubbleBoundsFor(PAGE, 5).width, BUBBLE_MIN_W, 'sub-floor fit → min-width floor');
  assert.equal(bubbleBoundsFor(PAGE, 100000).width, Math.min(BUBBLE_MAX_W, PAGE.width), 'huge fit → MAX_W cap');
  const narrow = { x: 0, y: 76, width: 200, height: 784 };
  assert.equal(bubbleBoundsFor(narrow, 300).width, 200, 'fit never exceeds the page width');
  assert.equal(bubbleBoundsFor(narrow, 100000).width, 200, 'MAX_W cap also clipped by the page width');
});

test('bubbleBoundsFor: degenerate pages collapse, never a negative y', () => {
  const b0 = bubbleBoundsFor({ x: 0, y: 76, width: 0, height: 0 }, 100);
  assert.equal(b0.width, 0, 'zero-width page → zero-width view');
  assert.equal(b0.height, 0, 'zero-height page → zero-height view');
  assert.equal(b0.y, 76, 'y clamps to the page top — never negative');
  const b1 = bubbleBoundsFor({ x: 0, y: 76, width: 1280, height: 10 }, 100);
  assert.equal(b1.y, 76, 'page shorter than BUBBLE_H → y at page top');
  assert.equal(b1.height, 10, 'height clamps to the page height');
});

test('bubbleBoundsFor: null page bounds tolerated', () => {
  const b = bubbleBoundsFor(null, 100);
  assert.deepEqual(b, { x: 0, y: 0, width: 0, height: 0 }, 'a zero-width page collapses the view — the page-width clamp dominates the min floor');
});

// ---- 1b. shouldShowFor: the gating truth table ----

test('shouldShowFor: shows for a URL unless held or family-overlay covered', () => {
  const yes = { held: false, overlayOpen: false };
  assert.equal(shouldShowFor('https://example.com/x', yes), true);
  assert.equal(shouldShowFor('https://example.com/x', { ...yes, held: true }), false, 'agent-held ACTIVE tab → the shield owns the surface');
  assert.equal(shouldShowFor('https://example.com/x', { ...yes, overlayOpen: true }), false, 'family overlay open → never show');
  assert.equal(shouldShowFor('https://example.com/x', { ...yes, focused: false }), true, 'hover drives the bubble, not focus — unfocused windows show it too (probed); focus LOSS is a hide signal, not a show gate');
  assert.equal(shouldShowFor('', yes), false, 'empty URL = pointer-left, never a show');
  assert.equal(shouldShowFor(null, yes), false);
  assert.equal(shouldShowFor('https://example.com/x', {}), true, 'missing gates = absent conditions');
  assert.equal(shouldShowFor('https://example.com/x', null), true, 'no gate record = no reason to refuse');
});

// ---- 2. behavior pins over a fake surface harness ----

function makeHarness(opts = {}) {
  const sent = []; // {webContents: label, event} — every sendInputEvent
  const rendererSends = []; // channel payloads sent INTO the bubble renderer
  const attached = [];
  let bounds = null;
  const wc = {
    sendInputEvent: (e) => sent.push({ tab: opts.tabId ?? 1, event: e }),
    loadFile: async () => {},
    send: (ch, payload) => rendererSends.push({ ch, payload }),
    on: () => {}, // did-finish-load init-resend registration (load-race pattern)
  };
  const view = {
    webContents: wc,
    setBounds: (b) => { bounds = b; },
    getBounds: () => bounds,
  };
  const ipcHandlers = {};
  const surface = {
    view: { createBubble: () => view },
    ipc: { on: (ch, fn) => { ipcHandlers[ch] = fn; } },
  };
  const contentOps = [];
  const win = {
    contentView: {
      addChildView: (v) => contentOps.push(['add']),
      removeChildView: (v) => contentOps.push(['remove']),
    },
    getContentBounds: () => ({ width: 1280, height: 860 }),
  };
  // Minimal Tabs double: static pageBoundsFor (same arithmetic as tabs.cjs)
  class FakeTabs {
    constructor() {
      this.activeId = opts.tabId ?? 1;
      this.views = new Map([[this.activeId, { id: this.activeId, view: { webContents: wc } }]]);
    }
    static pageBoundsFor(contentBounds) {
      const b = contentBounds || {};
      return { x: 0, y: 76, width: b.width || 0, height: Math.max(0, (b.height || 0) - 76) };
    }
  }
  const tabs = new FakeTabs();
  const bubble = new StatusBubble({
    surface, win, tabs,
    isHeldActive: () => (opts.held ? true : false),
    isOverlayOpen: () => (opts.overlayOpen ? true : false),
  });
  return { bubble, surface, win, tabs, wc, view, sent, rendererSends, ipcHandlers, contentOps, boundsRef: () => bounds };
}

test('targetUrl: a URL mounts the view, attaches it above the page, and paints', async () => {
  const h = makeHarness();
  h.bubble.targetUrl(1, 'https://example.com/a');
  assert.equal(h.bubble.visible, true, 'visible flipped');
  assert.deepEqual(h.contentOps, [['remove'], ['add']], 're-add pattern (pane.cjs family): remove-then-add = painted above the page');
  assert.deepEqual(h.rendererSends, [{ ch: 'status-bubble:url', payload: 'https://example.com/a' }], 'URL pushed to the renderer');
  const b = h.boundsRef();
  assert.equal(b.y, 76 + 784 - BUBBLE_H, 'bounded bottom-left of the page area on mount');
});

test('targetUrl: gates refuse to show — held, family overlay; focus is not a show gate', () => {
  for (const opts of [{ held: true }, { overlayOpen: true }]) {
    const h = makeHarness(opts);
    h.bubble.targetUrl(1, 'https://example.com/a');
    assert.equal(h.bubble.visible, false, 'gate ' + JSON.stringify(opts) + ' keeps the bubble hidden');
    assert.deepEqual(h.contentOps, [], 'no view attach under the gate');
  }
  const h = makeHarness({ focused: false });
  h.bubble.targetUrl(1, 'https://example.com/a');
  assert.equal(h.bubble.visible, true, 'unfocused windows still show the bubble on hover (Chrome parity — focus LOSS hides, blur wiring)');
});

test("targetUrl: '' hides (pointer-left) and hide() is idempotent", () => {
  const h = makeHarness();
  h.bubble.targetUrl(1, 'https://example.com/a');
  assert.equal(h.bubble.visible, true);
  h.bubble.targetUrl(1, '');
  assert.equal(h.bubble.visible, false, 'pointer-left hides');
  const opsAfterFirst = h.contentOps.length;
  h.bubble.targetUrl(1, '');
  h.bubble.hide({ reason: 'pointer-left' });
  assert.equal(h.contentOps.length, opsAfterFirst, 'idempotent — a second hide is a no-op');
  assert.deepEqual(h.rendererSends.filter((s) => s.ch === 'status-bubble:url').length, 1, 'no URL push after hide');
});

test('mirror: relay input maps view-local → page-local and re-dispatches onto the owning tab', () => {
  const h = makeHarness();
  h.bubble.targetUrl(1, 'https://example.com/a'); // show: bounds bottom-left
  h.bubble.targetUrl // fit rides the same channel
    ;
  h.ipcHandlers['status-bubble:fit'](null, { w: 200 });
  const b = h.boundsRef();
  assert.equal(b.width, 200, 'fit width applied');
  // pointer at view-local (100, 13) — view at (0, 834), page at (0, 76):
  // page-local = (100, 834 - 76 + 13) = (100, 771)
  h.ipcHandlers['status-bubble:input'](null, { type: 'mousemove', x: 100, y: 13 });
  assert.deepEqual(h.sent, [{ tab: 1, event: { type: 'mouseMove', x: 100, y: 771 } }], 'mousemove mirrored to the page');
  // press at the SAME position: no extra move (stationary press), then mouseDown
  h.ipcHandlers['status-bubble:input'](null, { type: 'mousedown', x: 100, y: 13, button: 0 });
  assert.deepEqual(h.sent.map((s) => s.event.type), ['mouseMove', 'mouseDown'], 'press without a position change does not duplicate the move');
  // press at a NEW position: the move-before-press sequencing kicks in
  h.ipcHandlers['status-bubble:input'](null, { type: 'mousedown', x: 150, y: 13, button: 0 });
  assert.deepEqual(
    h.sent.slice(-2).map((s) => s.event.type),
    ['mouseMove', 'mouseDown'],
    'a real pointer streams moves before a click — the mirror preserves that',
  );
  assert.deepEqual(h.sent.at(-1).event, { type: 'mouseDown', x: 150, y: 771, button: 'left', clickCount: 1 }, 'mapped press payload');
  h.ipcHandlers['status-bubble:input'](null, { type: 'mouseup', x: 150, y: 13, button: 0 });
  assert.deepEqual(h.sent.at(-1).event, { type: 'mouseUp', x: 150, y: 771, button: 'left', clickCount: 1 }, 'mapped release payload');
});

test('mirror: wheel relays as mouseWheel with deltas', () => {
  const h = makeHarness();
  h.bubble.targetUrl(1, 'https://example.com/a');
  h.ipcHandlers['status-bubble:input'](null, { type: 'wheel', x: 10, y: 5, deltaX: -3, deltaY: 120 });
  assert.deepEqual(h.sent.at(-1).event, { type: 'mouseWheel', x: 10, y: 763, deltaX: -3, deltaY: 120 }, 'wheel mirrored with deltas');
});

test('mirror: silent when hidden, when the hover tab is not active, or garbage', () => {
  const h = makeHarness();
  h.ipcHandlers['status-bubble:input'](null, { type: 'mousemove', x: 5, y: 5 });
  assert.deepEqual(h.sent, [], 'hidden bubble mirrors nothing');

  h.bubble.targetUrl(1, 'https://example.com/a');
  h.tabs.activeId = 2; // the pointer's tab lost the active slot
  h.ipcHandlers['status-bubble:input'](null, { type: 'mousemove', x: 5, y: 5 });
  assert.deepEqual(h.sent, [], 'a stale hover tab is never mirrored');
  h.tabs.activeId = 1;

  h.ipcHandlers['status-bubble:input'](null, null);
  h.ipcHandlers['status-bubble:input'](null, { type: 'pointerrawupdate', x: 1, y: 1 });
  assert.deepEqual(h.sent, [], 'garbage/unknown relay payloads are ignored');
});

test('heldChanged: an agent grab while shown hides; a release is a no-op', () => {
  const h = makeHarness();
  h.bubble.targetUrl(1, 'https://example.com/a');
  assert.equal(h.bubble.visible, true);
  h.bubble.heldChanged(false); // shield reports unheld — nothing to do
  assert.equal(h.bubble.visible, true);
  h.bubble.heldChanged(true); // shield mounts — the surface is no longer the operator's
  assert.equal(h.bubble.visible, false, 'held ACTIVE tab hides the bubble');
});

test('navStarted: hides for the hover tab (and any tab when the id is unknown)', () => {
  const h = makeHarness();
  h.bubble.targetUrl(1, 'https://example.com/a');
  h.bubble.navStarted(2); // another tab navigates — not ours
  assert.equal(h.bubble.visible, true, 'a background tab navigation does not hide it');
  h.bubble.navStarted(1); // the hover tab navigates
  assert.equal(h.bubble.visible, false, 'navigation clears the bubble');
  // unknown-id form (defensive wiring) still clears
  h.bubble.targetUrl(1, 'https://example.com/b');
  h.bubble.navStarted(null);
  assert.equal(h.bubble.visible, false);
});

test('syncBounds: tracks layout while visible; a no-op while hidden', () => {
  const h = makeHarness();
  h.bubble.syncBounds(); // hidden — must not throw or bound
  assert.equal(h.boundsRef(), null);
  h.bubble.targetUrl(1, 'https://example.com/a');
  h.ipcHandlers['status-bubble:fit'](null, { w: 333 });
  assert.equal(h.boundsRef().width, 333);
  h.bubble.syncBounds(); // re-fit, same result
  assert.equal(h.boundsRef().width, 333);
  assert.equal(h.boundsRef().y, 76 + 784 - BUBBLE_H, 'still bottom-left of the page area');
});

test('constructor: ipc channels registered exactly once (relay + fit)', () => {
  const seen = [];
  const h = makeHarness();
  void h;
  // second instance over a recording surface — channels are module-private
  const surface = {
    view: { createBubble: () => ({ webContents: { loadFile: async () => {}, send: () => {}, on: () => {} }, setBounds: () => {}, getBounds: () => null }) },
    ipc: { on: (ch) => seen.push(ch) },
  };
  const win = {
    contentView: { addChildView: () => {}, removeChildView: () => {} },
    getContentBounds: () => ({ width: 100, height: 100 }),
    isFocused: () => true,
  };
  new StatusBubble({ surface, win }); // eslint-disable-line no-new
  assert.deepEqual(seen.sort(), ['status-bubble:fit', 'status-bubble:input'], 'exactly the two module-private channels');
});

// ---- 3. source-scan pins (comments may name APIs; code may not) ----

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

test('source-scan: no detached/child BrowserWindow anywhere in the module', () => {
  const code = stripComments(modSrc);
  assert.equal(/new\s+BrowserWindow/.test(code), false, 'Wayland forbids positioned child windows (the ext-popup lesson) — in-window overlay only');
  assert.equal(/createBubble\(/.test(code), true, 'the view comes from the surface view factory');
});

test('source-scan: pass-through is the relay+mirror — sendInputEvent present, no per-view ignore API reliance', () => {
  const code = stripComments(modSrc);
  assert.equal(/sendInputEvent/.test(code), true, 'the mirror re-dispatches window-routed input onto the page (E45 has no setIgnoreMouseEvents on views — probed)');
  assert.equal(/status-bubble:input/.test(code), true, 'the relay channel is consumed');
  assert.equal(/mouseWheel/.test(code), true, 'wheel passes through too');
  assert.equal(/mouseMove.*mouseDown|mirrorMoveBefore/.test(code), true, 'move-before-press sequencing (probe finding: an inert press without it)');
});

test('source-scan: the bubble view is never focused (never interactive, never steals focus)', () => {
  const code = stripComments(modSrc);
  assert.equal(/\.(focus)\(\)/.test(code), false, 'no focus() call in the module — the page keeps its input');
});

test('source-scan: hide contract wiring — blur, tab-switch, navigation, held', () => {
  const mainCode = stripComments(mainSrc);
  assert.equal(/on\('blur', \(\) => statusBubble\.hide/.test(mainCode), true, 'window blur hides');
  assert.equal(/statusBubble\.hide\(\{ reason: 'tab-switch' \}\)/.test(mainCode), true, 'tab switch hides');
  assert.equal(/tabs\.onNavStart = \(tabId\) => statusBubble\.navStarted/.test(mainCode), true, 'navigation-start hides');
  assert.equal(/tabs\.onHeldChanged = \(held\) => statusBubble\.heldChanged/.test(mainCode), true, 'held flip hides');
  assert.equal(/tabId === tabs\.activeId\) statusBubble\.targetUrl/.test(mainCode), true, 'show source gated on the ACTIVE tab');
  assert.equal(/globalThis\.__terrariumStatusBubble/.test(mainCode), true, 'test hook present (smoke seam)');
  const tabsCode = stripComments(tabsSrc);
  assert.equal(/'update-target-url'/.test(tabsCode), true, 'the probed main-process source event is wired per tab');
  assert.equal(/'did-start-navigation'/.test(tabsCode), true, 'navigation-start hook wired per tab');
  assert.equal(/onHeldChanged\)\s*\{\s*try\s*\{\s*this\.onHeldChanged\(held\)/.test(tabsCode), true, 'syncShield reports the held flip');
});

test('source-scan: surface factory — createBubble is pane-family (sandboxed, isolated, transparent, own partition)', () => {
  const code = stripComments(surfaceSrc);
  assert.equal(/createBubble\(preloadPath\)/.test(code), true, 'factory exists');
  const m = code.match(/createBubble\(preloadPath\) \{[\s\S]*?\n    \},/);
  assert.ok(m, 'createBubble body located');
  const body = m[0];
  assert.equal(/sandbox: true/.test(body), true, 'sandboxed');
  assert.equal(/contextIsolation: true/.test(body), true, 'isolated');
  assert.equal(/nodeIntegration: false/.test(body), true, 'no node in the bubble');
  assert.equal(/partition: 'status-bubble'/.test(body), true, 'isolated non-persistent partition');
  assert.equal(/setBackgroundColor\('#00000000'\)/.test(body), true, 'transparent view background (documented BaseWindow requirement)');
});

test('source-scan: the relay preload exposes NOTHING to the bubble page', () => {
  const code = stripComments(preloadSrc);
  assert.equal(/contextBridge/.test(code), false, 'no contextBridge — the bubble page gets no API');
  assert.equal(/ipcRenderer\.send\('status-bubble:input'/.test(code), true, 'input relay present');
  assert.equal(/mousemove[\s\S]*mousedown[\s\S]*mouseup[\s\S]*wheel/s.test(code), true, 'all four input types relayed');
  assert.equal(/status-bubble:url/.test(code), true, 'URL paint channel consumed');
  assert.equal(/status-bubble:fit/.test(code), true, 'fit report channel sent');
});

test('source-scan: bubble.html is the dark translucent bottom-left look of record', () => {
  assert.equal(/rgba\(32, ?33, ?36,\s*0\.9\d?\)/.test(htmlSrc), true, 'dark translucent fill (the operator screenshot)');
  assert.equal(/text-overflow:\s*ellipsis/.test(htmlSrc), true, 'long URLs ellipsize');
  assert.equal(/white-space:\s*nowrap/.test(htmlSrc), true, 'single line');
  assert.equal(/#e8eaed/.test(htmlSrc), true, 'light text');
});

test('source-scan: no hover events — the log carries only status_bubble_error', () => {
  const code = stripComments(modSrc);
  assert.equal(/emit\('status_bubble_error'/.test(code), true, 'failure hygiene (pane.cjs family convention)');
  const events = [...code.matchAll(/emit\('([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(events)], ['status_bubble_error'], 'no custody/trajectory events — Chrome logs nothing for hover either');
});
