import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  CertGate, isGateableCode, hostPortFor,
  grant, hasGrant, dropWebContents, HEADER_H,
} = require('../src/certgate.cjs');

// ---- isGateableCode: the ERR_CERT_* family an override can help ----

test('isGateableCode: the nine gateable cert codes, numeric + name forms', () => {
  for (const [name, num] of [
    ['ERR_CERT_COMMON_NAME_INVALID', -200],
    ['ERR_CERT_DATE_INVALID', -201],
    ['ERR_CERT_AUTHORITY_INVALID', -202],
    ['ERR_CERT_WEAK_SIGNATURE_ALGORITHM', -203],
    ['ERR_CERT_WEAK_KEY', -206],
    ['ERR_CERT_NAME_CONSTRAINT_VIOLATION', -207],
    ['ERR_CERT_VALIDITY_TOO_LONG', -210],
    ['ERR_CERTIFICATE_TRANSPARENCY_REQUIRED', -211],
    ['ERR_CERT_SYMANTEC_LEGACY', -212],
  ]) {
    assert.equal(isGateableCode(num), true, num + ' gateable');
    assert.equal(isGateableCode(name), true, name + ' gateable (string form)');
  }
});

test('isGateableCode: non-gateable boundaries (protocol errors, aborts, garbage)', () => {
  assert.equal(isGateableCode(-106), false, 'ERR_SSL_PROTOCOL_ERROR — an override cannot help');
  assert.equal(isGateableCode('ERR_SSL_PROTOCOL_ERROR'), false);
  assert.equal(isGateableCode(-3), false, 'ERR_ABORTED — superseded navigation, not a cert issue');
  assert.equal(isGateableCode(0), false);
  assert.equal(isGateableCode(-201 - 1.5), false, 'non-integer garbage');
  assert.equal(isGateableCode('ERR_FOO'), false, 'unknown name');
  assert.equal(isGateableCode(undefined), false);
  assert.equal(isGateableCode(null), false);
  assert.equal(isGateableCode('-202'), false, 'numeric string is neither form — refuse');
  assert.equal(isGateableCode(-204), false, 'ERR_CERT_CONTAINS_DISALLOWED_ENTRY not in the pinned family');
});

// ---- hostPortFor: the grant storage key ----

test('hostPortFor: IP literal, default 443, explicit ports, case folding', () => {
  assert.equal(hostPortFor('https://192.168.1.1/'), '192.168.1.1:443');
  assert.equal(hostPortFor('https://192.168.1.1:8443/login.cgi'), '192.168.1.1:8443');
  assert.equal(hostPortFor('https://Router.Local.NET/x'), 'router.local.net:443', 'host lowercased');
  assert.equal(hostPortFor('http://example.com/'), 'example.com:80', 'http defaults to 80');
  assert.equal(hostPortFor('http://example.com:8080/'), 'example.com:8080');
  assert.equal(hostPortFor('wss://example.com/'), 'example.com:443');
  assert.equal(hostPortFor('https://example.com:443/'), 'example.com:443', 'explicit default port identical to implicit');
});

test('hostPortFor: IPv6 literal pinned bracket form + no-host URLs → null', () => {
  assert.equal(hostPortFor('https://[2001:db8::1]/'), '[2001:db8::1]:443', 'Node bracket form, pinned');
  assert.equal(hostPortFor('https://[2001:db8::1]:8443/'), '[2001:db8::1]:8443');
  assert.equal(hostPortFor('about:blank'), null, 'no host — nothing to key');
  assert.equal(hostPortFor('file:///tmp/x.html'), null);
  assert.equal(hostPortFor('chrome-error://chromewebdata/'), null);
  assert.equal(hostPortFor('not a url'), null);
});

// ---- grant store lifecycle (module-level, shared: use distinct keys) ----

