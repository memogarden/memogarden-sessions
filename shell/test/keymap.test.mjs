import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  DEFAULT_KEYMAP, MENU_SECTIONS, loadKeymap, buildMenuSpec, configPath,
  HELD_TAB_POLICY, heldTabPolicyOf, resolveKeymapInput, resolveKeymapMatch,
  displayAccelerator,
} = require('../src/keymap.cjs');

test('defaults: every action has at least one accelerator; sections reference known actions', () => {
  for (const [action, accs] of Object.entries(DEFAULT_KEYMAP)) {
    assert.ok(Array.isArray(accs) && accs.length >= 1, action + ' has bindings');
  }
  for (const entry of MENU_SECTIONS) {
    if (entry[0] === 'sep') continue;
    for (const action of entry) assert.ok(action in DEFAULT_KEYMAP, 'section action ' + action + ' exists');
  }
});

test('loadKeymap: absent config → defaults, loaded=false', () => {
  const km = loadKeymap(path.join(os.tmpdir(), 'nope-' + Date.now(), 'keymap.json'));
  assert.equal(km.loaded, false);
  assert.deepEqual(km.map, DEFAULT_KEYMAP);
});

test('loadKeymap: user binding REPLACES the action (single string or array)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terr-km-'));
  const p = path.join(dir, 'keymap.json');
  fs.writeFileSync(p, JSON.stringify({
    shortcuts: { back: 'Ctrl+B', forward: ['Ctrl+F', 'Alt+F'] },
  }));
  const km = loadKeymap(p);
  assert.deepEqual(km.map.back, ['Ctrl+B']);            // string → wrapped
  assert.deepEqual(km.map.forward, ['Ctrl+F', 'Alt+F']); // array → as-is
  assert.deepEqual(km.map.reload, DEFAULT_KEYMAP.reload); // untouched action keeps defaults
  fs.rmSync(dir, { recursive: true, force: true });
});

