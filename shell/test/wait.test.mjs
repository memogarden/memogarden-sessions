// wait_for verb (issue #4): contract of Tabs.buildWaitJs — timeout clamps,
// needle escaping/truncation, quiet caps, unknown kinds throw. The DOM
// execution is covered by live verification.
import { test } from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const { Tabs } = require('../src/tabs.cjs');

test('timeout clamps: default 20, cap 60, junk -> 20', () => {
  assert.match(Tabs.buildWaitJs('text', 'x'), /t0 \+ 20000/);
  assert.match(Tabs.buildWaitJs('text', 'x', 5), /t0 \+ 5000/);
  assert.match(Tabs.buildWaitJs('text', 'x', 999), /t0 \+ 60000/);
  assert.match(Tabs.buildWaitJs('text', 'x', 'junk'), /t0 \+ 20000/);
});

test('text needle: JSON-escaped, truncated to 500 chars', () => {
  const js = Tabs.buildWaitJs('text', 'needle "with \\"quotes\\""');
  assert.ok(js.includes(JSON.stringify('needle "with \\"quotes\\""')));
  const long = Tabs.buildWaitJs('text', 'x'.repeat(900));
  assert.ok(!long.includes('x'.repeat(501)));
});

test('text-gone negates the includes', () => {
  assert.match(Tabs.buildWaitJs('text-gone', 'x'), /=== false/);
  assert.match(Tabs.buildWaitJs('text', 'x'), /=== true/);
});

test('selector branch: querySelector + invalid-capture', () => {
  const js = Tabs.buildWaitJs('selector', '#late', 10);
  assert.match(js, /document\.querySelector\("#late"\)/);
  assert.match(js, /invalid:/);
});

test('quiet branch: MutationObserver, quiet value as ms, timeout cap', () => {
  const js = Tabs.buildWaitJs('quiet', 2, 10);
  assert.match(js, /MutationObserver/);
  assert.match(js, />= 2000/); // quiet seconds embedded as ms
  const capped = Tabs.buildWaitJs('quiet', 999, 999);
  assert.match(capped, /t0 \+ 60000/); // timeout cap holds in the quiet branch too
});

test('unknown kind throws', () => {
  assert.throws(() => Tabs.buildWaitJs('frobnicate', 'x'));
});
