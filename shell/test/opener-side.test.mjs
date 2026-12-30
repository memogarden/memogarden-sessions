// Issue #39: the OPENER-side window.open facade — main-process record
// matching + token routing (plain-node, same fakes style as
// opener-facade.test.mjs) and the shim/facade MAIN-WORLD surface (eval-shape:
// the self-contained functions are lifted out of the preload source and run
// against a stub window, the same precedent as the child-half shape test).
// The end-to-end browser behavior is live-verified via smoke:opener-side and
// the §3.3 scratch-session drive.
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

// Fake WebContentsView — same shape as opener-facade.test.mjs's makeWc,
// PLUS listener capture (create() wires did-navigate etc. via wc.on; the
// child-state pushes ride those, so tests need to fire them).
function makeWc(url) {
  const wc = {
    currentUrl: url,
    scripts: [], // executeJavaScript expressions (post deliveries land here)
    sends: [], // [channel, payload] — chrome:opener-child-state pushes land here
    openHandlers: [],
    listeners: {},
    loadURL: async (u) => { wc.currentUrl = u; },
    getURL: () => wc.currentUrl,
    executeJavaScript: async (js) => { wc.scripts.push(js); return { ok: true }; },
    send: (ch, s) => wc.sends.push([ch, s]),
    on(ev, fn) { (wc.listeners[ev] = wc.listeners[ev] || []).push(fn); },
    emit(ev, ...args) { for (const fn of wc.listeners[ev] || []) fn(...args); },
    setWindowOpenHandler(fn) { wc.openHandlers.push(fn); },
    reload() {},
    close() {},
    navigationHistory: {
      getAllEntries: () => [{ url: wc.currentUrl, title: '' }],
      getActiveIndex: () => 0,
      restore: async () => {},
    },
  };
  return wc;
}

// A Tabs instance over fakes — opener-facade.test.mjs style. Returns
// {tabs, wcs, createdOpts, focusCalls}.
function makeTabs(background = false) {
  const wcs = [];
  const createdOpts = [];
  const focusCalls = [];
  const makeView = () => {
    const wc = makeWc('about:blank');
    wcs.push(wc);
    return { setBounds() {}, webContents: wc };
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
    sessionName: 'opener-side-test',
    machine: 'test',
    downloadsDir: '/tmp/d',
    backgroundOpen: background,
  });
  return { tabs, wcs, createdOpts, focusCalls, win };
}

/** Opener tab + a window-open-born child (handler fired the way Chromium
 *  delivers), then the opener-side 'open' envelope token-matched. */
async function openLinkedPair(tabs, wcs, token, childUrl = 'https://child.example/relay?code=x') {
  const openerId = tabs.create('https://opener.example/form');
  const handler = wcs[0].openHandlers[0];
  handler({ url: childUrl });
  const ids = [...tabs.views.keys()];
  assert.equal(ids.length, 2, 'window.open born a second tab');
  const childId = ids.find((i) => i !== openerId);
  const res = await tabs.handleOpenerOpen(wcs[0], { call: 'open', token, url: childUrl });
  return { openerId, childId, res };
}

// ---- pure record matcher ----

test('matchOpenerOpenRecord: FIFO — oldest unclaimed matching record for the sender wins', () => {
  const r1 = { senderWcId: 1, url: 'https://c/same', bornTabId: 11, ts: 1000, claimed: false };
  const r2 = { senderWcId: 1, url: 'https://c/same', bornTabId: 12, ts: 2000, claimed: false };
  assert.equal(Tabs.matchOpenerOpenRecord([r1, r2], { senderWcId: 1, url: 'https://c/same', now: 2500 }), r1,
    'oldest matching record first');
  r1.claimed = true;
  assert.equal(Tabs.matchOpenerOpenRecord([r1, r2], { senderWcId: 1, url: 'https://c/same', now: 2500 }), r2,
    'claimed records are skipped');
  // URL equality gates before FIFO: a distinct url skips the older record
  const r3 = { senderWcId: 1, url: 'https://c/one', bornTabId: 13, ts: 3000, claimed: false };
  assert.equal(Tabs.matchOpenerOpenRecord([r3, r2], { senderWcId: 1, url: 'https://c/same', now: 3500 }), r2,
    'mismatched older record skipped, next match wins');
});

