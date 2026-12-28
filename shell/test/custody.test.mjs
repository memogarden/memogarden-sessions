import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const custody = require('../src/custody.cjs');
const { attach, safeName, uniqueTarget, sweepStaleParts, consumePendingAnnotation } = custody;

// Every suite run used to leak its mkdtemp dir into /tmp (492 swept 12-12).
const tmpDirs = [];
function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'custody-test-'));
  tmpDirs.push(dir);
  return dir;
}
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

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
  on(_ev, cb) { this._updatedCb = cb; } // mirrors DownloadItem 'updated'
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

test('custody hooks feed the pane tracker: start, progress, done, failed', async () => {
  const dir = tmpDir();
  const sess = fakeSession();
  const log = fakeLog();
  const seen = { start: [], progress: [], done: [], failed: [] };
  attach(sess, dir, log, () => ({ actor: 'agent', tab: 2 }), null, {
    onStart: (e) => seen.start.push(e),
    onProgress: (e) => seen.progress.push(e),
    onDone: (e) => seen.done.push(e),
    onFailed: (e) => seen.failed.push(e),
  });

  // FakeItem grows an `on` capture for the throttled 'updated' handler
  const item = new FakeItem('pane.pdf');
  item.on = (_ev, cb) => { item._updatedCb = cb; };
  sess.willDownload(item, { getURL: () => 'https://x/pane.pdf', getTitle: () => 't' });

  assert.equal(seen.start.length, 1, 'onStart at will-download');
  assert.equal(seen.start[0].filename, 'pane.pdf');
  const id = seen.start[0].id;
  assert.match(id, /^[0-9a-f-]{36}$/, 'download id is a uuid');

  item.getReceivedBytes = () => 400;
  item.getTotalBytes = () => 800;
  item._updatedCb(); // first tick fires (throttle window empty)
  assert.equal(seen.progress.length, 1);
  assert.deepEqual(seen.progress[0], { id, received: 400, total: 800 });
  item._updatedCb(); // inside the 200ms throttle window → suppressed
  assert.equal(seen.progress.length, 1);

  await item.done('completed');
  assert.equal(seen.done.length, 1);
  assert.equal(seen.done[0].id, id);
  assert.equal(seen.done[0].filename, 'pane.pdf');
  assert.equal(seen.done[0].actor, 'agent');
  assert.match(seen.done[0].sha256, /^[0-9a-f]{64}$/);

  // failed path
  const item2 = new FakeItem('bad.zip');
  sess.willDownload(item2, { getURL: () => 'https://x/bad.zip', getTitle: () => '' });
  await item2.done('cancelled');
  assert.equal(seen.failed.length, 1);
  assert.equal(seen.failed[0].state, 'cancelled');
});

test('pre-arm annotation: armed context rides the tab\'s next download_captured', async () => {
  const dir = tmpDir();
  const sess = fakeSession();
  const log = fakeLog();
  attach(sess, dir, log, () => ({ actor: 'agent', tab: 4 }), null);

  custody.setPendingAnnotation(4, { wa_chat_jid: '4915111@c.us', wa_message_id: 'false_X' });
  const item = new FakeItem('doc.pdf');
  sess.willDownload(item, { id: 9, getURL: () => 'blob:https://web.whatsapp.com/x', getTitle: () => 't' });
  await item.done('completed');

  const cap = log.events.find((e) => e.event === 'download_captured');
  assert.deepEqual(cap.fields.annotations, { wa_chat_jid: '4915111@c.us', wa_message_id: 'false_X' });
  assert.equal(cap.fields.tab, 4, 'tab resolved (post-#31-fix resolver shape)');
});

test('pre-arm annotation: consumed once — a second download carries none', async () => {
  const dir = tmpDir();
  const sess = fakeSession();
  const log = fakeLog();
  attach(sess, dir, log, () => ({ actor: 'agent', tab: 4 }), null);

  custody.setPendingAnnotation(4, { wa_message_id: 'm1' });
  const first = new FakeItem('a.pdf');
  sess.willDownload(first, { id: 1, getURL: () => 'u', getTitle: () => '' });
  await first.done('completed');
  const second = new FakeItem('b.pdf');
  sess.willDownload(second, { id: 1, getURL: () => 'u', getTitle: () => '' });
  await second.done('completed');

  const caps = log.events.filter((e) => e.event === 'download_captured');
  assert.equal(caps[0].fields.annotations.wa_message_id, 'm1');
  assert.equal(caps[1].fields.annotations, undefined, 'slot consumed on first use');
});

