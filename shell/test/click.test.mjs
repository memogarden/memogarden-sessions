// click verb (issue #28): contract of the real-input dispatch path —
// path choice (wantsReal), the CDP pointer sequence (CLICK_STEPS), and
// the generated page-JS (buildClickProbeJs) — plain node, no electron
// (the DOM execution itself is covered by the smoke run + live scratch
// checks against a pointer-gated page).
import { test } from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const { Tabs } = require('../src/tabs.cjs');

// ---- wantsReal: refs default real, selectors synthetic, opts.real wins

test('wantsReal: ref default real, selector default synthetic', () => {
  assert.equal(Tabs.wantsReal('e12'), true);
  assert.equal(Tabs.wantsReal('#row'), false);
  assert.equal(Tabs.wantsReal('div[tabindex="0"]:has(span[title="Chat"])'), false);
  assert.equal(Tabs.wantsReal(undefined), false);
  assert.equal(Tabs.wantsReal(null), false);
});

test('wantsReal: explicit opts.real overrides the ref/selector default', () => {
  assert.equal(Tabs.wantsReal('#row', { real: true }), true);
  // false is a DEFINED value — it must win over the ref default
  assert.equal(Tabs.wantsReal('e1', { real: false }), false);
});

// ---- CLICK_STEPS: the CDP params whose shape makes the click real

test('CLICK_STEPS: three steps, button left is present where it is load-bearing', () => {
  const steps = Tabs.CLICK_STEPS(120, 80);
  assert.equal(steps.length, 3);
  assert.deepEqual(steps.map((s) => s.type),
    ['mouseMoved', 'mousePressed', 'mouseReleased']);
  // button defaults to 'none' in the CDP protocol — omitting it yields
  // pointer events but NO click (the silent no-op this issue fixes)
  assert.equal(steps[1].button, 'left');
  assert.equal(steps[2].button, 'left');
  assert.equal(steps[1].clickCount, 1);
  assert.equal(steps[2].clickCount, 1);
  assert.equal(steps[1].buttons, 1); // left button down during press
  assert.equal(steps[2].buttons, 0); // up after release
  for (const s of steps) { assert.equal(s.x, 120); assert.equal(s.y, 80); }
});

// ---- SEND_STEPS: the unmapped-safe leg (sendInputEvent, press_key's pipeline)

test('SEND_STEPS: three steps mirroring CLICK_STEPS via sendInputEvent types', () => {
  const steps = Tabs.SEND_STEPS(120, 80);
  assert.equal(steps.length, 3);
  assert.deepEqual(steps.map((s) => s.type),
    ['mouseMove', 'mouseDown', 'mouseUp']);
  assert.equal(steps[1].button, 'left');
  assert.equal(steps[2].button, 'left');
  assert.equal(steps[1].clickCount, 1);
  assert.equal(steps[2].clickCount, 1);
  for (const s of steps) { assert.equal(s.x, 120); assert.equal(s.y, 80); }
});

// ---- input sentinel: delivery is measured, not assumed

test('input probe installs a trusted-only, once, capture pointerdown sentinel', () => {
  const js = Tabs.buildInputProbeJs();
  assert.match(js, /__mgInputProbe = null/);
  assert.match(js, /isTrusted/); // synthetic clicks must never light it
  assert.match(js, /once: true/);
  assert.match(js, /capture: true/);
});

test('probe wait grades delivery with a ±2px onTarget check', () => {
  const js = Tabs.buildProbeWaitJs(193, 212);
  assert.match(js, /delivered: false/); // sentinel never lit → honest miss
  assert.match(js, /onTarget/);
  assert.match(js, /Math\.abs\(probe\.x - 193\) <= 2/);
  assert.match(js, /Math\.abs\(probe\.y - 212\) <= 2/);
  assert.match(js, /500/); // poll deadline
});

// ---- buildClickProbeJs: the in-page resolve/scroll/rect probe

test('probe: selector is JSON-escaped (quotes/backslashes survive)', () => {
  const js = Tabs.buildClickProbeJs('div[aria-label="weird \\"quote\\"] i');
  assert.ok(js.includes(JSON.stringify('div[aria-label="weird \\"quote\\"] i')));
});

test('probe: miss path embeds the MISS_JS orientation payload', () => {
  const js = Tabs.buildClickProbeJs('#gone');
  assert.match(js, /MISS_JS|ok: false/);
  assert.match(js, /data-mg-ref/); // ref-vs-selector distinction rides along
});

test('probe: scrolls instantly (no smooth-scroll race with the rect read)', () => {
  const js = Tabs.buildClickProbeJs('#row');
  assert.match(js, /scrollIntoView\(\{ block: 'center', behavior: 'instant' \}\)/);
});

test('probe: zero-size guard returns a structured zeroSize payload', () => {
  const js = Tabs.buildClickProbeJs('#row');
  assert.match(js, /zeroSize: true/);
  assert.match(js, /zero-size rect/);
});

test('probe: success carries the rect the shell converts to CDP coords', () => {
  const js = Tabs.buildClickProbeJs('#row');
  assert.match(js, /getBoundingClientRect\(\)/);
  assert.match(js, /ok: true/);
  for (const f of ['x', 'y', 'width', 'height']) {
    assert.ok(js.includes(f + ': r.' + f), f);
  }
});