test('matchOpenerOpenRecord: other senders and claimed-only lists match nothing', () => {
  const r = { senderWcId: 99, url: 'https://c/one', bornTabId: 5, ts: 1000, claimed: false };
  assert.equal(Tabs.matchOpenerOpenRecord([r], { senderWcId: 1, url: 'https://c/one', now: 1100 }), null);
  const claimed = { senderWcId: 1, url: 'https://c/one', bornTabId: 5, ts: 1000, claimed: true };
  assert.equal(Tabs.matchOpenerOpenRecord([claimed], { senderWcId: 1, url: 'https://c/one', now: 1100 }), null);
  assert.equal(Tabs.matchOpenerOpenRecord([], { senderWcId: 1, url: 'x', now: 1100 }), null);
});

test('matchOpenerOpenRecord: URL equality only when BOTH sides non-blank', () => {
  const r = { senderWcId: 1, url: 'https://c/one', bornTabId: 11, ts: 1000, claimed: false };
  assert.equal(Tabs.matchOpenerOpenRecord([r], { senderWcId: 1, url: 'https://c/one', now: 1100 }), r, 'exact match');
  assert.equal(Tabs.matchOpenerOpenRecord([r], { senderWcId: 1, url: 'https://c/other', now: 1100 }), null, 'mismatch');
  // blank ENVELOPE url (about:blank / empty) matches anything
  assert.equal(Tabs.matchOpenerOpenRecord([r], { senderWcId: 1, url: 'about:blank', now: 1100 }), r);
  assert.equal(Tabs.matchOpenerOpenRecord([r], { senderWcId: 1, url: '', now: 1100 }), r);
  assert.equal(Tabs.matchOpenerOpenRecord([r], { senderWcId: 1, url: undefined, now: 1100 }), r);
  // blank RECORD url matches any envelope too
  const blank = { senderWcId: 1, url: 'about:blank', bornTabId: 12, ts: 1000, claimed: false };
  assert.equal(Tabs.matchOpenerOpenRecord([blank], { senderWcId: 1, url: 'https://c/whatever', now: 1100 }), blank);
});

test('matchOpenerOpenRecord: TTL expiry (custom now + ttlMs)', () => {
  const r = { senderWcId: 1, url: 'https://c/one', bornTabId: 11, ts: 1000, claimed: false };
  assert.equal(Tabs.matchOpenerOpenRecord([r], { senderWcId: 1, url: 'https://c/one', now: 1000 + 4999 }), r,
    'inside the default 5s TTL');
  assert.equal(Tabs.matchOpenerOpenRecord([r], { senderWcId: 1, url: 'https://c/one', now: 1000 + 5001 }), null,
    'past the default TTL');
  assert.equal(Tabs.matchOpenerOpenRecord([r], { senderWcId: 1, url: 'https://c/one', now: 1000 + 199, ttlMs: 200 }), r,
    'inside a custom ttl window');
  assert.equal(Tabs.matchOpenerOpenRecord([r], { senderWcId: 1, url: 'https://c/one', now: 1000 + 201, ttlMs: 200 }), null,
    'past a custom ttl window');
});

// ---- write-time pruning + cap (through a real Tabs instance) ----

test('recordOpenerOpen: cap 8 and TTL/claimed pruning at write time', () => {
  const { tabs, wcs } = makeTabs();
  const openerId = tabs.create('https://opener.example/form');
  const handler = wcs[0].openHandlers[0];
  for (let i = 0; i < 12; i++) handler({ url: 'https://child.example/' + i });
  assert.equal(tabs._openerOpens.length, 8, 'capped at 8 (oldest dropped)');
  assert.equal(tabs._openerOpens[0].url, 'https://child.example/4', 'FIFO kept the NEWEST 8');

  // claimed + expired entries are pruned by the next recordOpenerOpen
  tabs._openerOpens[0].claimed = true;
  const expired = { senderWcId: openerId, url: 'https://child.example/old', bornTabId: null, ts: Date.now() - 6000, claimed: false };
  tabs._openerOpens.push(expired);
  handler({ url: 'https://child.example/fresh' });
  assert.equal(tabs._openerOpens.length, 8, '8 live records remain (1 claimed + 1 expired pruned, 1 added)');
  assert.ok(!tabs._openerOpens.some((r) => r.claimed), 'claimed pruned');
  assert.ok(!tabs._openerOpens.includes(expired), 'expired pruned');
  assert.equal(tabs._openerOpens[tabs._openerOpens.length - 1].url, 'https://child.example/fresh');
});

