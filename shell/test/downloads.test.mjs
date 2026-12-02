import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createTracker } = require('../src/downloads.cjs');

function trackerWithHistory(history, scopeRef = null, onChanged = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-tracker-test-'));
  if (history) fs.writeFileSync(path.join(dir, 'events.jsonl'), history);
  return createTracker({ sessionDir: dir, scopeRef, onChanged });
}

test('tracker: begin → progress → captured with scope label and badge reset', () => {
  let last = null;
  const t = trackerWithHistory(null, 'Finances', (s) => { last = s; });
  t.begin({ id: '1', filename: 'report.pdf', url: 'https://x/r' });
  t.progress({ id: '1', received: 250, total: 1000 });
  const mid = t.snapshot();
  assert.equal(mid.active.length, 1);
  assert.equal(mid.badge.active, 1);
  assert.equal(mid.badge.pct, 25);
  t.done({ id: '1', filename: 'report.pdf', size: 1000, sha256: 'f'.repeat(64), actor: 'operator' });
  const s = t.snapshot();
  assert.equal(s.active.length, 0);
  assert.equal(s.completed[0].state, 'captured');
  assert.equal(s.completed[0].scopeLabel, 'Finances');
  assert.equal(s.completed[0].dup, false);
  assert.equal(s.badge.active, 0);
  assert.ok(last, 'onChanged fired');
});

test('tracker: unknown total renders an indeterminate badge, not 100%', () => {
  const t = trackerWithHistory(null);
  t.begin({ id: '1', filename: 'stream.bin', url: 'https://x/s' });
  t.progress({ id: '1', received: 4000, total: 0 });
  assert.equal(t.snapshot().badge.pct, null);
  assert.equal(t.snapshot().badge.active, 1);
});

test('tracker: same-session re-download is marked dup from hydrated shas', () => {
  const hist = JSON.stringify({ event: 'download_captured', sha256: 'abc123' }) + '\n';
  const t = trackerWithHistory(hist);
  assert.ok(t.capturedShas.has('abc123'), 'sha hydrated from events.jsonl tail');
  t.begin({ id: '1', filename: 'again.pdf', url: 'https://x/a' });
  t.done({ id: '1', filename: 'again.pdf', size: 5, sha256: 'abc123' });
  assert.equal(t.snapshot().completed[0].dup, true, 'marked as re-download');
});

test('tracker: failed downloads land in completed with failState', () => {
  const t = trackerWithHistory(null);
  t.begin({ id: '1', filename: 'big.zip', url: 'https://x/b' });
  t.failed({ id: '1', filename: 'big.zip', url: 'https://x/b', state: 'cancelled' });
  const s = t.snapshot();
  assert.equal(s.active.length, 0);
  assert.equal(s.completed[0].state, 'failed');
  assert.equal(s.completed[0].failState, 'cancelled');
});

test('tracker: completed list is newest-first and capped at 20', () => {
  const t = trackerWithHistory(null);
  for (let i = 0; i < 25; i++) {
    t.begin({ id: 'id' + i, filename: 'f' + i + '.pdf', url: null });
    t.done({ id: 'id' + i, filename: 'f' + i + '.pdf', size: i, sha256: 'sha' + i });
  }
  const s = t.snapshot();
  assert.equal(s.completed.length, 20);
  assert.equal(s.completed[0].filename, 'f24.pdf', 'newest first');
  assert.equal(s.completed[19].filename, 'f5.pdf');
});
