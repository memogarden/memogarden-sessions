// fetch verb pins (agent-surface slice #4): the emergent asset-reader
// trick (navigate to a .js and read it as page text) as a designed verb.
// Page-context fetch via executeJavaScript — cookies ride along, CORS
// applies, body capped with an honest truncation flag. DISPATCH-gated
// (bridge.cjs route + daemon DISPATCH_VERBS — the daemon side is
// pytest-pinned; these pins cover the tabs.fetchPage JS shape and the
// result envelope).
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const { Tabs } = require('../src/tabs.cjs');

function newTabs() {
  return new Tabs({
    win: { on() {} },
    surface: {},
    log: { emit() {} },
    sessionName: 'scratch',
    machine: 'testmach',
    downloadsDir: '/tmp/d',
  });
}

function stubTab(tabs, { id = 1, url = 'https://app.example/', pageResult } = {}) {
  const scripts = [];
  const wc = {
    id: 900 + id,
    getURL: () => url,
    executeJavaScript: async (js) => { scripts.push(js); return pageResult; },
  };
  tabs.views.set(id, { id, view: { webContents: wc }, title: 'Example', loading: false, pendingVisit: null });
  tabs.activeId = id;
  return { scripts, tab: tabs.views.get(id) };
}


test('fetchPage runs the fetch in the page origin with credentials, caps the body', async () => {
  const tabs = newTabs();
  const page = { status: 200, ok: true, contentType: 'application/javascript',
    body: 'const a=1;', total: 10, url: 'https://app.example/assets/x.js' };
  const { scripts } = stubTab(tabs, { pageResult: page });
  const res = await tabs.fetchPage(1, 'https://app.example/assets/x.js');
  assert.equal(scripts.length, 1);
  assert.match(scripts[0], /await fetch\("https:\/\/app\.example\/assets\/x\.js"/);
  assert.match(scripts[0], /credentials: 'include'/);
  assert.match(scripts[0], /text\.slice\(0, 100000\)/, 'default cap 100k');
  // the envelope wraps the page result with honest truncation facts
  assert.equal(res.status, 200);
  assert.equal(res.body, 'const a=1;');
  assert.equal(res.bytes, 10);
  assert.equal(res.total, 10);
  assert.equal(res.truncated, false);
  assert.equal(res.contentType, 'application/javascript');
  assert.equal(res.url, 'https://app.example/assets/x.js');
});


test('fetchPage truncation flag is honest when the page body exceeds the cap', async () => {
  const tabs = newTabs();
  const page = { status: 200, ok: true, contentType: 'text/plain',
    body: 'x'.repeat(500), total: 90000, url: 'https://app.example/big' };
  const { scripts } = stubTab(tabs, { pageResult: page });
  const res = await tabs.fetchPage(1, 'https://app.example/big', 500);
  assert.match(scripts[0], /text\.slice\(0, 500\)/);
  assert.equal(res.body.length, 500);
  assert.equal(res.bytes, 500);
  assert.equal(res.total, 90000);
  assert.equal(res.truncated, true);
});


test('fetchPage clamps max_bytes to the hard cap and rejects non-positive values', async () => {
  const tabs = newTabs();
  const page = { status: 200, ok: true, contentType: 'text/plain', body: 'a', total: 1, url: 'u' };
  const { scripts } = stubTab(tabs, { pageResult: page });
  await tabs.fetchPage(1, 'https://x/', 999999999);
  assert.match(scripts[0], /text\.slice\(0, 1000000\)/, 'hard cap 1M');
  await assert.rejects(() => tabs.fetchPage(1, 'https://x/', 0), /max_bytes/);
  await assert.rejects(() => tabs.fetchPage(1, 'https://x/', -5), /max_bytes/);
  await assert.rejects(() => tabs.fetchPage(1, 'https://x/', 'NaN!'), /max_bytes/);
  assert.equal(scripts.length, 1, 'invalid max_bytes never reaches the page');
});


test('fetchPage errors honestly on unknown tab and empty url', async () => {
  const tabs = newTabs();
  await assert.rejects(() => tabs.fetchPage(999, 'https://x/'), /no such tab 999/);
  const { scripts } = stubTab(tabs, { pageResult: { status: 200, ok: true, body: '', total: 0, url: '' } });
  await assert.rejects(() => tabs.fetchPage(1, ''), /fetch needs a url/);
  await assert.rejects(() => tabs.fetchPage(1, '   '), /fetch needs a url/);
  assert.equal(scripts.length, 0, 'empty url never reaches the page');
});