test('grant/hasGrant/dropWebContents lifecycle: scoped per wc + host:port', () => {
  const wc = 990001;
  assert.equal(hasGrant(wc, 'router.local:443'), false, 'no grant before Proceed');
  grant(wc, 'router.local:443');
  assert.equal(hasGrant(wc, 'router.local:443'), true);
  assert.equal(hasGrant(wc, 'other.local:443'), false, 'host:port scoped');
  grant(wc, 'router.local:443'); // idempotent re-grant
  assert.equal(hasGrant(wc, 'router.local:443'), true);
  grant(wc + 1, 'router.local:443');
  assert.equal(hasGrant(wc + 1, 'router.local:443'), true, 'per-wc scoping');
  assert.equal(hasGrant(wc, null), false, 'null key never matches');
  dropWebContents(wc);
  assert.equal(hasGrant(wc, 'router.local:443'), false, 'drop kills all grants for the wc');
  assert.equal(hasGrant(wc + 1, 'router.local:443'), true, 'other wcs untouched');
  dropWebContents(wc + 1);
  dropWebContents(wc); // idempotent
  assert.equal(hasGrant(wc + 1, 'router.local:443'), false);
});

// ---- CertGate overlay state machine (stub deps, savemodal.test idiom) ----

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
    tabs: overrides.tabs || { views: new Map() },
  };
  return { deps, state, view };
}

test('showFor: lazy pane via createPane, visible before bounds, shown event with cert identity', () => {
  const { deps, state, view } = makeDeps();
  const g = new CertGate(deps);
  assert.equal(g.visible, false);
  g.showFor({
    tabId: 1,
    wc: { id: 7 },
    url: 'https://192.168.1.1/',
    code: -202,
    desc: 'ERR_CERT_AUTHORITY_INVALID',
    certError: { url: 'https://192.168.1.1/', errorCode: 'ERR_CERT_AUTHORITY_INVALID', subject: 'www.routerlogin.net', issuer: 'www.routerlogin.net' },
  });
  assert.equal(state.created, 1, 'lazy: exactly one view created');
  assert.match(state.preload, /certgate-preload\.cjs$/);
  assert.equal(state.loaded.length, 1, 'gate html loaded into the pane');
  assert.match(state.loaded[0], /cert-gate\.html$/);
  assert.equal(g.visible, true);
  assert.equal(state.removed.length, 1, 're-add pattern: remove then add above the page');
  assert.deepEqual(state.added, [view]);
  assert.equal(state.boundsSet.length, 1, 'bounds applied (visible flipped BEFORE syncBounds)');
  assert.deepEqual(state.boundsSet[0], CertGate.gateBoundsFor({ width: 1200, height: 800 }));
  assert.ok(state.sent.some((s) => s.ch === 'certgate:init' && s.payload.subject === 'www.routerlogin.net'));
  assert.deepEqual(state.events, [{
    ev: 'cert_gate_shown',
    fields: { url: 'https://192.168.1.1/', error_code: -202, subject: 'www.routerlogin.net', issuer: 'www.routerlogin.net' },
  }]);
  assert.ok(state.focused >= 1, 'gate takes focus (Esc contract)');
});

test('showFor: stash from a DIFFERENT host:port is not trusted (falls back to code/desc)', () => {
  const { deps, state } = makeDeps();
  const g = new CertGate(deps);
  g.showFor({
    tabId: 1,
    wc: { id: 7 },
    url: 'https://redirected.example/',
    code: -202,
    desc: 'ERR_CERT_AUTHORITY_INVALID',
    certError: { url: 'https://other.example/', errorCode: 'ERR_CERT_AUTHORITY_INVALID', subject: 'other.example', issuer: 'other-ca' },
  });
  const shown = state.events.find((e) => e.ev === 'cert_gate_shown');
  assert.equal(shown.fields.subject, null, 'mismatched stash subject dropped');
  assert.equal(shown.fields.issuer, null);
  const init = state.sent.find((s) => s.ch === 'certgate:init');
  assert.equal(init.payload.subject, null);
  assert.equal(init.payload.desc, 'ERR_CERT_AUTHORITY_INVALID', 'code/desc still inform the gate');
});

test('showFor: no stash → null names; no wc → no-op', () => {
  const { deps, state } = makeDeps();
  const g = new CertGate(deps);
  g.showFor({ tabId: 1, wc: { id: 3 }, url: 'https://x/', code: -201, desc: 'ERR_CERT_DATE_INVALID' });
  const shown = state.events[0];
  assert.deepEqual(shown.fields, { url: 'https://x/', error_code: -201, subject: null, issuer: null });
  const before = state.events.length;
  g.showFor({ tabId: 1, wc: null, url: 'https://x/', code: -201, desc: 'ERR_CERT_DATE_INVALID' });
  assert.equal(state.events.length, before, 'no webContents id → nothing shown, nothing emitted');
});

