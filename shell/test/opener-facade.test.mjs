// Issue #33: window-open-born tabs — opener facade routing. The deny+create
// window-open path severs Chromium's window.opener; the shell restores the
// surface with a facade preload (opener-facade.preload.cjs) and a main-side
// router (Tabs.handleOpenerRelay). Plain-node tests: the routing logic and
// the generated delivery JS are pinned here the same way buildQueryJs/
// buildScrollJs are; the browser-side facade behavior is live-verified in a
// scratch session against shell/test/fixtures/opener-relay/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Tabs } = require('../src/tabs.cjs');

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const PRELOAD = path.join(SRC, 'opener-facade.preload.cjs');

// Fake WebContentsView whose webContents remembers what loaded/sent/executed.
function makeWc(url) {
  const wc = {
    currentUrl: url,
    scripts: [], // executeJavaScript expressions (delivery + state pushes land here as sends below)
    sends: [],
    openHandlers: [],
    loadURL: async (u) => { wc.currentUrl = u; },
    getURL: () => wc.currentUrl,
    executeJavaScript: async (js) => { wc.scripts.push(js); return { ok: true }; },
    send: (ch, s) => wc.sends.push([ch, s]),
    on() {},
    setWindowOpenHandler(fn) { wc.openHandlers.push(fn); },
    close() {},
    navigationHistory: {
      getAllEntries: () => [{ url: wc.currentUrl, title: '' }],
      getActiveIndex: () => 0,
      restore: async () => {},
    },
  };
  return wc;
}

// A Tabs instance over fakes, scroll.test.mjs style. Returns {tabs, wcs,
// createdOpts, focusCalls}. `background` boots like --mg-background.
function makeTabs(background = false) {
  const wcs = [];
  const createdOpts = [];
  const focusCalls = [];
  const makeView = () => {
    const wc = makeWc('about:blank');
    wcs.push(wc);
    return {
      setBounds() {},
      webContents: wc,
    };
  };
  const win = {
    on() {},
    getContentSize: () => [1280, 860],
    getContentBounds: () => ({ width: 1280, height: 860 }),
    setTitle() {},
    focus: () => focusCalls.push(true),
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
    sessionName: 'opener-test',
    machine: 'test',
    downloadsDir: '/tmp/d',
    backgroundOpen: background,
  });
  return { tabs, wcs, createdOpts, focusCalls, win };
}

/** Opener tab + a window-open-born child, wired the way the shell does. */
function openPair(tabs, wcs) {
  const openerId = tabs.create('https://opener.example/form');
  const handler = wcs[0].openHandlers[0];
  assert.ok(handler, 'window-open handler registered');
  handler({ url: 'https://child.example/relay?code=x' });
  const ids = [...tabs.views.keys()];
  assert.equal(ids.length, 2, 'window.open born a second tab');
  const childId = ids.find((i) => i !== openerId);
  return { openerId, childId };
}

test('window.open-born tabs are marked opener-born: facade preload on EVERY tab (#39), argv flag + openerId only on born', () => {
  const { tabs, wcs, createdOpts } = makeTabs();
  const openerId = tabs.create('https://opener.example/form');
  // #39: the preload loads on EVERY birth (the opener half is always-on);
  // the CHILD half's argv birth flag rides ONLY for opener-born tabs.
  assert.match(createdOpts[0].opts.preload, /opener-facade\.preload\.cjs$/, 'every tab: facade preload');
  assert.equal(createdOpts[0].opts.additionalArguments, undefined, 'normal tab: NO birth flag (child half off)');

  wcs[0].openHandlers[0]({ url: 'https://child.example/relay' });
  const childId = [...tabs.views.keys()].find((i) => i !== openerId);
  const born = tabs.views.get(childId);
  assert.equal(born.openerId, openerId, 'child records its opener');
  assert.match(createdOpts[1].opts.preload, /opener-facade\.preload\.cjs$/);
  assert.deepEqual(createdOpts[1].opts.additionalArguments, ['terrarium-opener-born=1']);
  assert.equal(tabs._openerBornCount, 1);

  tabs.close(childId);
  assert.equal(tabs.views.get(childId), undefined);
  assert.equal(tabs._openerBornCount, 0, 'count tracks closures');
});

test('promoteOnscreen re-creation preserves openerId (and the facade preload opts)', () => {
  const { tabs, wcs, createdOpts } = makeTabs(true);
  const openerId = tabs.create('https://opener.example/form');
  wcs[0].openHandlers[0]({ url: 'https://child.example/relay' });
  const childId = [...tabs.views.keys()].find((i) => i !== openerId);
  assert.equal(tabs.views.get(childId).offscreen, true);

  tabs.promoteOnscreen();
  assert.equal(createdOpts.length, 4, 'both tabs re-created onscreen');
  const again = tabs.views.get(childId);
  assert.ok(again, 'child tab id preserved');
  assert.equal(again.openerId, openerId, 'opener link survives the offscreen→onscreen swap');
  assert.equal(again.offscreen, false);
  assert.match(createdOpts[3].opts.preload, /opener-facade\.preload\.cjs$/);
});