// ---- handleOpenerOpen: identity, envelope validation, token matching ----

test('handleOpenerOpen: refuses unknown senders and bad envelopes', async () => {
  const { tabs, wcs } = makeTabs();
  tabs.create('https://opener.example/form');
  const stranger = makeWc('https://stranger.example/');
  assert.deepEqual(await tabs.handleOpenerOpen(stranger, { call: 'open', token: 't', url: 'https://c/' }),
    { ok: false, refused: 'unknown-sender' });
  assert.deepEqual(await tabs.handleOpenerOpen(wcs[0], null), { ok: false, refused: 'bad-envelope' });
  assert.deepEqual(await tabs.handleOpenerOpen(wcs[0], { call: 'open' }), { ok: false, refused: 'bad-envelope' },
    'missing token');
  assert.deepEqual(await tabs.handleOpenerOpen(wcs[0], { token: 't', call: 'focus' }),
    { ok: true, delivered: false, reason: 'unknown-token' },
    'token present but nothing registered under it — an unknown-token fact, not an exception');
});

test('handleOpenerOpen open: no record match marks the token dead (closed:true push)', async () => {
  const { tabs, wcs } = makeTabs();
  tabs.create('https://opener.example/form');
  wcs[0].sends.length = 0;
  const res = await tabs.handleOpenerOpen(wcs[0], { call: 'open', token: 'tok-dead', url: 'https://c/never-born' });
  assert.deepEqual(res, { ok: true, matched: false });
  const push = wcs[0].sends.find(([ch]) => ch === 'chrome:opener-child-state');
  assert.ok(push, 'dead-token push arrived');
  assert.deepEqual(push[1], { token: 'tok-dead', closed: true, url: null }, 'the facade learns to terminate its poll');
  assert.equal(tabs._openerChildren.has('tok-dead'), false, 'dead token not registered');
});

test('handleOpenerOpen open: match claims the record, links token → child, pushes liveness', async () => {
  const { tabs, wcs } = makeTabs();
  const { openerId, childId, res } = await openLinkedPair(tabs, wcs, 'tok-1');
  assert.deepEqual(res, { ok: true, matched: true, closed: false });
  assert.equal(tabs._openerOpens[0].claimed, true, 'record claimed on match');
  const link = tabs._openerChildren.get('tok-1');
  assert.ok(link, 'token registered');
  assert.deepEqual({ openerTabId: link.openerTabId, childTabId: link.childTabId },
    { openerTabId: openerId, childTabId: childId });
  const openerWc = tabs.views.get(openerId).view.webContents;
  const push = openerWc.sends.find(([ch]) => ch === 'chrome:opener-child-state');
  assert.deepEqual(push[1], { token: 'tok-1', closed: false, url: 'https://child.example/relay?code=x' },
    'initial child state pushed (the fakes loadURL synchronously, so the birth URL is already current)');
  assert.equal(link.lastUrl, 'https://child.example/relay?code=x');
});

test('handleOpenerOpen open: envelope arriving after the child died reconciles closed immediately', async () => {
  const { tabs, wcs } = makeTabs();
  const { openerId, childId } = await openLinkedPair(tabs, wcs, 'tok-late', 'https://child.example/relay?code=x');
  // Simulate the REAL 12-30 race: the ~800ms relay self-closed before the
  // envelope landed. Undo the auto-match from openLinkedPair, close, retry.
  tabs._openerChildren.delete('tok-late');
  tabs._openerOpens[0].claimed = false;
  tabs.close(childId);
  wcs[0].sends.length = 0;
  const res = await tabs.handleOpenerOpen(wcs[0], { call: 'open', token: 'tok-late', url: 'https://child.example/relay?code=x' });
  assert.deepEqual(res, { ok: true, matched: true, closed: true }, 'already-closed reconciled at match time');
  const push = wcs[0].sends.find(([ch]) => ch === 'chrome:opener-child-state');
  assert.deepEqual(push[1], { token: 'tok-late', closed: true, url: null }, 'closed:true right away — no eternal poll');
  assert.equal(tabs._openerChildren.has('tok-late'), false, 'token purged after the reconcile');
});

// ---- child-state pushes: child nav, child close, opener close ----

