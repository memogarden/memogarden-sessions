'use strict';
// SLICE-1 EVALUATION SEAM: renders the memogarden items (facts/entities)
// this session WOULD drain, in the exact shapes of
// providers/sessions-importer/sessions_importer/importer.py — without
// touching Soil/Core. Order matches sync(): per session — artifacts
// (downloads, screenshots), events mirror, then the Session entity upsert.
//
// Proposal-only fields (the drain fills them at run time): drained_at is
// null; storage_root is the default store path (drain config could
// override); content_path is the computed AttachmentStore residence
// (<h2>/<h2>/<sha256><ext>).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { readManifest, sessionEtag } = require('./persist.cjs');

// importer parity
const EVENTS_SKIP = new Set(['download_captured']); // D2: folded into Attachment metadata
const STREAM_DIRS = [['downloads', 'downloads'], ['screenshots', 'screenshots']];
const PARTIAL_SUFFIXES = ['.crdownload', '.part', '.tmp'];
const DEFAULT_STORE_ROOT = path.join(os.homedir(), '.local', 'share', 'memogarden', 'attachments');

const MIME = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
};

function guessMime(name) {
  return MIME[path.extname(name).toLowerCase()] || 'application/octet-stream'; // importer._guess_mime parity
}

function isoEpoch(sec) {
  return new Date(sec * 1000).toISOString().replace(/Z$/, '+00:00');
}

function loadEvents(sessionDir) {
  const file = path.join(sessionDir, 'events.jsonl');
  const out = [];
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { continue; } // malformed lines skipped (drain parity)
  }
  return out;
}

/** download_captured provenance by filename, mtime fallback (drain parity). */
function captureIndex(events) {
  const byName = new Map();
  for (const rec of events) {
    if (rec && rec.event === 'download_captured' && rec.filename) byName.set(rec.filename, rec);
  }
  return byName;
}

function relPathInStore(digest, filename) {
  // AttachmentStore.write parity (utils.attachments): shard digest[:2] /
  // digest[2:4] / <digest><ext> — found by the cross-language parity test
  // (the old [:2]/[:2] shape was never a real store residence).
  const ext = path.extname(filename);
  return [digest.slice(0, 2), digest.slice(2, 4), digest + ext].join('/');
}

function renderItems(sessionDir, sessionName, machine) {
  const manifest = readManifest(sessionDir) || {};
  const events = loadEvents(sessionDir);
  const captures = captureIndex(events);
  const out = [];

  // 1. staged artifacts → gmail-parity File facts
  for (const [dirName, stream] of STREAM_DIRS) {
    const dir = path.join(sessionDir, dirName);
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => !n.startsWith('.')); } catch {}
    for (const n of names.sort()) {
      if (PARTIAL_SUFFIXES.some((s) => n.endsWith(s))) continue;
      const p = path.join(dir, n);
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (!st.isFile()) continue;
      let digest = null;
      try {
        digest = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      } catch { continue; }
      const ev = captures.get(n) || null;
      const captured_at = (ev && ev.captured_at) || isoEpoch(st.mtimeMs / 1000);
      const mime = (ev && ev.content_type) || guessMime(n);
      const meta = {
        provider: 'memogarden-sessions',
        source: 'browser_session',
        stream,
        session: sessionName,
        machine,
        account: sessionName, // RFC-012 attribution: the session IS the account handle
        url: (ev && ev.url) || null,
        // importer reads event.downloaded_by, but the daemon's
        // _save_download emits actor= — a live field-name mismatch that
        // stamps every drained File 'unknown'. The proposal
        // renders the FIXED shape (downloaded_by, actor fallback);
        // slice 2 ratifies the fix on the drain side.
        downloaded_by: (ev && ((ev.downloaded_by ?? ev.actor) || 'unknown')) || 'unknown',
        captured_at,
        storage_root: DEFAULT_STORE_ROOT,
        drained_at: null,
      };
      // drain parity (2026-12-02): forward the custody provenance fields
      // when present — same key list as importer._fact.
      for (const k of ['url_chain', 'mime', 'etag', 'initiator_origin',
                       'page_url', 'page_title', 'tab', 'annotations']) {
        const v = ev && ev[k];
        if (v !== undefined && v !== null) meta[k] = v;
      }
      out.push({
        proposal: 'fact',
        type: 'File',
        canonical_at: captured_at,
        data: {
          filename: n,
          mime_type: mime,
          size: st.size,
          sha256: digest,
          title: n, // searchable like other facts (drain parity)
          content_path: relPathInStore(digest, n),
        },
        metadata: meta,
      });
    }
  }

  // 2. events mirror → SessionEvent / PageVisit facts
  for (const rec of events) {
    if (!rec || typeof rec !== 'object' || !rec.event || rec.seq == null || rec.ts == null) continue;
    if (EVENTS_SKIP.has(rec.event)) continue;
    if (rec.event === 'page_visited') {
      const visited_at = rec.visited_at || isoEpoch(rec.ts);
      out.push({
        proposal: 'fact',
        type: 'PageVisit',
        canonical_at: visited_at,
        data: {
          url: rec.url ?? null,
          title: rec.title ?? null,
          visited_at,
          seq: rec.seq,
          ts: rec.ts,
          actor: rec.actor ?? null,
        },
        metadata: {
          provider: 'memogarden-sessions',
          source: 'browser_session',
          stream: 'history',
          session: sessionName,
          machine,
          account: sessionName,
          drained_at: null,
        },
      });
    } else {
      out.push({
        proposal: 'fact',
        type: 'SessionEvent',
        canonical_at: isoEpoch(rec.ts),
        data: rec, // envelope verbatim, event = discriminator (C4 parity)
        metadata: {
          provider: 'memogarden-sessions',
          source: 'browser_session',
          stream: 'events',
          session: sessionName,
          machine,
          actor: rec.actor ?? null,
          drained_at: null,
        },
      });
    }
  }

  // 3. Session entity upsert (C5) — mutable snapshot of the manifest,
  //    machine-bound natural key, etag = sha256(json.dumps(manifest, sort_keys=True))
  //    scope/task ride the snapshot (begin --task/--scope stamps them);
  //    scope also feeds the drain's fact-scope stamping (manifest.scope —
  //    facts inherit it; the entity itself stays null-scoped: config,
  //    not content).
  const displayLabel = manifest.label || sessionName;
  out.push({
    proposal: 'entity',
    op: 'upsert_entity',
    type: 'Session',
    key: { source: 'memogarden-sessions', session: sessionName, machine },
    data: {
      source: 'memogarden-sessions',
      session: sessionName,
      machine,
      label: displayLabel,
      title: displayLabel,
      created_at: manifest.created_at ?? null,
      state: manifest.state ?? null,
      last_opened_at: manifest.last_opened_at ?? null,
      culled_at: manifest.culled_at ?? null,
      scope: manifest.scope ?? null,
      task: manifest.task ?? null,
      etag: sessionEtag(manifest),
    },
    metadata: { provider: 'memogarden-sessions', stream: 'session_entity' },
  });

  return out;
}

module.exports = { renderItems, guessMime, relPathInStore, DEFAULT_STORE_ROOT };
