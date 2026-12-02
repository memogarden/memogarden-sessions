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

test('buildScrollJs dispatches a scroll event for virtualized listeners in hidden windows', () => {
  const events = [];
  const el = {
    scrollTop: 0,
    scrollHeight: 30000,
    clientHeight: 800,
    dispatchEvent(ev) { events.push(ev.type); },
  };
  const js = Tabs.buildScrollJs('#pane-side', { top: 900 });
  const sandbox = {
    Event: class FakeEvent { constructor(type) { this.type = type; } },
    document: {
      title: 'WhatsApp',
      scrollingElement: el,
      documentElement: el,
      querySelector: () => el,
      querySelectorAll: () => [],
    },
    location: { href: 'https://web.whatsapp.com/' },
  };
  const res = JSON.parse(JSON.stringify(vm.runInNewContext(js, sandbox)));
  assert.equal(res.scrollTop, 900);
  assert.deepEqual(events, ['scroll']);
});

test('buildScrollJs returns structured miss payload when selector does not match', () => {
  const el = { scrollTop: 0, scrollHeight: 100, clientHeight: 100 };
  const res = runScroll('#missing', { top: 100 }, el);
  assert.equal(res.ok, false);
  assert.match(res.error || '', /#missing/);
});

test('Tabs.scroll awaits animation frame settle after mutating scrollTop', async () => {
  const scripts = [];
  const win = { on() {}, webContents: { send() {} } };
  const tabs = new Tabs({
    win,
    surface: {},
    log: { emit() {} },
    sessionName: 'whatsapp',
    machine: 'test',
    downloadsDir: '/tmp/d',
    backgroundOpen: true,
  });
  tabs.views.set(1, {
    id: 1,
    view: {
      webContents: {
        async executeJavaScript(js) {
          scripts.push(js);
          if (scripts.length === 1) {
            return { ok: true, scrollTop: 500, scrollHeight: 30000, clientHeight: 600 };
          }
          return true;
        },
      },
    },
  });
  const res = await tabs.scroll(1, '#pane-side', { by: 500 });
  assert.equal(res.ok, true);
  assert.equal(scripts.length, 2);
  assert.match(scripts[1], /requestAnimationFrame/);
});

test('Tabs.promoteOnscreen swaps offscreen background views to onscreen preserving tab id', () => {
  const createdOpts = [];
  const closed = [];
  const makeView = () => ({
    setBounds() {},
    webContents: {
      on() {},
      setWindowOpenHandler() {},
      loadURL: async () => {},
      getURL: () => 'https://web.whatsapp.com/',
      close: () => closed.push(true),
      navigationHistory: {
        getAllEntries: () => [{ url: 'https://web.whatsapp.com/', title: 'WhatsApp' }],
        getActiveIndex: () => 0,
        restore: async () => {},
      },
    },
  });
  const win = {
    on() {},
    getContentSize: () => [1280, 860],
    getContentBounds: () => ({ width: 1280, height: 860 }),
    setTitle() {},
    webContents: { send() {} },
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const tabs = new Tabs({
    win,
    surface: {
      view: {
        create(partition, opts) {
          createdOpts.push({ partition, opts });
          return makeView();
        },
      },
      app: { quit() {} },
    },
    log: { emit() {} },
    sessionName: 'whatsapp',
    machine: 'test',
    downloadsDir: '/tmp/d',
    backgroundOpen: true,
  });
  const id = tabs.create('https://web.whatsapp.com/');
  assert.equal(createdOpts[0].opts.offscreen, true);
  assert.equal(tabs.views.get(id).offscreen, true);

  tabs.promoteOnscreen();
  assert.equal(closed.length, 1);
  assert.equal(createdOpts[1].opts.offscreen, false);
  assert.equal(tabs.views.get(id).offscreen, false);
  assert.equal(tabs.activeId, id);
});