test('child main-frame navigation pushes the new URL to the opener facade token', async () => {
  const { tabs, wcs } = makeTabs();
  const { openerId, childId } = await openLinkedPair(tabs, wcs, 'tok-nav');
  const openerWc = tabs.views.get(openerId).view.webContents;
  openerWc.sends.length = 0;
  // create() wired did-navigate as (_e, url) — emit in Electron's arg shape
  wcs[1].emit('did-navigate', null, 'https://child.example/next?step=2');
  const push = openerWc.sends.find(([ch]) => ch === 'chrome:opener-child-state');
  assert.deepEqual(push[1], { token: 'tok-nav', closed: false, url: 'https://child.example/next?step=2' });
  assert.equal(tabs._openerChildren.get('tok-nav').lastUrl, 'https://child.example/next?step=2');
  // a tab NOT linked as child must not push
  openerWc.sends.length = 0;
  wcs[0].emit('did-navigate', null, 'https://opener.example/other');
  assert.equal(openerWc.sends.find(([ch]) => ch === 'chrome:opener-child-state'), undefined,
    'opener tab nav is not child state');
});

test('child close pushes closed:true and purges the token; opener close purges silently', async () => {
  const { tabs, wcs } = makeTabs();
  const { openerId, childId } = await openLinkedPair(tabs, wcs, 'tok-c');
  const openerWc = tabs.views.get(openerId).view.webContents;
  openerWc.sends.length = 0;
  tabs.close(childId); // the child's own window.close() relay ends here too
  const push = openerWc.sends.find(([ch]) => ch === 'chrome:opener-child-state');
  assert.deepEqual(push[1], { token: 'tok-c', closed: true, url: null }, 'opener learns the child closed');
  assert.equal(tabs._openerChildren.has('tok-c'), false, 'token purged');
  assert.deepEqual(await tabs.handleOpenerOpen(wcs[0], { call: 'post', token: 'tok-c', message: 1, targetOrigin: '*' }),
    { ok: true, delivered: false, reason: 'unknown-token' });

  // a link whose OPENER dies: silent purge, no push at the dying opener
  const o2 = tabs.create('https://opener.example/2');
  tabs._openerChildren.set('tok-o', { openerTabId: o2, childTabId: null, lastUrl: null });
  const openerWc2 = tabs.views.get(o2).view.webContents;
  openerWc2.sends.length = 0;
  tabs.close(o2);
  assert.equal(tabs._openerChildren.has('tok-o'), false, 'opener-role token purged');
  assert.equal(openerWc2.sends.find(([ch]) => ch === 'chrome:opener-child-state'), undefined,
    'no child-state push at a dying opener');
});

// ---- dispatch: post / location / reload / focus / close ----

