// Regression test: tab-strip overflow slice (2026-12-11) + constant-width
// slice (2026-12-28). Source-scan discipline (same style as
// electron-env/seam): index.html + renderer.js are chrome UI evaluated only
// inside Electron, so the contract is pinned textually — the CSS rules that
// keep the strip usable under tab pressure, and the renderer wiring that
// makes it scroll:
//   - pin (custody 📌 use) hidden on inactive tabs, hover-revealed there,
//     always visible on the active tab — and the reveal changes NO geometry
//     (constant-tab-width slice: hover-grow deleted, width is one uniform
//     --tab-w from (tab count, strip width), post-change clicks guarded);
//   - negotiation controls (⬅ grab / ⮕ release) and × close are NEVER
//     hidden — no display:none rule may target them;
//   - strip scrolls horizontally (hidden scrollbar, wheel converted),
//     edge fades wired in DOM + refreshed on scroll/resize/render;
//   - active-tab reveal fires on an actual tab switch only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const chromeDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'chrome');
const html = fs.readFileSync(path.join(chromeDir, 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(chromeDir, 'renderer.js'), 'utf8');

test('pin hover-reveal: hidden on inactive tabs, hover-revealed there, kept on the active tab', () => {
  assert.match(html, /\.tab:not\(\.active\) \.ctl\.use \{ display: none; \}/,
    'inactive tabs hide the pin');
  assert.match(html, /\.tab:not\(\.active\):hover \.ctl\.use \{ display: flex; \}/,
    'hover reveals the pin on inactive tabs');
});

test('no hover growth; post-resize interaction guard kills tab pointer events', () => {
  // constant-tab-width slice (2026-12-28): the hover-grow rule is GONE —
  // hover reveals the pin but must not move a tab's bounds (width changes
  // shift × buttons under a stationary cursor). In its place, the guard
  // rule: for RESIZE_GUARD_MS after any actual width change all tab
  // surfaces are pointer-dead (activation, ×, ⬅/⮕/📌, drag engagement).
  assert.doesNotMatch(html, /\.tab:not\(\.active\):hover \{ min-width: 96px; \}/,
    'hover-grow rule must stay deleted');
  assert.match(html, /#tabs\.resize-guard \.tab \{ pointer-events: none; \}/,
    'the post-resize pointer guard');
});

test('negotiation controls and close are never display:none targets', () => {
  // The pin hides; grab/release/close must not — ever. Scan every CSS rule
  // carrying display:none and forbid the always-visible selectors in it.
  // Comments stripped first (both to not treat them as rules and because
  // the pin rule's own doc-comment names the buttons it must NOT hide).
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = css.match(/[^{}]+\{[^}]*\}/g) || [];
  const hiding = rules.filter((r) => /display:\s*none/.test(r));
  assert.ok(hiding.length > 0, 'sanity: some display:none rules exist to scan');
  for (const rule of hiding) {
    assert.ok(!/(grab|release|\.x[\s,{:])/.test(rule),
      'always-visible control targeted by display:none: ' + rule.trim());
  }
});

test('constant width: every tab sizes from the --tab-w var, no content-based sizing left', () => {
  // constant-tab-width slice (2026-12-28): width is one uniform var set by
  // the renderer from (tab count, strip width) — never title content or
  // custody state. The old content basis (flex 0 1 auto), the 220px
  // max-width, and BOTH min-width rules (64px at rest, 96px for
  // control-bearing states) are deleted — the title span ellipsizes
  // instead, and hold/release flips cannot move a tab's bounds.
  assert.match(html, /width: var\(--tab-w, 96px\);/,
    'width rides the --tab-w custom property (96px first-paint fallback)');
  assert.match(html, /flex: 0 0 var\(--tab-w, 96px\);/,
    'no flex-shrink: geometry cannot be redistributed between tabs');
  assert.doesNotMatch(html, /min-width: 64px;/, 'rest min-width deleted');
  assert.doesNotMatch(
    html,
    /\.tab\.active, \.tab\.agent-held, \.tab\.op-held, \.tab\.queued-ask \{ min-width: 96px; \}/,
    'control-bearing state min-width rule deleted'
  );
});

test('renderer: constant-width constants, pure helper, memoized apply + guard', () => {
  assert.match(renderer, /const TAB_W_MIN = 96;/);
  assert.match(renderer, /const TAB_W_MAX = 220;/);
  assert.match(renderer, /const TAB_GAP = 2;/);
  assert.match(renderer, /const RESIZE_GUARD_MS = 500;/,
    'guard window: reaction latency + in-flight click (pinned)');
  assert.match(renderer, /function computeTabWidth\(n, avail\)/,
    'pure width helper');
  assert.match(renderer, /function applyTabWidth\(\)/);
  assert.match(renderer, /function engageResizeGuard\(\)/);
  // the memo: (n, clientWidth) key — state pushes recompute at the same key
  // and no-op, so title/custody/loading changes cannot move W
  assert.match(renderer, /const avail = tabsEl\.clientWidth;\s*\n\s*const key = state\.tabs\.length \+ '\|' \+ avail;/,
    'memo key is (tab count, strip width) only');
  assert.match(renderer, /if \(key === tabWidthKey\) return;/, 'same-geometry recomputes stop at the memo');
  assert.match(renderer, /if \(w === tabW\) return;/, 'same-W recomputes do nothing (no guard)');
  // an ACTUAL W change is the only guard trigger — and never the first
  // application (nothing was settled to move under the cursor at boot)
  assert.match(renderer, /const firstApplication = tabW === null;/,
    'first application is distinguished from a change');
  assert.match(renderer, /tabsEl\.style\.setProperty\('--tab-w', w \+ 'px'\);/,
    'a width change sets the var');
  assert.match(renderer, /if \(!firstApplication\) engageResizeGuard\(\);/,
    '...and engages the guard, except at boot (first application)');
  // restart-safe timer
  assert.match(renderer, /if \(resizeGuardTimer\) clearTimeout\(resizeGuardTimer\);/,
    'continuous resizes restart the guard window');
});

test('renderer: recompute triggers — render() first line + debounced resize listener', () => {
  // create/close rides render(); resizes are debounced; NOTHING else
  // recomputes W.
  assert.match(renderer, /function render\(\) \{\s*\n\s*applyTabWidth\(\);/,
    'render() recomputes the width at the very top');
  assert.match(renderer, /applyTabWidth\(\);\s*\n\s*updateFades\(\);\s*\n\s*\}, 150\);/,
    'resize is debounced 150ms and refreshes widths + fades together');
  assert.doesNotMatch(renderer, /addEventListener\('resize', updateFades\)/,
    'the old bare resize wiring is gone (replaced by the debounced one)');
});

