// query verb (issue #2): bounds + escaping of the generated page-JS —
// the DOM execution itself is covered by the smoke run; these pin the
// CONTRACT of Tabs.buildQueryJs (limits, attr slicing, selector escaping)
// in plain node (no electron needed).
import { test } from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const { Tabs } = require('../src/tabs.cjs');

test('default bounds: limit 50, default attrs', () => {
  const js = Tabs.buildQueryJs('[data-id]');
  assert.match(js, /const lim = 50;/);
  assert.match(js, /"data-id","id","role","aria-label"/);
  assert.match(js, /const wantHtml = false;/);
});

test('limit clamps: 0/invalid -> 50, huge -> 500', () => {
  assert.match(Tabs.buildQueryJs('div', { limit: 0 }), /const lim = 50;/);
  assert.match(Tabs.buildQueryJs('div', { limit: -3 }), /const lim = 50;/);
  assert.match(Tabs.buildQueryJs('div', { limit: 'x' }), /const lim = 50;/);
  assert.match(Tabs.buildQueryJs('div', { limit: 9999 }), /const lim = 500;/);
});

test('custom attrs: embedded verbatim, sliced to 16, junk dropped', () => {
  const many = Array.from({ length: 20 }, (_, i) => 'a' + i);
  const js = Tabs.buildQueryJs('div', { attrs: many });
  for (const a of many.slice(0, 16)) assert.ok(js.includes('"' + a + '"'), a);
  assert.ok(!js.includes('"a16"'));
  const filtered = Tabs.buildQueryJs('div', { attrs: ['ok', '', 'x'.repeat(200)] });
  assert.match(filtered, /"ok"/);
  assert.ok(!filtered.includes('"xxxxxxxxxx')); // >128-char name dropped
});

test('selector is JSON-escaped (quotes/backslashes survive)', () => {
  const js = Tabs.buildQueryJs('div[aria-label="weird \\"quote\\"] i');
  assert.ok(js.includes(JSON.stringify('div[aria-label="weird \\"quote\\"] i')));
});

test('html flag rides through', () => {
  assert.match(Tabs.buildQueryJs('div', { html: true }), /const wantHtml = true;/);
});