test('proceed: grants wc+host:port (the ONLY grant path), closes, reloads, emits decided', () => {
  const loadUrls = [];
  const wcStub = {
    loadURL: (u) => { loadUrls.push(u); return Promise.resolve(); },
  };
  const views = new Map([[1, { id: 1, view: { webContents: wcStub } }]]);
  const { deps, state } = makeDeps({ tabs: { views } });
  const g = new CertGate(deps);
  g.showFor({ tabId: 1, wc: { id: 42 }, url: 'https://192.168.1.1/', code: -202, desc: 'ERR_CERT_AUTHORITY_INVALID' });
  g.proceed();
  assert.equal(hasGrant(42, '192.168.1.1:443'), true, 'grant minted for (wcId, hostPort)');
  assert.equal(g.visible, false, 'gate closed');
  assert.deepEqual(loadUrls, ['https://192.168.1.1/'], 'original URL reloaded');
  const decided = state.events.filter((e) => e.ev === 'cert_gate_decided');
  assert.deepEqual(decided, [{ ev: 'cert_gate_decided', fields: { url: 'https://192.168.1.1/', action: 'proceed' } }]);
  const closed = state.events.filter((e) => e.ev === 'cert_gate_closed');
  assert.deepEqual(closed[closed.length - 1].fields, { reason: 'proceed' });
  dropWebContents(42); // hygiene for the module-level store
});

test('proceed with no pending (never shown / already hidden) is a no-op', () => {
  const { deps, state } = makeDeps();
  const g = new CertGate(deps);
  g.proceed();
  assert.equal(state.events.length, 0);
  g.showFor({ tabId: 1, wc: { id: 5 }, url: 'https://x/', code: -202, desc: 'E' });
  g.hide({ reason: 'esc' });
  const n = state.events.length;
  g.proceed(); // stale call after a close-contract hide — pending already cleared
  assert.equal(state.events.length, n, 'no decided event without a pending record');
  assert.equal(hasGrant(5, 'x:443'), false, 'no grant minted');
});

test('dismiss: closes without a grant, emits decided dismiss', () => {
  const { deps, state } = makeDeps();
  const g = new CertGate(deps);
  g.showFor({ tabId: 1, wc: { id: 9 }, url: 'https://x/', code: -202, desc: 'E' });
  g.dismiss();
  assert.equal(g.visible, false);
  assert.equal(hasGrant(9, 'x:443'), false, 'dismiss grants nothing');
  assert.deepEqual(state.events.filter((e) => e.ev === 'cert_gate_decided'),
    [{ ev: 'cert_gate_decided', fields: { url: 'https://x/', action: 'dismiss' } }]);
});

test('close contract — Esc (keyDown only, consumed), blur, idempotent hide', () => {
  const { deps, state } = makeDeps();
  const g = new CertGate(deps);
  g.showFor({ tabId: 1, wc: { id: 2 }, url: 'https://x/', code: -202, desc: 'E' });
  const esc = state.handlers['before-input-event'][0];
  let prevented = false;
  esc({ preventDefault: () => { prevented = true; } }, { type: 'keyDown', key: 'Escape' });
  assert.equal(g.visible, false);
  assert.equal(prevented, true);
  esc({ preventDefault: () => { throw new Error('must not fire'); } }, { type: 'keyDown', key: 'Enter' });
  g.showFor({ tabId: 1, wc: { id: 2 }, url: 'https://x/', code: -202, desc: 'E' });
  state.handlers.blur[0]();
  assert.equal(g.visible, false, 'blur closes');
  const closedEvents = state.events.filter((e) => e.ev === 'cert_gate_closed');
  assert.equal(closedEvents[closedEvents.length - 1].fields.reason, 'blur');
  g.hide({ reason: 'blur' }); // double-fire
  assert.equal(state.events.filter((e) => e.ev === 'cert_gate_closed').length, closedEvents.length, 'idempotent');
});

test('gateBoundsFor: page area below the chrome strip (pageBoundsFor parity)', () => {
  assert.deepEqual(CertGate.gateBoundsFor({ width: 1200, height: 800 }),
    { x: 0, y: 76, width: 1200, height: 800 - HEADER_H });
  assert.deepEqual(CertGate.gateBoundsFor({ width: 500, height: 50 }),
    { x: 0, y: HEADER_H, width: 500, height: 0 }, 'clamped non-negative');
  assert.deepEqual(CertGate.gateBoundsFor({}), { x: 0, y: HEADER_H, width: 0, height: 0 });
});