test('strip scrolls: overflow-x with hidden scrollbar, fades in DOM and CSS', () => {
  assert.match(html, /#tabs \{[^}]*overflow-x:\s*auto/, 'strip is the scroll container');
  assert.match(html, /scrollbar-width:\s*none/, 'no scrollbar in a 38px strip');
  assert.match(html, /<div id="fade-l"><\/div>/);
  assert.match(html, /<div id="fade-r"><\/div>/);
  assert.match(html, /#fade-l\.on, #fade-r\.on \{ opacity: 1; \}/, 'fades toggle via .on');
});

test('renderer: wheel→horizontal conversion and fade refresh wiring', () => {
  assert.match(renderer, /getElementById\('fade-l'\)/, 'fade elements referenced');
  assert.match(renderer, /function updateFades\(\)/);
  assert.match(renderer, /addEventListener\('scroll', updateFades/);
  assert.match(renderer, /resizeDebounce = setTimeout\(\(\) => \{[^}]*applyTabWidth\(\);\s*\n\s*updateFades\(\)/,
    'resize must refresh fades (scrollWidth/clientWidth change without a scroll) — via the debounced constant-width wiring');
  assert.match(renderer, /addEventListener\('wheel'/, 'plain wheel converted to horizontal');
  assert.match(renderer, /updateFades\(\);\s*\n\}/, 'render() ends with a fade refresh');
});

test('renderer: active-tab reveal happens on an actual switch, not every state push', () => {
  assert.match(renderer, /active\.id !== lastActiveId/,
    'reveal guarded by a lastActiveId change');
  assert.match(renderer, /scrollIntoView\(\{ block: 'nearest', inline: 'nearest' \}\)/,
    'minimal nudge only');
});

test('chrome: active tab carries the elevation accent (operator ask 2026-12-29)', () => {
  assert.match(html,
    /\.tab\.active \{[^}]*box-shadow: 0 -1px 0 var\(--line\) inset, 0 1px 4px rgba\(34, 39, 46, 0\.32\)/,
    'active = white + inset hairline + crisp drop shadow (lighter than .dragging 16px)');
});
