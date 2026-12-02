import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Tabs } = require('../src/tabs.cjs');

function runScroll(selector, opts, el) {
  const js = Tabs.buildScrollJs(selector, opts);
  const sandbox = {
    document: {
      title: 'WhatsApp',
      scrollingElement: el,
      documentElement: el,
      querySelector: (s) => (s === '#pane-side' ? el : null),
      querySelectorAll: () => [],
    },
    location: { href: 'https://web.whatsapp.com/' },
  };
  return JSON.parse(JSON.stringify(vm.runInNewContext(js, sandbox)));
}

test('buildScrollJs sets scrollTop when top is given', () => {
  const el = { scrollTop: 0, scrollHeight: 30000, clientHeight: 800 };
  const res = runScroll('#pane-side', { top: 1200 }, el);
  assert.deepEqual(res, {
    ok: true,
    scrollTop: 1200,
    scrollHeight: 30000,
    clientHeight: 800,
  });
});

test('buildScrollJs increments scrollTop when by is given', () => {
  const el = { scrollTop: 500, scrollHeight: 30000, clientHeight: 800 };
  const res = runScroll('#pane-side', { by: 640 }, el);
  assert.equal(res.ok, true);
  assert.equal(res.scrollTop, 1140);
});

test('buildScrollJs defaults to document.scrollingElement when selector omitted', () => {
  const el = { scrollTop: 10, scrollHeight: 5000, clientHeight: 700 };
  const res = runScroll(null, { by: 200 }, el);
  assert.equal(res.ok, true);
  assert.equal(res.scrollTop, 210);
});

test('buildScrollJs returns structured miss payload when selector does not match', () => {
  const el = { scrollTop: 0, scrollHeight: 100, clientHeight: 100 };
  const res = runScroll('#missing', { top: 100 }, el);
  assert.equal(res.ok, false);
  assert.match(res.error || '', /#missing/);
});
