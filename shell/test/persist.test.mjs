import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const persist = require('../src/persist.cjs');

test('canonical mirrors python json.dumps(manifest, sort_keys=True)', () => {
  const m = { name: 'uob', seq: 3, tags: { b: 1, a: [2, 'x'] }, z: null, flag: true };
  assert.equal(
    persist.canonical(m),
    '{"flag": true, "name": "uob", "seq": 3, "tags": {"a": [2, "x"], "b": 1}, "z": null}'
  );
});

test('ensure_ascii escapes non-ASCII like python', () => {
  assert.equal(persist.ensureAscii('café'), 'caf\\u00e9');
  assert.equal(persist.ensureAscii('★'), '\\u2605');
});

test('session etag matches a real python json.dumps hash', () => {
  const py = spawnPython();
  if (!py.ok) return console.log('skipping (no python3):', py.err);
  const m = {
    name: 'finance', machine: 'js-xiaomi', state: 'dehydrated', seq: 42,
    created_at: '2026-11-28T09:00:00+00:00', tabs: [{ entries: [{ url: 'https://example.com', title: 'Example' }], index: 0 }],
  };
  assert.equal(persist.sessionEtag(m), py.out.trim());
});

function spawnPython() {
  const code = 'import json,sys,hashlib;'
    + 'm=json.loads(sys.stdin.read());'
    + 'print(hashlib.sha256(json.dumps(m, sort_keys=True, default=str).encode()).hexdigest())';
  const r = require('node:child_process').spawnSync('python3', ['-c', code], {
    input: JSON.stringify({ name: 'finance', machine: 'js-xiaomi', state: 'dehydrated', seq: 42,
      created_at: '2026-11-28T09:00:00+00:00', tabs: [{ entries: [{ url: 'https://example.com', title: 'Example' }], index: 0 }] }),
    encoding: 'utf8',
  });
  return r.status === 0 ? { ok: true, out: r.stdout } : { ok: false, err: r.stderr };
}

test('manifest write/read round-trip is atomic and stable', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-manifest-'));
  const m = { name: 'smoke', state: 'open', pid: process.pid, seq: 7 };
  persist.writeManifest(d, m);
  assert.deepEqual(persist.readManifest(d), m);
  assert.equal(persist.pidAlive(m.pid), true);
  assert.equal(persist.pidAlive(999999999), false);
  assert.equal(persist.pidAlive(null), false);
  fs.rmSync(d, { recursive: true, force: true });
});

test('cache purge removes cache dirs, keeps everything else', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-purge-'));
  for (const layout of [
    ['Cache', 'data_0'],
    ['Partitions', 'main', 'Code Cache', 'js'],
    ['Partitions', 'main', 'Local Storage', 'leveldb', '000003.log'],
    ['Cookies'],
  ]) {
    const p = path.join(d, ...layout);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'x');
  }
  persist.purgeCaches(d);
  assert.equal(fs.existsSync(path.join(d, 'Cache')), false);
  assert.equal(fs.existsSync(path.join(d, 'Partitions', 'main', 'Code Cache')), false);
  assert.equal(fs.existsSync(path.join(d, 'Partitions', 'main', 'Local Storage', 'leveldb', '000003.log')), true);
  assert.equal(fs.existsSync(path.join(d, 'Cookies')), true);
  fs.rmSync(d, { recursive: true, force: true });
});
