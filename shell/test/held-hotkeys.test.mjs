// Held-tab hotkeys slice (2026-12-28): the fencing shield's blanket
// consume became a registry-driven gate. Two layers pinned here:
// 1. shieldKeyDecision truth table (pure, direct assertions);
// 2. source-scan discipline (tabstrip.test.mjs style) for the wiring that
//    only runs inside Electron: tabs.cjs shield handler (resolve BEFORE
//    consume; allow = preventDefault + dispatch through the main.cjs
//    RUNNERS seam, issue #38; chip push gated on indicate, so autoRepeat
//    suppresses it), the chrome preload channel whitelist, the chip
//    element + timer + no-focus-steal in the chrome UI, and main.cjs
//    operator 'navigate' intercept before the tabs.handle fallthrough.
// keymap.cjs purity (no electron) is also pinned — the whole gate table
// must stay testable in plain node.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { shieldKeyDecision } = require('../src/keymap.cjs');

const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const keymapSrc = fs.readFileSync(path.join(srcDir, 'keymap.cjs'), 'utf8');
const tabsSrc = fs.readFileSync(path.join(srcDir, 'tabs.cjs'), 'utf8');
const mainSrc = fs.readFileSync(path.join(srcDir, 'main.cjs'), 'utf8');
const preloadSrc = fs.readFileSync(path.join(srcDir, 'chrome-preload.cjs'), 'utf8');
const html = fs.readFileSync(path.join(srcDir, 'chrome', 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(srcDir, 'chrome', 'renderer.js'), 'utf8');

// ---- 1. shieldKeyDecision truth table ----

const down = (over = {}) => ({ type: 'keyDown', key: 'w', ctrl: true, isAutoRepeat: false, ...over });

test('shieldKeyDecision truth table', () => {
  // keyUp always consumed, never indicated (decisions act on keyDown only)
  assert.deepEqual(shieldKeyDecision({ type: 'keyUp', key: 'w', ctrl: true }, 'close_tab'),
    { verdict: 'consume', indicate: false });
  assert.deepEqual(shieldKeyDecision({ type: 'keyUp', key: 't', ctrl: true }, 'new_tab'),
    { verdict: 'consume', indicate: false });
  assert.deepEqual(shieldKeyDecision({ type: 'keyUp', key: 'q' }, null),
    { verdict: 'consume', indicate: false });
  // keyDown + no action (unknown / unbound / extension-command accelerator)
  // → consumed SILENTLY (fail-safe fence, noted limitation)
  assert.deepEqual(shieldKeyDecision(down()), { verdict: 'consume', indicate: false });
  assert.deepEqual(shieldKeyDecision(down({ key: 'x', shift: true }), null),
    { verdict: 'consume', indicate: false });
  // keyDown + allow → DISPATCH (the glue consumes the key and invokes the
  // action's runner via the main.cjs seam — issue #38 fix; the accelerator
  // path is unreachable behind held.html's DOM guard)
  assert.deepEqual(shieldKeyDecision(down({ key: 't' }), 'new_tab'), { verdict: 'dispatch', indicate: false });
  assert.deepEqual(shieldKeyDecision(down({ key: 'f', ctrl: true }), 'find'), { verdict: 'dispatch', indicate: false });
  assert.deepEqual(shieldKeyDecision(down({ key: 'f', ctrl: true, isAutoRepeat: true }), 'find'),
    { verdict: 'dispatch', indicate: false }, 'autoRepeat does not turn an allow into a consume');
  // keyDown + block → consume + indicate…
  assert.deepEqual(shieldKeyDecision(down({ key: 'w' }), 'close_tab'), { verdict: 'consume', indicate: true });
  assert.deepEqual(shieldKeyDecision(down({ key: 'r', ctrl: true }), 'reload'), { verdict: 'consume', indicate: true });
  // …unless isAutoRepeat (a held key would spam the chip)
  assert.deepEqual(shieldKeyDecision(down({ key: 'w', isAutoRepeat: true }), 'close_tab'),
    { verdict: 'consume', indicate: false });
  // fail-safe: an action missing from the policy is blocked
  assert.deepEqual(shieldKeyDecision(down(), 'some_future_action'), { verdict: 'consume', indicate: true });
});

// ---- 2. source-scan pins (Electron-only wiring) ----

test('purity: keymap.cjs never imports electron (the gate table must stay plain-node testable)', () => {
  assert.doesNotMatch(keymapSrc, /require\(\s*['"]electron['"]\s*\)/);
});

test('tabs.cjs: the shield handler resolves the keymap BEFORE consuming (no unconditional blanket preventDefault)', () => {
  // comments stripped first (tabstrip-scanner lesson: the handler's own
  // doc-comment names preventDefault in its rationale)
  const region = tabsSrc.slice(tabsSrc.indexOf('syncShield() {'), tabsSrc.indexOf('list() {'))
    .replace(/\/\/[^\n]*/g, '');
  assert.ok(region.includes('before-input-event'), 'shield before-input-event handler present');
  const resolveAt = region.indexOf('keymap.resolveKeymapMatch(this.keymapMap, input)');
  const preventAt = region.indexOf('preventDefault');
  assert.ok(resolveAt >= 0, 'handler resolves against the effective keymap map');
  assert.ok(preventAt > resolveAt, 'resolution happens BEFORE the first preventDefault');
  // allow = preventDefault + dispatch (issue #38 fix) — the glue consumes
  // the key FIRST, then invokes the action's own runner through the seam
  assert.match(region, /decision\.verdict === 'dispatch'/);
  const dispatchCallAt = region.indexOf('this.shieldDispatch(match.action)');
  assert.ok(dispatchCallAt > preventAt, 'the allow leg consumes BEFORE invoking the runner');
  assert.match(region, /if \(this\.shieldDispatch\) this\.shieldDispatch\(match\.action\);/,
    'the runner invocation is seam-guarded (a missing seam stays a dead key)');
  // chip push rides the indicate flag (autoRepeat suppression lives in the decision)
  const indicateAt = region.indexOf('decision.indicate');
  assert.ok(indicateAt > dispatchCallAt, 'pushHotkeyBlocked is gated on decision.indicate, after the dispatch branch');
  assert.match(region, /pushHotkeyBlocked\(\{[\s\S]*?action: match\.action/);
});

test('main.cjs: the shield dispatch seam hands allow-class actions to RUNNERS (defined after it closes over them)', () => {
  const seamAt = mainSrc.indexOf('tabs.shieldDispatch = (action) =>');
  assert.ok(seamAt >= 0, 'shieldDispatch seam present in main.cjs');
  const runnersAt = mainSrc.indexOf('const RUNNERS = {');
  assert.ok(seamAt > runnersAt, 'the seam is defined after RUNNERS (it closes over them)');
  assert.match(mainSrc, /const run = RUNNERS\[action\];/, 'the seam invokes the action\'s own runner');
  assert.match(mainSrc, /if \(run\) run\(\);/, 'a runner-less action stays a dead key (defensive lookup)');
});

test('tabs.cjs: the effective keymap arrives ONLY via the construction seam (no second loadKeymap)', () => {
  assert.match(tabsSrc, /this\.keymapMap = keymapMap \|\| null;/);
  // a real load call passes a path argument; the seam comment's bare
  // "loadKeymap()" mention must not trip this pin
  assert.doesNotMatch(tabsSrc, /loadKeymap\(\s*[^)]/, 'tabs.cjs must never load the keymap itself');
});

test('chrome-preload.cjs: chrome:hotkey-blocked is whitelisted for the renderer', () => {
  assert.match(preloadSrc, /hotkeyBlocked: \(cb\) => ipcRenderer\.on\('chrome:hotkey-blocked'/);
});

test('chip element: absolute pill, pointer-events none, aria-live polite, initial display none is chip-scoped', () => {
  assert.match(html, /<span id="hotkey-chip" aria-live="polite"><\/span>/);
  assert.match(html, /#hotkey-chip \{[^}]*position: absolute;/, 'the pill floats over the toolbar row');
  assert.match(html, /#hotkey-chip \{[^}]*pointer-events: none;/, 'never intercepts clicks');
  assert.match(html, /#hotkey-chip \{[^}]*display: none;/, 'hidden until a push arrives');
  // tabstrip-scanner parity: the chip's display:none must not leak onto the
  // always-visible negotiation controls (grab/release/close)
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const rule of css.match(/[^{}]+\{[^}]*\}/g) || []) {
    if (/display:\s*none/.test(rule)) {
      assert.ok(!/(grab|release|\.x[\s,{:])/.test(rule),
        'always-visible control targeted by display:none: ' + rule.trim());
    }
  }
});

test('renderer: chip subscription, pinned text shape, restarted timer, no focus steal', () => {
  assert.match(renderer, /window\.terrarium\.hotkeyBlocked\(/);
  assert.match(renderer, /is blocked while the agent holds this tab/,
    'text shape pinned by the slice note');
  assert.match(renderer, /chipEl\.style\.display = 'block';/, 'show overrides the CSS default');
  assert.match(renderer, /chipEl\.style\.display = 'none';/, 'hide rides inline style — no CSS rule involved');
  assert.match(renderer, /2600/, '~2.6s visibility');
  assert.match(renderer, /if \(chipTimer\) \{ clearTimeout\(chipTimer\); chipTimer = null; \}/,
    're-trigger restarts the timer (downloads flash pattern)');
  assert.doesNotMatch(renderer, /chipEl\.(focus|addEventListener\('(?:mousedown|click)'\))/,
    'the chip is pure announcement — it never takes focus or clicks');
});

test('main.cjs: operator navigate intercept sits BEFORE the tabs.handle fallthrough (bridge path untouched)', () => {
  const gateAt = mainSrc.indexOf("if (action === 'navigate') {");
  const fallthroughAt = mainSrc.indexOf('return tabs.handle(action, args || {});');
  assert.ok(gateAt >= 0, 'navigate gate present in chrome:invoke');
  assert.ok(fallthroughAt > gateAt, 'the gate intercepts before the tabs.handle fallthrough');
  assert.match(mainSrc, /blocked: 'agent-held'/, 'refusal payload shape');
  assert.match(mainSrc, /pushHotkeyBlocked\(\{ action: 'navigate', label: 'Navigation', binding: null \}\)/,
    'navigation-shaped chip text on the omnibox path');
});
