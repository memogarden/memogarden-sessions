import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { AuthPane, AUTH_W, AUTH_H, HEADER_H } = require('../src/authpane.cjs');

// ---- shouldPane: the login-dispatch predicate ----

test('shouldPane: null webContents (utility-process auth) → false', () => {
  assert.equal(AuthPane.shouldPane(null, { isProxy: false, scheme: 'basic' }), false);
  assert.equal(AuthPane.shouldPane(undefined, { isProxy: false }), false);
});

test('shouldPane: proxy challenges → false (today\'s cancel behavior, pinned)', () => {
  assert.equal(AuthPane.shouldPane({ id: 1 }, { isProxy: true, scheme: 'basic' }), false);
});

test('shouldPane: a real webContents server challenge → true', () => {
  assert.equal(AuthPane.shouldPane({ id: 1 }, { isProxy: false, scheme: 'basic', host: '192.168.1.1', port: 443 }), true);
  assert.equal(AuthPane.shouldPane({ id: 1 }, {}), true, 'minimal authInfo still a server challenge');
});

// ---- paneBoundsFor: centered dialog below the chrome strip ----

test('paneBoundsFor: own sizes, save-modal geometry', () => {
  const b = AuthPane.paneBoundsFor({ x: 0, y: 0, width: 1200, height: 800 });
  assert.equal(b.width, AUTH_W);
  assert.equal(b.height, AUTH_H);
  assert.equal(b.x, Math.round((1200 - AUTH_W) / 2));
  assert.equal(b.y, Math.round(HEADER_H + (800 - HEADER_H - AUTH_H) / 2));
  const tiny = AuthPane.paneBoundsFor({ width: 300, height: 200 });
  assert.equal(tiny.width, 280); // 300 - 2*MARGIN
  assert.ok(tiny.y >= HEADER_H, 'never under the chrome strip');
  const zero = AuthPane.paneBoundsFor({});
  for (const v of [zero.x, zero.y, zero.width, zero.height]) assert.ok(v >= 0);
});

// ---- pane state machine (stub deps, savemodal.test idiom) ----

function makeDeps(overrides = {}) {
  const state = {
    events: [],
    sent: [],
    handlers: {},
    added: [],
    removed: [],
    created: 0,
    preload: null,
    boundsSet: [],
    focused: 0,
    loaded: [],
  };
  const view = {
    webContents: {
      on: (ev, cb) => { (state.handlers[ev] = state.handlers[ev] || []).push(cb); },
      send: (ch, payload) => state.sent.push({ ch, payload }),
      loadFile: (p) => state.loaded.push(p),
      focus: () => { state.focused += 1; },
      isDestroyed: () => false,
    },
    setBounds: (b) => state.boundsSet.push(b),
  };
  const deps = {
    surface: {
      view: {
        createPane: (preload) => {
          state.created += 1;
          state.preload = preload;
          return view;
        },
      },
    },
    win: {
      contentView: {
        addChildView: (v) => state.added.push(v),
        removeChildView: (v) => state.removed.push(v),
      },
      getContentBounds: () => overrides.contentBounds || { x: 0, y: 0, width: 1200, height: 800 },
    },
    log: { emit: (ev, fields) => state.events.push({ ev, fields }) },
    tabs: { views: new Map() },
  };
  return { deps, state, view };
}