test('loadKeymap: null unbinds; unknown actions ignored with a warning', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terr-km2-'));
  const p = path.join(dir, 'keymap.json');
  fs.writeFileSync(p, JSON.stringify({
    shortcuts: { devtools: null, not_an_action: 'Ctrl+Q', reload: [] },
  }));
  const km = loadKeymap(p);
  assert.deepEqual(km.map.devtools, []);
  assert.deepEqual(km.map.reload, []);
  assert.deepEqual(km.map.new_tab, DEFAULT_KEYMAP.new_tab);
  assert.equal(km.warnings.length, 1);
  assert.match(km.warnings[0], /not_an_action/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('loadKeymap: invalid JSON → defaults + warning, never throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terr-km3-'));
  const p = path.join(dir, 'keymap.json');
  fs.writeFileSync(p, '{ this is not json');
  const km = loadKeymap(p);
  assert.equal(km.loaded, false);
  assert.deepEqual(km.map, DEFAULT_KEYMAP);
  assert.equal(km.warnings.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('buildMenuSpec: ordered items with ids, separators preserved, unbound actions omitted', () => {
  const km = { ...DEFAULT_KEYMAP, devtools: [], reload: ['F12'] };
  const spec = buildMenuSpec(km);
  const actions = spec.filter((i) => i.action).map((i) => i.action);
  assert.ok(!actions.includes('devtools'), 'unbound action yields no items');
  assert.ok(actions.includes('back') && actions.includes('tab_8') && actions.includes('last_tab'));
  const first = spec.find((i) => i.action === 'back');
  assert.equal(first.accelerators[0], 'Alt+Left');
  assert.match(first.id, /^back#Alt\+Left$/);
  assert.ok(spec.some((i) => i.type === 'separator'), 'separators preserved');
});

test('find (Ctrl+F): shipped binding + menu item (the find-in-page slice)', () => {
  assert.deepEqual(DEFAULT_KEYMAP.find, ['CmdOrCtrl+F']);
  const spec = buildMenuSpec(DEFAULT_KEYMAP, MENU_SECTIONS);
  const items = spec.filter((i) => i.action === 'find');
  assert.equal(items.length, 1);
  assert.equal(items[0].label, 'Find in page…');
  assert.deepEqual(items[0].accelerators, ['CmdOrCtrl+F']);
});

// ---- Held-tab gate (held-hotkeys slice): policy coverage + resolver ----

// Test-side inverse of the accelerator grammar: build a before-input-event-
// shaped input for a registry accelerator. Deliberately independent of
// keymap.cjs internals — an unknown token here fails loudly instead of
// silently agreeing with the code under test.
const KEY_TOKEN_AS_DOM = {
  Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown',
  PgUp: 'PageUp', PgDn: 'PageDown', Plus: '+',
};
function syntheticInput(acc, over = {}) {
  const parts = acc.split('+');
  const keyTok = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  const input = {
    type: 'keyDown',
    key: /^[a-z]$/i.test(keyTok) ? keyTok.toLowerCase() : (KEY_TOKEN_AS_DOM[keyTok] || keyTok),
    ctrl: false, alt: false, meta: false, shift: false, isAutoRepeat: false,
  };
  for (const m of mods) {
    if (m === 'CmdOrCtrl' || m === 'CommandOrControl' || m === 'Ctrl' || m === 'Control') input.ctrl = true;
    else if (m === 'Alt') input.alt = true;
    else if (m === 'Shift') input.shift = true;
    else if (m === 'Meta' || m === 'Command' || m === 'Cmd') input.meta = true;
    else throw new Error('test inverse map lacks modifier: ' + m);
  }
  Object.assign(input, over);
  return input;
}

test('held-tab policy coverage pin: every keymap action classified exactly once; fail-safe block', () => {
  assert.deepEqual(
    Object.keys(HELD_TAB_POLICY).sort(),
    Object.keys(DEFAULT_KEYMAP).sort(),
    'HELD_TAB_POLICY must cover DEFAULT_KEYMAP exactly (adding an action without a policy entry fails here)'
  );
  for (const [action, verdict] of Object.entries(HELD_TAB_POLICY)) {
    assert.ok(verdict === 'block' || verdict === 'allow', action + ' verdict is block|allow');
    assert.equal(heldTabPolicyOf(action), verdict);
  }
  assert.equal(heldTabPolicyOf('not_an_action'), 'block', 'unclassified action fails safe to block');
});

test('registry self-consistency: EVERY action × EVERY binding resolves; perturbations do not', () => {
  for (const [action, bindings] of Object.entries(DEFAULT_KEYMAP)) {
    for (const acc of bindings) {
      assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, syntheticInput(acc)), action,
        action + ' binding ' + acc + ' must resolve to itself');
      // Perturbations: drop a modifier, add Shift where the binding has
      // none, swap a digit. "null or a different action" is the honest
      // contract — dropping Ctrl from Ctrl+F5 lands on reload's F5, and
      // Ctrl+0's digit swap lands on tab_1 — both are NOT the perturbed
      // action, which is the point.
      const parts = acc.split('+');
      const modCount = parts.length - 1;
      if (modCount > 0) {
        const dropped = parts.filter((_, i) => i > 0).join('+'); // drop the FIRST modifier
        const got = resolveKeymapInput(DEFAULT_KEYMAP, syntheticInput(dropped));
        assert.notEqual(got, action, action + ' binding ' + acc + ': modifier drop must not resolve to ' + action);
      }
      if (!parts.includes('Shift') && KEY_TOKEN_AS_DOM[parts[parts.length - 1]] !== '+') {
        // '+' is exempt: Shift is implied by the key itself (Shift+= on US
        // layouts) and dropped on both sides by design.
        const shifted = syntheticInput(acc, { shift: true });
        const gotShift = resolveKeymapInput(DEFAULT_KEYMAP, shifted);
        assert.notEqual(gotShift, action, action + ' binding ' + acc + ': added Shift must not resolve to ' + action);
      }
      if (/^\d$/.test(parts[parts.length - 1])) {
        const swapped = parts.slice(0, -1).join('+')
          + '+' + (parts[parts.length - 1] === '0' ? '1' : '0');
        const gotSwap = resolveKeymapInput(DEFAULT_KEYMAP, syntheticInput(swapped));
        assert.notEqual(gotSwap, action, action + ' binding ' + acc + ': digit swap must not resolve to ' + action);
      }
    }
  }
});

test('tricky pairs resolve distinctly (Ctrl+R family, Ctrl+T family, arrows, PgDn, F5, digits, zoom keys)', () => {
  const I = (key, mods = {}) => ({ type: 'keyDown', key, ctrl: false, alt: false, meta: false, shift: false, ...mods });
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('r', { ctrl: true })), 'reload');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('R', { ctrl: true, shift: true })), 'hard_reload');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('F5')), 'reload');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('F5', { ctrl: true })), 'hard_reload');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('t', { ctrl: true })), 'new_tab');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('T', { ctrl: true, shift: true })), 'reopen_closed');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('ArrowLeft', { alt: true })), 'back');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('ArrowRight', { alt: true })), 'forward');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('PageDown', { ctrl: true })), 'next_tab');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('PageUp', { ctrl: true })), 'prev_tab');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('Tab', { ctrl: true })), 'next_tab');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('Tab', { ctrl: true, shift: true })), 'prev_tab');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('1', { ctrl: true })), 'tab_1');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('9', { ctrl: true })), 'last_tab');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('0', { ctrl: true })), 'zoom_reset');
  // zoom's exact key strings, read from source: '=' and 'Plus' are two
  // distinct bindings; the physical Ctrl+Plus (Shift+=) matches 'Plus'
  // because Shift is implied by the key itself (dropped on both sides).
  assert.deepEqual(DEFAULT_KEYMAP.zoom_in.sort(), ['CmdOrCtrl+=', 'CmdOrCtrl+Plus'].sort());
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('=', { ctrl: true })), 'zoom_in');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('+', { ctrl: true })), 'zoom_in');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('+', { ctrl: true, shift: true })), 'zoom_in');
  assert.deepEqual(DEFAULT_KEYMAP.zoom_out, ['CmdOrCtrl+-']);
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('-', { ctrl: true })), 'zoom_out');
  // case-insensitivity of letter keys (before-input-event keys lowercase)
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, I('w', { ctrl: true })), 'close_tab');
  // LIVE FIELD NAME (found in the held-hotkeys smoke 2026-12-28): Electron's
  // real before-input-event spells the modifier `control`, not the
  // documented `ctrl` — both spellings must resolve identically.
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, { type: 'keyDown', key: 'w', control: true }), 'close_tab');
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, { type: 'keyDown', key: 'r', control: true, shift: true }), 'hard_reload');
  // keyUp never resolves to a pass-worthy identity difference: the resolver
  // is type-agnostic (the decision owns typing) — same action on keyUp.
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, { type: 'keyUp', key: 'w', ctrl: true }), 'close_tab');
  // non-input / missing-key shapes resolve null (shield fail-safe)
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, null), null);
  assert.equal(resolveKeymapInput(null, I('r', { ctrl: true })), null);
  assert.equal(resolveKeymapInput(DEFAULT_KEYMAP, { type: 'keyDown' }), null);
});