test('handleOpenerOpen post: delivers into the CHILD main world with the OPENER origin stamped', async () => {
  const { tabs, wcs } = makeTabs();
  await openLinkedPair(tabs, wcs, 'tok-p');
  const res = await tabs.handleOpenerOpen(wcs[0], { call: 'post', token: 'tok-p', message: { hi: 1 }, targetOrigin: '*' });
  assert.deepEqual(res, { ok: true, delivered: true });
  assert.equal(wcs[1].scripts.length, 1, 'delivered into the child wc');
  assert.match(wcs[1].scripts[0], /new MessageEvent\('message'/);
  assert.match(wcs[1].scripts[0], /https:\/\/opener\.example/, 'event.origin is the OPENER, not the child');
  // targetOrigin now checked against the CHILD (receiving document)
  const bad = await tabs.handleOpenerOpen(wcs[0], { call: 'post', token: 'tok-p', message: { hi: 1 }, targetOrigin: 'https://evil.example' });
  assert.deepEqual(bad, { ok: true, delivered: false, reason: 'target-origin' });
  assert.equal(wcs[1].scripts.length, 1, 'nothing delivered on mismatch');
  // '/' = same origin as the CALLING script (the OPENER now) — the opener is
  // cross-origin from the child here, so it refuses (delivery-time semantics
  // mirrored from the child→opener lane)
  const same = await tabs.handleOpenerOpen(wcs[0], { call: 'post', token: 'tok-p', message: { hi: 2 }, targetOrigin: '/' });
  assert.deepEqual(same, { ok: true, delivered: false, reason: 'target-origin' });
});

test('handleOpenerOpen location/reload: act on the CHILD tab', async () => {
  const { tabs, wcs } = makeTabs();
  await openLinkedPair(tabs, wcs, 'tok-l');
  const nav = await tabs.handleOpenerOpen(wcs[0], { call: 'location', token: 'tok-l', url: 'https://child.example/redirect?c=1' });
  assert.equal(nav.ok, true);
  assert.equal(nav.navigated, true);
  assert.equal(wcs[1].currentUrl, 'https://child.example/redirect?c=1', 'the CHILD navigated');
  assert.deepEqual(await tabs.handleOpenerOpen(wcs[0], { call: 'location', token: 'tok-l', url: '   ' }),
    { ok: false, refused: 'bad-url' });
  const rel = await tabs.handleOpenerOpen(wcs[0], { call: 'reload', token: 'tok-l' });
  assert.deepEqual(rel, { ok: true, reloaded: true });
});

test('handleOpenerOpen focus: activates the CHILD tab and raises the window (foreground)', async () => {
  const { tabs, wcs, focusCalls } = makeTabs(false);
  const { childId } = await openLinkedPair(tabs, wcs, 'tok-f');
  const res = await tabs.handleOpenerOpen(wcs[0], { call: 'focus', token: 'tok-f' });
  assert.deepEqual(res, { ok: true, focused: true });
  assert.equal(tabs.activeId, childId);
  assert.equal(focusCalls.length, 1);
});

test('handleOpenerOpen focus: never maps a background session (never-map contract)', async () => {
  const { tabs, wcs, focusCalls } = makeTabs(true);
  const { childId } = await openLinkedPair(tabs, wcs, 'tok-fb');
  await tabs.handleOpenerOpen(wcs[0], { call: 'focus', token: 'tok-fb' });
  assert.equal(tabs.activeId, childId, 'tab still switches');
  assert.equal(focusCalls.length, 0, 'but the hidden window is not raised');
});

test('handleOpenerOpen close: closes just the child tab; unknown call refused', async () => {
  const { tabs, wcs } = makeTabs();
  const { childId, openerId } = await openLinkedPair(tabs, wcs, 'tok-x');
  assert.deepEqual(await tabs.handleOpenerOpen(wcs[0], { call: 'detonate', token: 'tok-x' }),
    { ok: false, refused: 'unknown-call' }, 'registered token + bogus call refuses honestly');
  const res = await tabs.handleOpenerOpen(wcs[0], { call: 'close', token: 'tok-x' });
  assert.deepEqual(res, { ok: true, closed: true });
  assert.equal(tabs.views.has(childId), false);
  assert.equal(tabs.views.has(openerId), true, 'the opener survives');
  assert.deepEqual(await tabs.handleOpenerOpen(wcs[0], { call: 'close', token: 'tok-x' }),
    { ok: true, delivered: false, reason: 'unknown-token' }, 'purged with the child');
});

// ---- facade/shim MAIN-WORLD surface (eval-shape, preload source lifted) ----

function loadFacadeSurface() {
  const src = fs.readFileSync(PRELOAD, 'utf8');
  const grab = (name) => {
    const m = src.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n}', 'm'));
    assert.ok(m, 'preload defines ' + name + ' as a top-level self-contained function');
    return m[0];
  };
  const body = [grab('openerChildSameOrigin'), grab('installOpenerOpenShim'), grab('applyOpenerChildState')].join('\n');
  return new Function('window', 'location', body + `
    return { install: installOpenerOpenShim, apply: applyOpenerChildState };`);
}

function makeStubWindow(href) {
  const seq = [];
  const win = {};
  const loc = { href, origin: new URL(href).origin };
  win.location = loc;
  win.postMessage = (env, target) => seq.push({ what: 'envelope', env, target });
  win.open = function (...args) { seq.push({ what: 'native', args }); return null; };
  return { win, loc, seq };
}

