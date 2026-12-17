import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { SaveModal, MODAL_W, MODAL_H, HEADER_H } = require('../src/savemodal.cjs');

/** Plain-node stub deps (no electron): savemodal.cjs touches only the
 *  surface seam + path, so the state-machine decisions pin here. Records
 *  events, IPC sends, contentView add/remove order, bounds, and the
 *  webContents event handlers the close contract binds. */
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
  };
  const view = {
    webContents: {
      on: (ev, cb) => { (state.handlers[ev] = state.handlers[ev] || []).push(cb); },
      send: (ch, payload) => state.sent.push({ ch, payload }),
      loadFile: () => {},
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
  };
  return { deps, state, view };
}

const NAME = 'Foo-20261217T093015.mhtml';

test('show: lazy view via the createPane seam, above the page, visible before bounds, opened event', () => {
  const { deps, state, view } = makeDeps();
  const m = new SaveModal(deps);
  assert.equal(m.visible, false);
  m.show({ name: NAME });
  assert.equal(state.created, 1, 'lazy: exactly one view created');
  assert.match(state.preload, /savemodal-preload\.cjs$/);
  assert.equal(m.visible, true);
  // pane.cjs re-add pattern: removeChildView then addChildView (after the
  // active page view → paints above the page)
  assert.equal(state.removed.length, 1);
  assert.deepEqual(state.added, [view]);
  // visible flipped BEFORE syncBounds — the dead-⤓ lesson: bounds actually
  // applied (syncBounds early-returns while hidden)
  assert.equal(state.boundsSet.length, 1);
  assert.deepEqual(state.boundsSet[0], SaveModal.modalBoundsFor({ width: 1200, height: 800 }));
  // planner prefill reaches the renderer + the diagnostic event
  assert.ok(state.sent.some((s) => s.ch === 'savemodal:init' && s.payload.name === NAME));
  assert.deepEqual(state.events, [{ ev: 'save_modal_opened', fields: { name: NAME } }]);
  assert.equal(state.focused, 1, 'modal takes focus (name field + Esc contract)');
});

test('hide: detaches, emits closed with the reason, idempotent (no double event)', () => {
  const { deps, state } = makeDeps();
  const m = new SaveModal(deps);
  m.show({});
  m.hide({ reason: 'esc' });
  assert.equal(m.visible, false);
  const closed = state.events.filter((e) => e.ev === 'save_modal_closed');
  assert.equal(closed.length, 1);
  assert.deepEqual(closed[0].fields, { reason: 'esc' });
  m.hide({ reason: 'blur' }); // close contract may double-fire
  assert.equal(state.events.filter((e) => e.ev === 'save_modal_closed').length, 1);
  m.hide(); // reasonless hide fine too
  assert.equal(state.events.filter((e) => e.ev === 'save_modal_closed').length, 1);
});

test('syncBounds: no-ops while hidden (never sets stale bounds on a detached view)', () => {
  const { deps, state } = makeDeps();
  const m = new SaveModal(deps);
  m.syncBounds();
  assert.equal(state.boundsSet.length, 0);
  m.show({});
  m.syncBounds();
  assert.equal(state.boundsSet.length, 2);
});

test('close contract — Esc: keyDown Escape closes + preventDefault; other keys/up-strokes pass', () => {
  const { deps, state } = makeDeps();
  const m = new SaveModal(deps);
  m.show({});
  const esc = state.handlers['before-input-event'][0];
  let prevented = false;
  esc({ preventDefault: () => { prevented = true; } }, { type: 'keyDown', key: 'Escape' });
  assert.equal(m.visible, false);
  assert.equal(prevented, true, 'Escape is consumed, never reaches the page');
  m.show({});
  esc({ preventDefault: () => { throw new Error('must not fire'); } }, { type: 'keyDown', key: 'Enter' });
  esc({ preventDefault: () => { throw new Error('must not fire'); } }, { type: 'keyUp', key: 'Escape' });
  assert.equal(m.visible, true, 'only keyDown Escape closes');
});