test('pre-arm annotation: other tabs are untouched', async () => {
  const dir = tmpDir();
  const sess = fakeSession();
  const log = fakeLog();
  attach(sess, dir, log, () => ({ actor: 'agent', tab: 7 }), null);
  custody.setPendingAnnotation(4, { wa_message_id: 'm-tab4' });
  const item = new FakeItem('c.pdf');
  sess.willDownload(item, { id: 2, getURL: () => 'u', getTitle: () => '' });
  await item.done('completed');
  assert.equal(log.events.find((e) => e.event === 'download_captured').fields.annotations, undefined);
  // tab 4's slot is still armed and consumable (queue semantics: the
  // earlier entry is still queued — the re-arm stacks on top)
  const rearm = custody.setPendingAnnotation(4, { x: 1 });
  assert.equal(rearm.queued, 2, 're-arm stacks (earlier entry still queued)');
});

test('pre-arm annotation: validation rejects junk', () => {
  assert.equal(custody.setPendingAnnotation('nope', { a: 1 }), false);
  assert.equal(custody.setPendingAnnotation(4, 'not-an-object'), false);
  assert.equal(custody.setPendingAnnotation(4, [1, 2]), false);
  const okEmpty = custody.setPendingAnnotation(99, {});
  assert.equal(okEmpty.queued, 1, '{} is a valid payload (fresh tab, depth 1)');
  assert.equal(typeof okEmpty.expires_at, 'number');
});

// ---- slice 5 (batch-aware, lane #2): the single per-tab slot became a
// FIFO queue (cap 16, per-entry TTL, head-skip consume) so "Download all"
// fan-outs attribute per-file when N entries are armed before the click. ----

test('annotation queue: arm result carries queued depth + expires_at (epoch ms, ~TTL out)', () => {
  const before = Date.now();
  const r = custody.setPendingAnnotation(24, { wa_chat_jid: '4915111@c.us' });
  assert.equal(r.queued, 1, 'depth after the first push');
  assert.equal(typeof r.expires_at, 'number', 'expires_at present');
  assert.ok(r.expires_at >= before + 88 * 1000 && r.expires_at <= Date.now() + 92 * 1000,
    'expires_at ≈ now + the 90s TTL');
  const r2 = custody.setPendingAnnotation(24, { wa_message_id: 'm2' });
  assert.equal(r2.queued, 2, 'depth grows across arms on the same tab');
});

test('annotation queue: two rapid consumes serve arm order (unit)', () => {
  custody.setPendingAnnotation(25, { wa_message_id: 'u1' });
  custody.setPendingAnnotation(25, { wa_message_id: 'u2' });
  assert.deepEqual(custody.consumePendingAnnotation(25), { wa_message_id: 'u1' });
  assert.deepEqual(custody.consumePendingAnnotation(25), { wa_message_id: 'u2' });
  assert.equal(custody.consumePendingAnnotation(25), null, 'exhausted queue → null');
});

test('annotation queue: FIFO across a "Download all" fan-out (three rapid downloads, one tab)', async () => {
  const dir = tmpDir();
  const sess = fakeSession();
  const log = fakeLog();
  attach(sess, dir, log, () => ({ actor: 'agent', tab: 31 }), null);

  custody.setPendingAnnotation(31, { wa_message_id: 'm1' });
  custody.setPendingAnnotation(31, { wa_message_id: 'm2' });
  custody.setPendingAnnotation(31, { wa_message_id: 'm3' });
  for (const name of ['f1.pdf', 'f2.pdf', 'f3.pdf']) {
    const item = new FakeItem(name);
    sess.willDownload(item, { id: 1, getURL: () => 'u', getTitle: () => '' });
    await item.done('completed');
  }
  const caps = log.events.filter((e) => e.event === 'download_captured');
  assert.deepEqual(caps.map((c) => c.fields.annotations.wa_message_id), ['m1', 'm2', 'm3'],
    'arm order = attribution order (v1 correlation)');
  const fourth = new FakeItem('f4.pdf');
  sess.willDownload(fourth, { id: 1, getURL: () => 'u', getTitle: () => '' });
  await fourth.done('completed');
  const caps2 = log.events.filter((e) => e.event === 'download_captured');
  assert.equal(caps2[3].fields.annotations, undefined, 'queue exhausted → later download carries none');
});

test('annotation queue: TTL-expired head skipped, later live entry still served', async () => {
  custody.setPendingAnnotation(21, { wa_message_id: 'stale' }, 5); // expires in 5ms
  custody.setPendingAnnotation(21, { wa_message_id: 'fresh' });    // default ~90s TTL
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(custody.consumePendingAnnotation(21), { wa_message_id: 'fresh' },
    'expired head dropped silently, first live entry served');
  assert.equal(custody.consumePendingAnnotation(21), null);
});

test('annotation queue: fully-expired queue consumes null', async () => {
  custody.setPendingAnnotation(22, { a: 1 }, 5);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(custody.consumePendingAnnotation(22), null, 'all expired → null');
  // the tab can arm again cleanly after its queue drained
  const r = custody.setPendingAnnotation(22, { a: 2 });
  assert.equal(r.queued, 1, 'fresh queue after full expiry');
});