test('shim install: native-first, synchronous facade return, envelope, registry, idempotence', () => {
  const { win, seq } = makeStubWindow('https://opener.example/form');
  const surface = loadFacadeSurface()(win, win.location);
  assert.equal(surface.install(), 'installed');
  assert.equal(surface.install(), 'already', 'marker guard — idempotent');
  assert.equal(typeof win.open, 'function', 'window.open shimmed');

  const facade = win.open('https://child.example/relay?code=1', 'popup', 'width=480,height=640');
  assert.equal(typeof facade, 'object', 'synchronous object return (the whole point — null was the hang)');
  assert.equal(facade.closed, false, 'closed starts false');
  assert.equal(facade.name, 'popup');
  assert.ok(win.__terrariumOpenerChildren instanceof Map, 'registry installed');
  assert.equal(win.__terrariumOpenerChildren.size, 1);

  // NATIVE FIRST: the native call (which births the tab) precedes the envelope
  assert.equal(seq[0].what, 'native', 'native window.open called FIRST');
  assert.deepEqual(seq[0].args, ['https://child.example/relay?code=1', 'popup', 'width=480,height=640']);
  assert.equal(seq[1].what, 'envelope', 'open envelope posted after the native call');
  const env = seq[1].env;
  assert.equal(env.__terrariumOpenerCall, 'open');
  assert.equal(typeof env.token, 'string');
  assert.ok(env.token.length > 8, 'random token');
  assert.equal(env.url, 'https://child.example/relay?code=1');
  assert.equal(env.name, 'popup');
  assert.equal(env.features, 'width=480,height=640');
  assert.equal(win.__terrariumOpenerChildren.get(env.token), facade, 'facade registered under the envelope token');
  // relative urls resolve against the opener document for record matching
  win.open('child2.html', '');
  assert.equal(seq[seq.length - 1].env.url, 'https://opener.example/child2.html', 'relative url absolutized');
});

test('shim applier: applyOpenerChildState updates the registry entry; unknown tokens ignored', () => {
  const { win } = makeStubWindow('https://opener.example/form');
  const surface = loadFacadeSurface()(win, win.location);
  surface.install(win);
  const facade = win.open('https://opener.example/relay', '');
  const envToken = [...win.__terrariumOpenerChildren.keys()][0];
  assert.equal(facade.closed, false);
  surface.apply(envToken, true, 'https://opener.example/relay?done=1');
  assert.equal(facade.closed, true, 'liveness applied');
  assert.equal(facade.location.href, 'https://opener.example/relay?done=1', 'same-origin href reads the pushed url');
  assert.equal(facade.location.toString(), 'https://opener.example/relay?done=1');
  surface.apply('never-seen-token', true, 'x'); // must not throw
  assert.equal(facade.closed, true, 'unknown token ignored');
});

test('facade location: same-origin reads answer from the pushed url; cross-origin reads throw SecurityError', () => {
  const { win } = makeStubWindow('https://opener.example/form');
  const surface = loadFacadeSurface()(win, win.location);
  surface.install(win);
  const same = win.open('https://opener.example/relay', '');
  const cross = win.open('https://child.example/relay', '');
  const sameToken = [...win.__terrariumOpenerChildren.keys()][0];
  const crossToken = [...win.__terrariumOpenerChildren.keys()][1];

  // never-pushed (about:blank semantics): same-origin inherited
  assert.equal(same.location.href, 'about:blank');
  // same-origin child: full read surface
  surface.apply(sameToken, false, 'https://opener.example/relay?a=1');
  assert.equal(same.location.href, 'https://opener.example/relay?a=1');
  assert.equal(same.location.search, '?a=1');
  assert.equal(same.location.host, 'opener.example');
  assert.equal(same.location.origin, 'https://opener.example');
  assert.equal(same.location.toString(), 'https://opener.example/relay?a=1');
  // cross-origin child: reads throw, navigation stays allowed (Chrome parity)
  surface.apply(crossToken, false, 'https://child.example/x?y=2');
  for (const read of [(f) => f.location.href, (f) => f.location.toString(),
    (f) => f.location.search, (f) => f.location.host]) {
    assert.throws(() => read(cross), (e) => e.name === 'SecurityError', 'cross-origin read throws: ' + read);
  }
  assert.throws(() => cross.location.assign('https://child.example/y'), (e) => e.name === 'SecurityError',
    'cross-origin assign throws (CrossOriginProperties parity)');
  assert.throws(() => cross.location.reload(), (e) => e.name === 'SecurityError', 'cross-origin reload throws');
  assert.throws(() => { cross.location.search = '?z'; }, (e) => e.name === 'SecurityError',
    'cross-origin sub-property write throws');
  assert.throws(() => { same.location.search = '?z'; }, (e) => e.name === 'SecurityError',
    'same-origin sub-property write throws too (documented v1 limit)');
  // href SETTER + replace stay allowed cross-origin (envelope shapes are
  // pinned in the dedicated envelopes test below)
  cross.location.href = 'https://child.example/nav-1';
  cross.location.replace('https://child.example/nav-2');
  same.location.assign('https://opener.example/nav-3');
  same.location.reload();
});