test('checkTargetOrigin: *, exact match, / same-origin marker, mismatch, junk', () => {
  const child = 'https://child.example/relay';
  const childOrigin = new URL(child).origin;
  const openerOrigin = 'https://opener.example';
  assert.equal(Tabs.checkTargetOrigin('*', childOrigin, openerOrigin), true);
  assert.equal(Tabs.checkTargetOrigin('https://opener.example', childOrigin, openerOrigin), true);
  assert.equal(Tabs.checkTargetOrigin('https://other.example', childOrigin, openerOrigin), false);
  assert.equal(Tabs.checkTargetOrigin('https://opener.example.evil', childOrigin, openerOrigin), false);
  // '/' = same origin as the calling script (the child)
  const sameOrigin = 'https://child.example/other';
  assert.equal(Tabs.checkTargetOrigin('/', new URL(sameOrigin).origin, new URL(sameOrigin).origin), true);
  assert.equal(Tabs.checkTargetOrigin('/', childOrigin, openerOrigin), false);
  assert.equal(Tabs.checkTargetOrigin('not a url', childOrigin, openerOrigin), false);
});

test('buildOpenerDeliverJs: dispatches a MessageEvent carrying the payload + child origin', () => {
  const js = Tabs.buildOpenerDeliverJs(JSON.stringify({ code: 'C', n: 2 }), 'https://child.example');
  const events = [];
  const fakeWindow = { dispatchEvent: (ev) => events.push(ev) };
  new Function('window', 'MessageEvent', js)(fakeWindow, class MessageEvent {
    constructor(type, init) { Object.assign(this, init); this.type = type; }
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'message');
  assert.deepEqual(events[0].data, { code: 'C', n: 2 });
  assert.equal(events[0].origin, 'https://child.example', 'the CHILD origin is stamped, not the opener');
});

test('originOf: postMessage-style origin incl. the file:// literal', () => {
  assert.equal(Tabs.originOf('https://child.example/relay?code=x'), 'https://child.example');
  assert.equal(Tabs.originOf('file:///tmp/child.html'), 'file://', 'WHATWG would say "null"');
  assert.equal(Tabs.originOf('not a url'), null);
});

test('handleOpenerRelay: refuses non-opener-born and unknown senders', async () => {
  const { tabs, wcs } = makeTabs();
  tabs.create('https://opener.example/form');
  const stranger = makeWc('https://stranger.example/');
  assert.deepEqual(await tabs.handleOpenerRelay(stranger, { kind: 'focus' }),
    { ok: false, refused: 'not-opener-born' });
  assert.deepEqual(await tabs.handleOpenerRelay(wcs[0], { kind: 'focus' }),
    { ok: false, refused: 'not-opener-born' }, 'the opener itself is not opener-born');
  assert.deepEqual(await tabs.handleOpenerRelay(wcs[0], null), { ok: false, refused: 'not-opener-born' });
});

test('handleOpenerRelay post: delivers into the opener with the child origin', async () => {
  const { tabs, wcs } = makeTabs();
  const { openerId, childId } = openPair(tabs, wcs);
  const res = await tabs.handleOpenerRelay(wcs[1], { kind: 'post', message: { code: 'X' }, targetOrigin: '*' });
  assert.deepEqual(res, { ok: true, delivered: true });
  const openerWc = tabs.views.get(openerId).view.webContents;
  assert.equal(openerWc.scripts.length, 1);
  assert.match(openerWc.scripts[0], /window\.dispatchEvent\(new MessageEvent\('message'/);
  assert.match(openerWc.scripts[0], /JSON\.parse\("\{\\"code\\":\\"X\\"\}"\)/);
  assert.match(openerWc.scripts[0], /https:\/\/child\.example/);
  assert.equal(childId != null, true);
});

test('handleOpenerRelay post: exact targetOrigin enforced against the opener origin', async () => {
  const { tabs, wcs } = makeTabs();
  const { openerId } = openPair(tabs, wcs);
  const openerWc = tabs.views.get(openerId).view.webContents;
  const good = await tabs.handleOpenerRelay(wcs[1],
    { kind: 'post', message: { code: 'X' }, targetOrigin: 'https://opener.example' });
  assert.deepEqual(good, { ok: true, delivered: true });
  assert.equal(openerWc.scripts.length, 1);

  const bad = await tabs.handleOpenerRelay(wcs[1],
    { kind: 'post', message: { code: 'X' }, targetOrigin: 'https://evil.example' });
  assert.deepEqual(bad, { ok: true, delivered: false, reason: 'target-origin' });
  assert.equal(openerWc.scripts.length, 1, 'nothing delivered on mismatch');
});

test('handleOpenerRelay post: non-JSON-transportable payloads are dropped honestly', async () => {
  const { tabs, wcs } = makeTabs();
  openPair(tabs, wcs);
  const res = await tabs.handleOpenerRelay(wcs[1], { kind: 'post', message: 10n, targetOrigin: '*' });
  assert.deepEqual(res, { ok: true, delivered: false, reason: 'non-json' });
});

test('handleOpenerRelay post: opener gone reports opener-gone', async () => {
  const { tabs, wcs } = makeTabs();
  const { openerId, childId } = openPair(tabs, wcs);
  tabs.close(openerId);
  const res = await tabs.handleOpenerRelay(tabs.views.get(childId).view.webContents,
    { kind: 'post', message: { code: 'X' }, targetOrigin: '*' });
  assert.deepEqual(res, { ok: true, delivered: false, reason: 'opener-gone' });
});

test('handleOpenerRelay focus: activates the opener tab and raises the window (foreground)', async () => {
  const { tabs, wcs, focusCalls } = makeTabs(false);
  const { openerId } = openPair(tabs, wcs);
  const res = await tabs.handleOpenerRelay(wcs[1], { kind: 'focus' });
  assert.deepEqual(res, { ok: true, focused: true });
  assert.equal(tabs.activeId, openerId);
  assert.equal(focusCalls.length, 1);
});

test('handleOpenerRelay focus: never maps a background session (never-map contract)', async () => {
  const { tabs, wcs, focusCalls } = makeTabs(true);
  const { openerId } = openPair(tabs, wcs);
  await tabs.handleOpenerRelay(wcs[1], { kind: 'focus' });
  assert.equal(tabs.activeId, openerId, 'tab still switches');
  assert.equal(focusCalls.length, 0, 'but the hidden window is not raised');
});

test('handleOpenerRelay close: closes just the relaying tab', async () => {
  const { tabs, wcs } = makeTabs();
  const { openerId, childId } = openPair(tabs, wcs);
  const res = await tabs.handleOpenerRelay(wcs[1], { kind: 'close' });
  assert.deepEqual(res, { ok: true, closed: true });
  assert.equal(tabs.views.has(childId), false);
  assert.equal(tabs.views.has(openerId), true, 'the opener survives');
});

test('handleOpenerRelay location: navigates the opener; junk URL refused', async () => {
  const { tabs, wcs } = makeTabs();
  const { openerId } = openPair(tabs, wcs);
  const res = await tabs.handleOpenerRelay(wcs[1], { kind: 'location', url: 'https://opener.example/callback?c=1' });
  assert.equal(res.ok, true);
  assert.equal(res.navigated, true);
  assert.equal(tabs.views.get(openerId).view.webContents.currentUrl, 'https://opener.example/callback?c=1');
  assert.deepEqual(await tabs.handleOpenerRelay(wcs[1], { kind: 'location', url: '   ' }),
    { ok: false, refused: 'bad-url' });
});

test('syncOpenerState: born tabs learn opener death and opener URL via pushes', () => {
  const { tabs, wcs } = makeTabs();
  const { openerId, childId } = openPair(tabs, wcs);
  const childWc = tabs.views.get(childId).view.webContents;
  childWc.sends.length = 0;
  tabs.syncOpenerState();
  const push = childWc.sends.find(([ch]) => ch === 'chrome:opener-state');
  assert.ok(push, 'state push arrived');
  assert.deepEqual(push[1], { closed: false, url: 'https://opener.example/form' });

  tabs.close(openerId);
  childWc.sends.length = 0;
  tabs.syncOpenerState();
  const after = childWc.sends.find(([ch]) => ch === 'chrome:opener-state');
  assert.deepEqual(after[1], { closed: true, url: null }, 'closed=true once the opener tab is gone');
});

test('facade preload shape: self-contained, marker + kinds + channels present', () => {
  const src = fs.readFileSync(PRELOAD, 'utf8');
  assert.match(src, /require\(\s*['"]electron['"]\s*\)/);
  assert.match(src, /__terrariumOpener/, 'envelope marker');
  assert.match(src, /executeInMainWorld/, 'primary main-world injection');
  assert.match(src, /webFrame\.executeJavaScript/, 'fallback injection');
  for (const kind of ["'post'", "'location'", "'focus'", "'close'"]) {
    assert.ok(src.includes(kind), 'envelope kind forwarded: ' + kind);
  }
  assert.match(src, /chrome:opener-relay/, 'relay channel');
  assert.match(src, /chrome:opener-state/, 'state push channel');
  assert.match(src, /terrarium-opener-born/, 'argv birth flag consumed by the preload docs');
});

test('wiring: main.cjs registers the relay channel on the tabs instance', () => {
  const src = fs.readFileSync(path.join(SRC, 'main.cjs'), 'utf8');
  assert.match(src, /chrome:opener-relay/);
  assert.match(src, /handleOpenerRelay\(e\.sender/);
  const tabsSrc = fs.readFileSync(path.join(SRC, 'tabs.cjs'), 'utf8');
  assert.match(tabsSrc, /opener-facade\.preload\.cjs/, 'create() loads the facade preload');
});
