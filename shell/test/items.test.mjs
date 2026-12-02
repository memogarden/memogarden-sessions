import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { renderItems, relPathInStore } = require('../src/items.cjs');
const { sessionEtag } = require('../src/persist.cjs');

function fixture() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-items-'));
  fs.mkdirSync(path.join(d, 'downloads'), { recursive: true });
  fs.mkdirSync(path.join(d, 'screenshots'), { recursive: true });
  const manifest = {
    name: 'finance', machine: 'js-xiaomi', state: 'dehydrated',
    created_at: '2026-11-28T09:00:00+00:00', last_opened_at: '2026-11-28T09:05:00+00:00',
    shell: 'terrarium/0.1.0', seq: 4, pid: null, label: null, tabs: [],
  };
  fs.writeFileSync(path.join(d, 'session.json'), JSON.stringify(manifest, null, 2));

  // a captured download + a provenance event
  fs.writeFileSync(path.join(d, 'downloads', 'statement.pdf'), 'PDF-BYTES-HERE');

  const events = [
    { ts: 1764312000.111, seq: 1, event: 'session_opened', pid: 4242 },
    { ts: 1764312005.5, seq: 2, event: 'page_visited', actor: 'operator',
      url: 'https://pib.uob.com.sg/estatements', title: 'UOB eStatements',
      visited_at: '2026-11-28T09:05:12+00:00', nav_ts: 1764312005.48,
      session: 'finance', machine: 'js-xiaomi' },
    { ts: 1764312040.0, seq: 3, event: 'download_captured', actor: 'operator',
      filename: 'statement.pdf', url: 'https://pib.uob.com.sg/estatements/pdf',
      size: 14, content_type: 'application/pdf', mime: 'application/pdf',
      captured_at: '2026-11-28T09:06:00+00:00', session: 'finance', machine: 'js-xiaomi' },
    { ts: 1764312050.0, seq: 4, event: 'operator_commandeer', actor: 'operator', tab: 1,
      reason: 'takeover-test' },
    'this line is malformed and must be skipped',
  ];
  fs.writeFileSync(path.join(d, 'events.jsonl'), events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n');
  return { d, manifest };
}

test('items render: artifacts → events → entity, in drain order with exact shapes', () => {
  const { d, manifest } = fixture();
  const items = renderItems(d, 'finance', 'js-xiaomi');

  // order: File(s) first, then facts in event order, entity last
  assert.equal(items[0].type, 'File');
  assert.equal(items[items.length - 1].proposal, 'entity');

  // -- File: field-for-field importer._fact parity
  const att = items[0];
  assert.equal(att.type, 'File');
  assert.equal(att.metadata.stream, 'downloads');
  assert.equal(att.data.filename, 'statement.pdf');
  assert.equal(att.data.mime_type, 'application/pdf');
  assert.equal(att.data.size, 14);
  const sha = require('node:crypto').createHash('sha256').update('PDF-BYTES-HERE').digest('hex');
  assert.equal(att.data.sha256, sha);
  assert.equal(att.data.title, 'statement.pdf');
  assert.equal(att.data.content_path, relPathInStore(sha, 'statement.pdf'));
  assert.equal(relPathInStore(sha, 'statement.pdf'), sha.slice(0, 2) + '/' + sha.slice(2, 4) + '/' + sha + '.pdf');
  assert.equal(att.canonical_at, '2026-11-28T09:06:00+00:00'); // from the event, not mtime
  assert.equal(att.metadata.url, 'https://pib.uob.com.sg/estatements/pdf');
  assert.equal(att.metadata.downloaded_by, 'operator');
  assert.equal(att.metadata.account, 'finance');
  assert.equal(att.metadata.session, 'finance');
  assert.equal(att.metadata.machine, 'js-xiaomi');
  assert.equal(att.metadata.provider, 'memogarden-sessions');
  assert.equal(att.metadata.source, 'browser_session');
  assert.equal(att.metadata.drained_at, null);

  // -- SessionEvent: envelope verbatim (event = discriminator), actor in metadata
  const se = items[1]; // file order: session_opened (seq 1) precedes the visit (seq 2)
  assert.equal(se.type, 'SessionEvent');
  assert.equal(se.data.event, 'session_opened');
  assert.equal(se.data.seq, 1);
  assert.equal(se.metadata.stream, 'events');

  // -- PageVisit: importer._visit_fact parity
  const pv = items[2];
  assert.equal(pv.type, 'PageVisit');
  assert.equal(pv.canonical_at, '2026-11-28T09:05:12+00:00');
  assert.deepEqual(pv.data, {
    url: 'https://pib.uob.com.sg/estatements', title: 'UOB eStatements',
    visited_at: '2026-11-28T09:05:12+00:00', seq: 2, ts: 1764312005.5, actor: 'operator',
  });
  assert.equal(pv.metadata.stream, 'history');
  assert.equal(pv.metadata.account, 'finance');

  const ce = items[3];
  assert.equal(ce.data.event, 'operator_commandeer');
  assert.equal(ce.data.reason, 'takeover-test');

  // -- download_captured is EVENTS_SKIP: folded into File, never mirrored
  assert.equal(items.filter((x) => x.type === 'SessionEvent' && x.data.event === 'download_captured').length, 0);

  // -- malformed line skipped
  assert.equal(items.filter((x) => x.type === 'SessionEvent').length, 2);

  // -- Session entity upsert (C5)
  const ent = items[items.length - 1];
  assert.equal(ent.type, 'Session');
  assert.equal(ent.op, 'upsert_entity');
  assert.deepEqual(ent.key, { source: 'memogarden-sessions', session: 'finance', machine: 'js-xiaomi' });
  assert.equal(ent.data.state, 'dehydrated');
  assert.equal(ent.data.label, 'finance');
  assert.equal(ent.data.etag, sessionEtag(manifest));

  fs.rmSync(d, { recursive: true, force: true });
});