test('facade location envelopes: href-set/replace/assign/reload post the right envelope kinds', () => {
  const { win, seq } = makeStubWindow('https://opener.example/form');
  const surface = loadFacadeSurface()(win, win.location);
  surface.install(win);
  const same = win.open('https://opener.example/relay', '');
  const cross = win.open('https://child.example/relay', '');
  seq.length = 0;
  cross.location.href = 'https://child.example/nav-1';
  cross.location.replace('https://child.example/nav-2');
  same.location.assign('https://opener.example/nav-3');
  same.location.reload();
  const kinds = seq.map((s) => s.env.__terrariumOpenerCall);
  assert.deepEqual(kinds, ['location', 'location', 'location', 'reload']);
  assert.equal(seq[0].env.url, 'https://child.example/nav-1');
  assert.equal(seq[3].env.__terrariumOpenerCall, 'reload');
  assert.ok(seq.every((s) => typeof s.env.token === 'string' && s.env.token), 'every envelope carries its token');
  assert.notEqual(seq[0].env.token, seq[2].env.token, 'per-facade tokens differ');
  // facade.location identity is stable across reads (one object per facade)
  assert.equal(same.location === same.location, true);
  // facade surface: the documented v1 shape
  const f = same;
  assert.deepEqual(Object.keys(f).sort(), ['close', 'focus', 'name', 'postMessage'],
    'enumerable surface = {close, focus, name, postMessage}; closed/location via getters');
});

test('facade postMessage: origin validation + clone validation + envelope, mirroring the child half', () => {
  const { win, seq } = makeStubWindow('https://opener.example/form');
  const surface = loadFacadeSurface()(win, win.location);
  surface.install(win);
  const facade = win.open('https://child.example/relay', '');
  assert.throws(() => facade.postMessage({ a: 1 }, 'not a url'), (e) => e.name === 'SyntaxError');
  assert.throws(() => facade.postMessage(() => 'uncloneable', '*'), (e) => e.name === 'DataCloneError',
    'functions are not structured-cloneable');
  seq.length = 0;
  facade.postMessage({ code: 'X' }, '*');
  facade.postMessage('plain', 'https://child.example');
  const posts = seq.filter((s) => s.env.__terrariumOpenerCall === 'post');
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0].env.message, { code: 'X' });
  assert.equal(posts[0].env.targetOrigin, '*');
  assert.equal(posts[1].env.targetOrigin, 'https://child.example', 'origin extracted from the targetOrigin string');
});

test('facade focus/close: relay envelopes; the shim stays a plain function', () => {
  const { win, seq } = makeStubWindow('https://opener.example/form');
  const surface = loadFacadeSurface()(win, win.location);
  surface.install(win);
  const facade = win.open('https://child.example/relay', '');
  facade.focus();
  facade.close();
  const envelopes = seq.filter((s) => s.what === 'envelope'); // the native open entry has no .env
  assert.deepEqual(envelopes.map((s) => s.env.__terrariumOpenerCall), ['open', 'focus', 'close']);
  assert.equal(win.open.name, 'openerShim', 'plain named function — .call()/value reads keep working');
});

// ---- structural pins ----

test('facade preload shape: opener-half markers + both channels present', () => {
  const src = fs.readFileSync(PRELOAD, 'utf8');
  assert.match(src, /__terrariumOpenerOpenShim/, 'shim marker');
  assert.match(src, /__terrariumOpenerChildren/, 'main-world registry');
  assert.match(src, /__terrariumOpenerCall/, 'opener-side envelope marker');
  assert.match(src, /chrome:opener-open/, 'opener-side ipc channel');
  assert.match(src, /chrome:opener-child-state/, 'child-state push channel');
  assert.match(src, /applyOpenerChildState/, 'applier');
  assert.match(src, /nativeOpen/, 'native-first capture');
});

test('wiring: main.cjs registers the opener-open channel on the tabs instance', () => {
  const src = fs.readFileSync(path.join(SRC, 'main.cjs'), 'utf8');
  assert.match(src, /chrome:opener-open/);
  assert.match(src, /handleOpenerOpen\(e\.sender/);
});
