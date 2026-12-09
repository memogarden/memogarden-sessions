import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { DEFAULT_KEYMAP, MENU_SECTIONS, loadKeymap, buildMenuSpec, configPath } = require('../src/keymap.cjs');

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
