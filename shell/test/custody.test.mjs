import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const custody = require('../src/custody.cjs');
const { attach, safeName, uniqueTarget, sweepStaleParts } = custody;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'custody-test-'));
}

/** Fake DownloadItem: setSavePath lands at `path`; done(state) completes. */
class FakeItem {
  constructor(name, extra = {}) {
    this._name = name;
    Object.assign(this, extra);
    this.savePath = null;
    this._doneCbs = [];
  }
  getFilename() { return this._name; }
  setSavePath(p) { this.savePath = p; }
  once(_ev, cb) { this._doneCbs.push(cb); }
  async done(state = 'completed') {
    if (state === 'completed' && this.savePath && !fs.existsSync(this.savePath)) {
      fs.writeFileSync(this.savePath, this._body || 'body');
    }
    for (const cb of this._doneCbs) await cb({}, state);
  }
}

/** Fake session EventEmitter that records will-download handlers. */
function fakeSession() {
  const handlers = {};
  return {
    on(ev, cb) { handlers[ev] = cb; },
    willDownload(item, wc) { return handlers['will-download']({}, item, wc); },
  };
}

function fakeLog() {
  const events = [];
  return { events, emit(ev, fields) { events.push({ event: ev, fields }); }, session: 'scratch', machine: 'test' };
}

test('setSavePath stages as .part and promotes atomically on completion', async () => {
  const dir = tmpDir();
  const sess = fakeSession();
  const log = fakeLog();
  const broadcasts = [];
  attach(sess, dir, log, () => ({ actor: 'operator', tab: 3 }), (f) => broadcasts.push(f));

  const item = new FakeItem('report.pdf');
  sess.willDownload(item, { getURL: () => 'https://example.com/report.pdf', getTitle: () => 'Reports' });
  assert.equal(item.savePath, path.join(dir, 'report.pdf.part'));
  assert.equal(fs.existsSync(path.join(dir, 'report.pdf.part')), false, 'nothing written yet');

  await item.done('completed');
  assert.equal(fs.existsSync(path.join(dir, 'report.pdf.part')), false, 'staged file promoted');
  assert.equal(fs.existsSync(path.join(dir, 'report.pdf')), true, 'final file in place');

  const cap = log.events.find((e) => e.event === 'download_captured');
  assert.ok(cap, 'download_captured emitted');
  assert.equal(cap.fields.filename, 'report.pdf', 'event carries the FINAL name (drain correlation)');
  assert.equal(cap.fields.actor, 'operator');
  assert.equal(cap.fields.tab, 3);
  assert.equal(cap.fields.page_url, 'https://example.com/report.pdf');
  assert.equal(cap.fields.page_title, 'Reports');
  assert.equal(cap.fields.size, 4);
  assert.match(cap.fields.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(broadcasts, [{ type: 'event', event: 'download_captured' }]);
});

test('agent-held tab downloads resolve actor=agent', async () => {
  const dir = tmpDir();
  const sess = fakeSession();
  const log = fakeLog();
  attach(sess, dir, log, (wc) => (wc && wc.id === 7 ? { actor: 'agent', tab: 2 } : { actor: 'operator', tab: null }));

  const item = new FakeItem('doc.pdf');
  sess.willDownload(item, { id: 7, getURL: () => 'https://x/y', getTitle: () => 't' });
  await item.done('completed');
  assert.equal(log.events.find((e) => e.event === 'download_captured').fields.actor, 'agent');
});

test('failed download removes the staged .part and emits download_failed', async () => {
  const dir = tmpDir();
  const sess = fakeSession();
  const log = fakeLog();
  attach(sess, dir, log, () => ({ actor: 'operator', tab: null }));

  const item = new FakeItem('big.zip');
  sess.willDownload(item, { getURL: () => 'https://x/big.zip', getTitle: () => '' });
  fs.writeFileSync(item.savePath, 'partial'); // in-flight bytes
  await item.done('cancelled');

  assert.equal(fs.existsSync(item.savePath), false, 'staged partial removed');
  const fail = log.events.find((e) => e.event === 'download_failed');
  assert.ok(fail, 'download_failed emitted');
  assert.equal(fail.fields.filename, 'big.zip');
  assert.equal(fs.existsSync(path.join(dir, 'big.zip')), false, 'no final file');
});

test('uniqueTarget treats a name whose .part exists as occupied', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'file.pdf.part'), 'in-flight');
  assert.equal(uniqueTarget(dir, 'file.pdf'), path.join(dir, 'file (1).pdf'));
  assert.equal(uniqueTarget(dir, 'fresh.pdf'), path.join(dir, 'fresh.pdf'));
});

test('attach sweeps stale crashed-shell .part leftovers', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'old.pdf.part'), 'crashed');
  const sess = fakeSession();
  attach(sess, dir, fakeLog(), () => ({ actor: 'operator', tab: null }));
  assert.equal(fs.existsSync(path.join(dir, 'old.pdf.part')), false, 'stale part swept');
  // and the freed name is claimable again
  assert.equal(uniqueTarget(dir, 'old.pdf'), path.join(dir, 'old.pdf'));
});

test('safeName passthrough still holds', () => {
  assert.equal(safeName('../../etc/passwd'), 'passwd');
  assert.equal(safeName(''), 'download');
});