test('mtim fallback when no provenance event matches (drain parity)', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-items2-'));
  fs.mkdirSync(path.join(d, 'downloads'), { recursive: true });
  fs.writeFileSync(path.join(d, 'downloads', 'mystery.bin'), 'ZZ');
  fs.writeFileSync(path.join(d, 'session.json'), JSON.stringify({ name: 'x', machine: 'm', state: 'dehydrated', seq: 0 }));
  const items = renderItems(d, 'x', 'm');
  const att = items[0];
  assert.equal(att.type, 'File');
  assert.equal(att.metadata.url, null);
  assert.equal(att.metadata.downloaded_by, 'unknown');
  assert.match(att.canonical_at, /^\d{4}-\d{2}-\d{2}T/); // mtime-derived
  assert.equal(att.data.mime_type, 'application/octet-stream'); // _guess_mime parity
  fs.rmSync(d, { recursive: true, force: true });
});

test('empty session still proposes the entity', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-items3-'));
  fs.writeFileSync(path.join(d, 'session.json'), JSON.stringify({ name: 'y', machine: 'm', state: 'dehydrated', seq: 0 }));
  const items = renderItems(d, 'y', 'm');
  assert.equal(items.length, 1);
  assert.equal(items[0].proposal, 'entity');
  fs.rmSync(d, { recursive: true, force: true });
});

test('items mirror forwards custody provenance fields (drain parity)', () => {
  const { d } = fixture();
  fs.writeFileSync(path.join(d, 'downloads', 'blob-dl.pdf'), 'BLOB-BYTES');
  const ev = { ts: 1764312060.0, seq: 5, event: 'download_captured', actor: 'agent',
    filename: 'blob-dl.pdf', url: 'blob:https://web.whatsapp.com/abc',
    size: 10, content_type: 'application/pdf', mime: 'application/pdf',
    url_chain: ['https://a/x', 'https://b/y'], etag: '"e1"',
    initiator_origin: 'https://web.whatsapp.com',
    page_url: 'https://web.whatsapp.com/#/chat/6591234567', page_title: 'WhatsApp',
    tab: 3, captured_at: '2026-11-28T09:07:00+00:00', session: 'finance', machine: 'js-xiaomi' };
  fs.appendFileSync(path.join(d, 'events.jsonl'), JSON.stringify(ev) + '\n');

  const items = renderItems(d, 'finance', 'js-xiaomi');
  const att = items.find((x) => x.type === 'File' && x.data.filename === 'blob-dl.pdf');
  assert.equal(att.metadata.downloaded_by, 'agent'); // actor fallback
  assert.equal(att.metadata.mime, 'application/pdf');
  assert.deepEqual(att.metadata.url_chain, ['https://a/x', 'https://b/y']);
  assert.equal(att.metadata.etag, '"e1"');
  assert.equal(att.metadata.initiator_origin, 'https://web.whatsapp.com');
  assert.equal(att.metadata.page_url, 'https://web.whatsapp.com/#/chat/6591234567');
  assert.equal(att.metadata.page_title, 'WhatsApp');
  assert.equal(att.metadata.tab, 3);

  // legacy download (daemon-era event fields only): no null stamps
  const legacy = items.find((x) => x.type === 'File' && x.data.filename === 'statement.pdf');
  assert.equal(legacy.metadata.initiator_origin, undefined);
  assert.equal(legacy.metadata.page_url, undefined);
  assert.equal(legacy.metadata.tab, undefined);
});
