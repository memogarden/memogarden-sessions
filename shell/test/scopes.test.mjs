// scopes.cjs — the picker's config contract (mirror of keymap.test.mjs's
// discipline): XDG path resolution, absent file, good file, wrong shape,
// invalid JSON, junk entries. Pure node — no electron, no display.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { configPath, loadScopes } = require('../src/scopes.cjs');

test('configPath honors TERRARIUM_CONFIG_DIR over XDG over ~/.config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-scopes-cfg-'));
  try {
    process.env.TERRARIUM_CONFIG_DIR = dir;
    assert.equal(configPath(), path.join(dir, 'terrarium', 'scopes.json'));
    delete process.env.TERRARIUM_CONFIG_DIR;
    process.env.XDG_CONFIG_HOME = dir;
    assert.equal(configPath(), path.join(dir, 'terrarium', 'scopes.json'));
  } finally {
    delete process.env.XDG_CONFIG_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('absent config → empty list, no warnings, loaded:false', () => {
  const r = loadScopes('/nonexistent/scopes.json');
  assert.deepEqual(r.scopes, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.loaded, false);
});

test('well-formed config → trimmed string scopes, loaded:true', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-scopes-'));
  const p = path.join(dir, 'scopes.json');
  fs.writeFileSync(p, JSON.stringify({ scopes: ['Finances', '  Household  ', 'NS'] }));
  try {
    const r = loadScopes(p);
    assert.deepEqual(r.scopes, ['Finances', 'Household', 'NS']);
    assert.deepEqual(r.warnings, []);
    assert.equal(r.loaded, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('wrong shape (no scopes array) → warning + empty, loaded:true', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-scopes-'));
  const p = path.join(dir, 'scopes.json');
  fs.writeFileSync(p, JSON.stringify({ labels: ['oops'] }));
  try {
    const r = loadScopes(p);
    assert.deepEqual(r.scopes, []);
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /no "scopes" array/);
    assert.equal(r.loaded, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('invalid JSON → warning + empty list (never throws)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-scopes-'));
  const p = path.join(dir, 'scopes.json');
  fs.writeFileSync(p, '{not json');
  try {
    const r = loadScopes(p);
    assert.deepEqual(r.scopes, []);
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /config unreadable/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('non-string / empty entries are skipped with a warning', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-scopes-'));
  const p = path.join(dir, 'scopes.json');
  fs.writeFileSync(p, JSON.stringify({ scopes: ['Finances', 42, '', null, 'NS'] }));
  try {
    const r = loadScopes(p);
    assert.deepEqual(r.scopes, ['Finances', 'NS']);
    assert.equal(r.warnings.length, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