test('showFor: pane mounts, shown event carries host/port/realm/scheme — NO credentials', () => {
  const { deps, state, view } = makeDeps();
  const p = new AuthPane(deps);
  assert.equal(p.visible, false);
  const cb = () => {};
  p.showFor({ wcId: 7, tabId: 1, authInfo: { isProxy: false, scheme: 'basic', host: '192.168.1.1', port: 443, realm: 'NETGEAR Orbi' }, callback: cb });
  assert.equal(state.created, 1, 'lazy: exactly one view created');
  assert.match(state.preload, /authpane-preload\.cjs$/);
  assert.equal(state.loaded.length, 1);
  assert.match(state.loaded[0], /auth-pane\.html$/);
  assert.equal(p.visible, true);
  assert.equal(state.removed.length, 1, 're-add pattern');
  assert.deepEqual(state.added, [view]);
  assert.equal(state.boundsSet.length, 1, 'visible flipped BEFORE syncBounds — bounds applied');
  assert.deepEqual(state.boundsSet[0], AuthPane.paneBoundsFor({ width: 1200, height: 800 }));
  assert.ok(state.sent.some((s) => s.ch === 'authpane:init'
    && s.payload.host === '192.168.1.1' && s.payload.realm === 'NETGEAR Orbi'));
  assert.deepEqual(state.events, [{
    ev: 'auth_prompt_shown',
    fields: { host: '192.168.1.1', port: 443, realm: 'NETGEAR Orbi', scheme: 'basic' },
  }]);
  assert.ok(state.focused >= 1, 'pane takes focus');
});

test('signin: consumes the login callback with the credentials, closes, decided event has NO credentials', () => {
  const { deps, state } = makeDeps();
  const p = new AuthPane(deps);
  let gotUser = null, gotPass = null, calls = 0;
  p.showFor({ wcId: 7, tabId: 1, authInfo: { host: 'h', port: 1, realm: 'r', scheme: 'basic' }, callback: (u, pw) => { calls += 1; gotUser = u; gotPass = pw; } });
  p.signin('admin', 'fixturepass');
  assert.equal(calls, 1);
  assert.equal(gotUser, 'admin');
  assert.equal(gotPass, 'fixturepass');
  assert.equal(p.visible, false);
  const kinds = state.events.map((e) => e.ev + ':' + JSON.stringify(e.fields));
  assert.ok(kinds.some((k) => k.startsWith('auth_prompt_decided:')), 'decided emitted');
  const decided = state.events.find((e) => e.ev === 'auth_prompt_decided');
  assert.deepEqual(decided.fields, { host: 'h', action: 'signin' });
  for (const e of state.events) {
    assert.ok(!JSON.stringify(e.fields).includes('fixturepass'), 'credential leaked into ' + e.ev);
    assert.ok(!JSON.stringify(e.fields).includes('admin'), 'username leaked into ' + e.ev);
  }
  p.signin('x', 'y'); // stale call — pending already consumed
  assert.equal(calls, 1, 'no double callback');
});

test('cancel: consumes the callback bare (documented cancel), closes, decided cancel', () => {
  const { deps, state } = makeDeps();
  const p = new AuthPane(deps);
  let args = null, calls = 0;
  p.showFor({ wcId: 7, tabId: 1, authInfo: { host: 'h', port: 1 }, callback: (...a) => { calls += 1; args = a; } });
  p.cancel();
  assert.equal(calls, 1);
  assert.equal(args.length, 0, 'callback() with no args — the cancel form');
  assert.equal(p.visible, false);
  const decided = state.events.find((e) => e.ev === 'auth_prompt_decided');
  assert.deepEqual(decided.fields, { host: 'h', action: 'cancel' });
});

test('close-contract hide cancels the UNANSWERED callback (esc/blur/tab-switch/resize)', () => {
  for (const reason of ['esc', 'blur', 'tab-switch', 'resize']) {
    const { deps, state } = makeDeps();
    const p = new AuthPane(deps);
    let calls = 0;
    p.showFor({ wcId: 7, tabId: 1, authInfo: { host: 'h', port: 1 }, callback: () => { calls += 1; } });
    if (reason === 'esc') {
      const esc = state.handlers['before-input-event'][0];
      let prevented = false;
      esc({ preventDefault: () => { prevented = true; } }, { type: 'keyDown', key: 'Escape' });
      assert.equal(prevented, true);
    } else if (reason === 'blur') {
      state.handlers.blur[0]();
    } else {
      p.hide({ reason });
    }
    assert.equal(calls, 1, reason + ': unanswered login callback cancelled (load would hang forever)');
    assert.equal(p.visible, false);
  }
});

