// Regression test: tab-strip overflow slice (2026-12-11). Source-scan
// discipline (same style as electron-env/seam): index.html + renderer.js
// are chrome UI evaluated only inside Electron, so the contract is pinned
// textually — the CSS rules that keep the strip usable under tab pressure,
// and the renderer wiring that makes it scroll:
//   - pin (custody 📌 use) hidden on inactive tabs, hover-revealed there,
//     always visible on the active tab; the hovered tab grows so the
//     revealed button keeps a real hit target;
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

test('hover grows the inactive tab so the revealed pin has a real hit target', () => {
  assert.match(html, /\.tab:not\(\.active\):hover \{ min-width: 96px; \}/);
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

test('state-scoped min-widths: 64px at rest, 96px control-bearing (incl. active tab)', () => {
  assert.match(html, /min-width: 64px;/, 'rest min-width = favicon + close');
  assert.match(
    html,
    /\.tab\.active, \.tab\.agent-held, \.tab\.op-held, \.tab\.queued-ask \{ min-width: 96px; \}/,
    'control-bearing states reserve ctl + close + favicon room'
  );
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
  assert.match(renderer, /addEventListener\('resize', updateFades/,
    'resize must refresh fades (scrollWidth/clientWidth change without a scroll)');
  assert.match(renderer, /addEventListener\('wheel'/, 'plain wheel converted to horizontal');
  assert.match(renderer, /updateFades\(\);\s*\n\}/, 'render() ends with a fade refresh');
});

test('renderer: active-tab reveal happens on an actual switch, not every state push', () => {
  assert.match(renderer, /active\.id !== lastActiveId/,
    'reveal guarded by a lastActiveId change');
  assert.match(renderer, /scrollIntoView\(\{ block: 'nearest', inline: 'nearest' \}\)/,
    'minimal nudge only');
});
