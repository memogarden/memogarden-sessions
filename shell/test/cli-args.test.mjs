// CLI arg-handling guards (issue #14): help everywhere, dash-name refusal.
// Plain CLI spawns against a throwaway --root — no daemon, no electron.
// The footgun of record: `terrarium open --help` used to mint and LAUNCH
// a session literally named "--help" (2026-11-30); the guard below must
// refuse it before any manifest or spawn happens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(shellDir, 'bin', 'terrarium.js');
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

test('help: bare invocation prints usage, exits 0', () => {
  const r = run();
  assert.equal(r.status, 0);
  assert.match(r.stdout, /terrarium — the memogarden-sessions session shell/);
});

test('help: -h / --help / help verb all print usage, exit 0', () => {
  for (const h of ['-h', '--help', 'help']) {
    const r = run(h);
    assert.equal(r.status, 0, h + ' exit code');
    assert.match(r.stdout, /Usage|usage|create <name>/, h + ' printed usage');
  }
});

test('help: --help AFTER a verb is refused as a name (the open footgun)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-cliargs-'));
  try {
    const r = run('open', '--help', '--root', root);
    assert.equal(r.status, 1, 'flag-looking name refused');
    assert.match(r.stderr, /looks like a flag/, 'pointed refusal message');
    assert.equal(fs.existsSync(path.join(root, '--help')), false, 'NO session minted');
    // close/other verbs get the same guard
    const r2 = run('close', '--force', '--root', root);
    assert.equal(r2.status, 1);
    assert.match(r2.stderr, /looks like a flag/);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test('names: leading-dash names refused everywhere, mid-name dashes fine', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-cliargs-'));
  try {
    const r = run('create', '-weird', '--root', root);
    assert.equal(r.status, 1, 'single-dash name refused');
    const r2 = run('snapshot', '--tab-1', '1', '--root', root);
    assert.equal(r2.status, 1, 'double-dash name refused');
    // a normal dashed name still works (create is pure filesystem)
    const ok = run('create', 's-20261130021738', '--root', root);
    assert.equal(ok.status, 0, 'mid-name dashes accepted: ' + ok.stderr);
    assert.ok(fs.existsSync(path.join(root, 's-20261130021738')));
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test('unknown verb / unknown option: usage + exit 1', () => {
  const r = run('frobnicate');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown verb: frobnicate/);
  const r2 = run('--version');
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /unknown option: --version/);
});

test('cull keeps its own --expired sweep form (not caught by the name guard)', () => {
  // no matching sessions in an empty root — the sweep completes exit 0
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-cliargs-'));
  try {
    const r = run('cull', '--expired', '30', '--yes', '--root', root);
    assert.equal(r.status, 0, 'cull --expired untouched by the guard: ' + r.stderr);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});