test('annotation queue: cap 16 — the 17th arm fails with the structured error', () => {
  for (let i = 0; i < 16; i++) {
    const r = custody.setPendingAnnotation(23, { n: i });
    assert.equal(r.queued, i + 1, 'depth grows to the cap');
  }
  assert.throws(() => custody.setPendingAnnotation(23, { n: 16 }),
    (e) => e instanceof Error && e.message === 'annotation queue full (16)',
    'queue-full is a structured throw naming the cap');
  // the refused arm disturbed nothing: the queue still consumes in arm order
  assert.deepEqual(custody.consumePendingAnnotation(23), { n: 0 });
  assert.deepEqual(custody.consumePendingAnnotation(23), { n: 1 }, 'arm order intact after a refused arm');
});

// ---- F2 transient-download-tab seam (ruled 2026-12-11): custody asks the
// injected guard and defers the injected close at the detach point. ----

test('transient seam: eligible tab auto-closes; capture still completes', async () => {
  const dir = tmpDir();
  const sess = fakeSession();
  const log = fakeLog();
  const closes = [];
  attach(sess, dir, log, () => ({ actor: 'agent', tab: 2 }), null, null, {
    eligible: (tabId) => tabId === 2,
    close: (tabId) => closes.push(tabId),
  });

  const item = new FakeItem('t.pdf');
  item.getURL = () => 'https://x/t.pdf'; // the event's url field (FakeItem has none by default)
  sess.willDownload(item, { getURL: () => 'https://x/t.pdf', getTitle: () => '' });

  const auto = log.events.find((e) => e.event === 'download_tab_autoclosed');
  assert.ok(auto, 'download_tab_autoclosed emitted at the detach point');
  assert.equal(auto.fields.tab, 2);
  assert.equal(auto.fields.filename, 't.pdf');
  assert.equal(auto.fields.url, 'https://x/t.pdf');

  await new Promise((r) => setTimeout(r, 20)); // the close is deferred off the dispatch
  assert.deepEqual(closes, [2], 'close called once with the downloading tab');

  await item.done('completed'); // capture AFTER the tab close — the survival contract
  const cap = log.events.find((e) => e.event === 'download_captured');
  assert.ok(cap, 'download_captured still emitted');
  assert.equal(cap.fields.filename, 't.pdf');
});

test('transient seam: document-bearing tab (eligible=false) stays open', async () => {
  const dir = tmpDir();
  const sess = fakeSession();
  const log = fakeLog();
  const closes = [];
  attach(sess, dir, log, () => ({ actor: 'operator', tab: 1 }), null, null, {
    eligible: () => false,
    close: (tabId) => closes.push(tabId),
  });

  const item = new FakeItem('page.pdf');
  sess.willDownload(item, { getURL: () => 'https://x/page.pdf', getTitle: () => '' });
  await new Promise((r) => setTimeout(r, 20));
  await item.done('completed');

  assert.equal(closes.length, 0, 'no close for a document-bearing tab');
  assert.equal(log.events.find((e) => e.event === 'download_tab_autoclosed'), undefined);
  assert.ok(log.events.find((e) => e.event === 'download_captured'), 'capture unaffected');
});

test('transient seam: a throwing guard never disturbs capture', async () => {
  const dir = tmpDir();
  const sess = fakeSession();
  const log = fakeLog();
  const closes = [];
  attach(sess, dir, log, () => ({ actor: 'operator', tab: 3 }), null, null, {
    eligible: () => { throw new Error('boom'); },
    close: (tabId) => closes.push(tabId),
  });

  const item = new FakeItem('safe.pdf');
  sess.willDownload(item, { getURL: () => 'https://x/safe.pdf', getTitle: () => '' });
  await new Promise((r) => setTimeout(r, 20));
  await item.done('completed');

  assert.equal(closes.length, 0, 'throwing guard degrades to no-close');
  assert.ok(log.events.find((e) => e.event === 'download_captured'), 'capture unaffected');
});

test('transient seam: absent seam = legacy behavior (no event, no close)', async () => {
  const dir = tmpDir();
  const sess = fakeSession();
  const log = fakeLog();
  attach(sess, dir, log, () => ({ actor: 'operator', tab: 4 }), null);

  const item = new FakeItem('plain.pdf');
  sess.willDownload(item, { getURL: () => 'https://x/plain.pdf', getTitle: () => '' });
  await new Promise((r) => setTimeout(r, 20));
  await item.done('completed');

  assert.equal(log.events.find((e) => e.event === 'download_tab_autoclosed'), undefined);
  assert.ok(log.events.find((e) => e.event === 'download_captured'), 'capture unaffected');
});