test('re-show replaces the pending record (last-wins) and reuses the lazy view', () => {
  const { deps, state } = makeDeps();
  const g = new CertGate(deps);
  g.showFor({ tabId: 1, wc: { id: 2 }, url: 'https://a/', code: -202, desc: 'E', certError: { url: 'https://a/', subject: 'A', issuer: 'CA' } });
  g.showFor({ tabId: 1, wc: { id: 2 }, url: 'https://b/', code: -201, desc: 'D', certError: { url: 'https://b/', subject: 'B', issuer: 'CA' } });
  assert.equal(state.created, 1, 'lazy view reused');
  assert.equal(g.pending().url, 'https://b/', 'pending is the LATEST failure');
  const showns = state.events.filter((e) => e.ev === 'cert_gate_shown');
  assert.equal(showns.length, 2);
  assert.equal(showns[1].fields.subject, 'B');
  const inits = state.sent.filter((s) => s.ch === 'certgate:init');
  assert.equal(inits[inits.length - 1].payload.url, 'https://b/');
});

test('UI failures are facts: createPane throw → cert_gate_error, never a throw; log-less safe', () => {
  const { deps, state } = makeDeps();
  const g = new CertGate(deps);
  deps.surface.view.createPane = () => { throw new Error('boom'); };
  g.showFor({ tabId: 1, wc: { id: 2 }, url: 'https://x/', code: -202, desc: 'E' });
  assert.equal(g.visible, false);
  const errs = state.events.filter((e) => e.ev === 'cert_gate_error');
  assert.equal(errs.length, 1);
  assert.match(errs[0].fields.message, /boom/);
  const g2 = new CertGate({ surface: deps.surface, win: deps.win, tabs: { views: new Map() } });
  g2.showFor({ tabId: 1, wc: { id: 3 }, url: 'https://y/', code: -202, desc: 'E' });
  g2.hide({ reason: 'esc' });
  assert.equal(g2.visible, false, 'log-less deps still function');
});

// ---- reentrancy (found live 2026-12-28: detaching a FOCUSED view fires a
// synchronous artifact blur — it double-emitted close events and, in the
// showFor remount path, cleared the JUST-SET pending: a ghost gate that
// swallowed the next Proceed). The stubs mimic Electron: removeChildView
// fires the bound blur handler synchronously. ----

function makeDetachingDeps() {
  const made = makeDeps();
  made.deps.win.contentView.removeChildView = () => {
    const h = made.state.handlers.blur[0];
    if (h) h(); // the artifact blur, exactly as Electron fired it live
  };
  return made;
}

test('hide flips visible first: the artifact blur of the detach cannot double-close', () => {
  const { deps, state } = makeDetachingDeps();
  const g = new CertGate(deps);
  g.showFor({ tabId: 1, wc: { id: 11 }, url: 'https://x/', code: -202, desc: 'E' });
  g.proceed();
  const closed = state.events.filter((e) => e.ev === 'cert_gate_closed');
  assert.deepEqual(closed.map((c) => c.fields.reason), ['proceed'],
    'exactly one close — the artifact blur must early-return');
  const decided = state.events.filter((e) => e.ev === 'cert_gate_decided');
  assert.equal(decided.length, 1, 'proceed decided exactly once');
  dropWebContents(11);
});

test('remount artifact blur suppressed: a re-show keeps its pending, no spurious closes', () => {
  const { deps, state } = makeDetachingDeps();
  const g = new CertGate(deps);
  g.showFor({ tabId: 1, wc: { id: 12 }, url: 'https://a/', code: -202, desc: 'E' });
  g.showFor({ tabId: 1, wc: { id: 12 }, url: 'https://b/', code: -201, desc: 'D' });
  assert.equal(g.visible, true, 'still mounted after the remount');
  assert.equal(g.pending().url, 'https://b/', 'pending is the fresh record, not cleared by the artifact blur');
  assert.ok(!state.events.some((e) => e.ev === 'cert_gate_closed'),
    'no spurious closes during mount/remount');
  g.dismiss();
  assert.deepEqual(state.events.filter((e) => e.ev === 'cert_gate_closed').map((c) => c.fields.reason),
    ['dismiss']);
  assert.equal(hasGrant(12, 'a:443'), false, 'no grant anywhere in the flow');
});