test('user-rebound map honored: replacement binding resolves; the old key is unbound (consumed raw)', () => {
  const replaced = { ...DEFAULT_KEYMAP, new_tab: ['Ctrl+B'] };
  assert.equal(resolveKeymapInput(replaced, syntheticInput('Ctrl+B')), 'new_tab');
  assert.equal(resolveKeymapInput(replaced, syntheticInput('CmdOrCtrl+T')), null,
    'the replaced-away default binding must NOT resolve (raw key, consumed)');
  const unbound = { ...DEFAULT_KEYMAP, reload: [], devtools: null };
  assert.equal(resolveKeymapInput(unbound, syntheticInput('F5')), null, 'unbound action: F5 is raw input');
  assert.equal(resolveKeymapInput(unbound, syntheticInput('CmdOrCtrl+R')), null);
  assert.equal(resolveKeymapInput(unbound, syntheticInput('F12')), null);
  assert.equal(resolveKeymapInput(unbound, syntheticInput('CmdOrCtrl+Shift+I')), null);
  // every binding of an action matches (buildMenuSpec ships each as an accelerator)
  assert.equal(resolveKeymapMatch(DEFAULT_KEYMAP, syntheticInput('F5')).binding, 'F5');
  assert.equal(resolveKeymapMatch(DEFAULT_KEYMAP, syntheticInput('CmdOrCtrl+R')).binding, 'CmdOrCtrl+R');
  // display form: CmdOrCtrl resolved for the platform, Control shortened
  assert.match(displayAccelerator('CmdOrCtrl+W'), /^(Ctrl|Cmd)\+W$/);
  assert.match(displayAccelerator('Control+Tab'), /^(Ctrl|Cmd)\+Tab$/);
});