test('last-wins: second challenge while visible replaces payload, rebinds callback, cancels the superseded request', () => {
  const { deps, state } = makeDeps();
  const p = new AuthPane(deps);
  let first = 0, second = 0;
  const cb1 = () => { first += 1; };
  const cb2 = () => { second += 1; };
  p.showFor({ wcId: 7, tabId: 1, authInfo: { host: 'a', port: 1, realm: 'r1', scheme: 'basic' }, callback: cb1 });
  p.showFor({ wcId: 7, tabId: 1, authInfo: { host: 'b', port: 2, realm: 'r2', scheme: 'digest' }, callback: cb2 });
  assert.equal(first, 1, 'superseded request cancelled — never left hanging');
  assert.equal(second, 0, 'new callback still pending');
  assert.equal(state.created, 1, 'lazy view reused');
  const showns = state.events.filter((e) => e.ev === 'auth_prompt_shown');
  assert.equal(showns.length, 2);
  assert.deepEqual(showns[1].fields, { host: 'b', port: 2, realm: 'r2', scheme: 'digest' });
  p.signin('u', 'p');
  assert.equal(second, 1, 'the REBOUND callback is the one consumed');
});

test('UI failures are facts: createPane throw → auth_pane_error, never a throw; log-less safe', () => {
  const { deps, state } = makeDeps();
  const p = new AuthPane(deps);
  deps.surface.view.createPane = () => { throw new Error('boom'); };
  p.showFor({ wcId: 7, tabId: 1, authInfo: { host: 'h' }, callback: () => {} });
  assert.equal(p.visible, false);
  const errs = state.events.filter((e) => e.ev === 'auth_pane_error');
  assert.equal(errs.length, 1);
  assert.match(errs[0].fields.message, /boom/);
  const p2 = new AuthPane({ surface: deps.surface, win: deps.win });
  p2.showFor({ wcId: 8, tabId: 1, authInfo: { host: 'h' }, callback: () => {} });
  p2.cancel();
  assert.equal(p2.visible, false, 'log-less deps still function');
});

// ---- reentrancy (found live 2026-12-28 on the certgate twin: detaching a
// FOCUSED view fires a synchronous artifact blur; without the visible-flips-
// first guard it re-enters hide() and can cancel a callback the outer hide
// is consuming). The stub mimics Electron: removeChildView fires the bound
// blur handler synchronously. ----

test('signin/close-contract hides survive the artifact blur of their own detach', () => {
  const made = makeDeps();
  made.deps.win.contentView.removeChildView = () => {
    const h = made.state.handlers.blur[0];
    if (h) h();
  };
  const { deps, state } = made;
  const p = new AuthPane(deps);
  let calls = 0, gotUser = null, gotPass = null;
  p.showFor({ wcId: 7, tabId: 1, authInfo: { host: 'h', port: 1, realm: 'r', scheme: 'basic' }, callback: (u, pw) => { calls += 1; gotUser = u; gotPass = pw; } });
  p.signin('admin', 'fixturepass');
  assert.equal(calls, 1, 'callback consumed exactly once, with the credentials');
  assert.equal(gotUser, 'admin');
  assert.equal(gotPass, 'fixturepass');
  const closed = state.events.filter((e) => e.ev === 'auth_prompt_closed');
  assert.deepEqual(closed.map((c) => c.fields.reason), ['signin'], 'exactly one close — no artifact-blur cancel');
  const decided = state.events.filter((e) => e.ev === 'auth_prompt_decided');
  assert.deepEqual(decided.map((d) => d.fields.action), ['signin']);
  // close-contract path: the unanswered callback cancels EXACTLY once
  const p2 = new AuthPane(deps);
  let cancels = 0;
  p2.showFor({ wcId: 7, tabId: 1, authInfo: { host: 'h' }, callback: () => { cancels += 1; } });
  p2.hide({ reason: 'resize' });
  assert.equal(cancels, 1, 'the unanswered callback cancelled exactly once');
  assert.deepEqual(state.events.filter((e) => e.ev === 'auth_prompt_closed').map((c) => c.fields.reason),
    ['signin', 'resize']);
});