test('close contract — blur closes', () => {
  const { deps, state } = makeDeps();
  const m = new SaveModal(deps);
  m.show({});
  state.handlers.blur[0]();
  assert.equal(m.visible, false);
  const closed = state.events.filter((e) => e.ev === 'save_modal_closed');
  assert.deepEqual(closed[closed.length - 1].fields, { reason: 'blur' });
});

test('re-show reuses the lazy view (created once), re-adds above the page, re-emits opened', () => {
  const { deps, state } = makeDeps();
  const m = new SaveModal(deps);
  m.show({ name: 'A' });
  m.hide({});
  m.show({ name: 'B' });
  assert.equal(state.created, 1);
  assert.equal(state.added.length, 2);
  const opened = state.events.filter((e) => e.ev === 'save_modal_opened');
  assert.equal(opened.length, 2);
  assert.deepEqual(opened[1].fields, { name: 'B' });
  const inits = state.sent.filter((s) => s.ch === 'savemodal:init');
  assert.ok(inits.some((s) => s.payload.name === 'B'), 'fresh prefill on reopen');
  // close-contract bindings registered once (at creation), not per-show
  assert.equal(state.handlers['before-input-event'].length, 1);
  assert.equal(state.handlers.blur.length, 1);
});

test('modeFor: R2 decision table (bundle default wins; assets sub-checkbox distinguishes html modes)', () => {
  assert.equal(SaveModal.modeFor({ bundle: true, assets: true }), 'mhtml');
  assert.equal(SaveModal.modeFor({ bundle: true, assets: false }), 'mhtml');
  assert.equal(SaveModal.modeFor({ bundle: false, assets: false }), 'html');
  assert.equal(SaveModal.modeFor({ bundle: false, assets: true }), 'html+assets');
  assert.equal(SaveModal.modeFor({}), 'html', 'no bundle radio → not bundled');
  assert.equal(SaveModal.modeFor(null), 'html');
});

test('modalBoundsFor: centered dialog below the chrome strip', () => {
  const b = SaveModal.modalBoundsFor({ x: 0, y: 0, width: 1200, height: 800 });
  assert.equal(b.width, MODAL_W);
  assert.equal(b.height, MODAL_H);
  assert.equal(b.x, Math.round((1200 - MODAL_W) / 2));
  assert.equal(b.y, Math.round(HEADER_H + (800 - HEADER_H - MODAL_H) / 2));
});

test('modalBoundsFor: clamped into the content area (tiny window, huge window, zero bounds)', () => {
  const tiny = SaveModal.modalBoundsFor({ width: 300, height: 200 });
  assert.equal(tiny.width, 280); // 300 - 2*MARGIN
  assert.equal(tiny.height, 104); // (200 - HEADER_H) - 2*MARGIN
  assert.equal(tiny.x, 10);
  assert.ok(tiny.y >= HEADER_H);
  const huge = SaveModal.modalBoundsFor({ width: 3000, height: 2000 });
  assert.equal(huge.width, MODAL_W);
  assert.equal(huge.x, Math.round((3000 - MODAL_W) / 2));
  assert.equal(huge.y, Math.round(HEADER_H + (2000 - HEADER_H - MODAL_H) / 2));
  const zero = SaveModal.modalBoundsFor({});
  for (const v of [zero.x, zero.y, zero.width, zero.height]) assert.ok(v >= 0, 'no negative bounds');
});

test('UI failures are facts: log-less deps never throw; errors emit save_modal_error', () => {
  const { deps, state } = makeDeps();
  const m = new SaveModal(deps);
  // a show failure (createPane throws) → save_modal_error, never a throw
  deps.surface.view.createPane = () => { throw new Error('boom'); };
  m.show({ name: 'x' });
  assert.equal(m.visible, false);
  const errs = state.events.filter((e) => e.ev === 'save_modal_error');
  assert.equal(errs.length, 1);
  assert.match(errs[0].fields.message, /boom/);
  // no log at all → still silent-safe
  const m2 = new SaveModal({ surface: deps.surface, win: deps.win });
  m2.hide({});
  assert.equal(m2.visible, false);
});
