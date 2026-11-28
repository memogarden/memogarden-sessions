'use strict';
// Native custody capture (architecture §2): downloads land in the session's
// own dir — no Downloads dir exists at all. Event fields mirror
// governed._save_download (ingestion register C1) so the drain folds
// provenance into Attachment metadata identically. Additions over the
// daemon's record (sha256, mime, url_chain) are flagged for slice-2
// evaluation; they are invisible to the current drain (download_captured
// is EVENTS_SKIP and only named fields feed Attachment metadata).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { nowIso } = require('./events.cjs');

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

function guessMime(name) { return MIME[path.extname(name).toLowerCase()] || null; }

function sha256File(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(p);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

function safeName(name) {
  const base = path.basename(String(name || 'download')).trim();
  if (!base || base === '.' || base === '..') return 'download';
  return base;
}

function uniqueTarget(dir, name) {
  let p = path.join(dir, name);
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  for (let i = 1; i < 1000; i++) {
    p = path.join(dir, stem + ' (' + i + ')' + ext);
    if (!fs.existsSync(p)) return p;
  }
  return path.join(dir, stem + '-' + Date.now() + ext);
}

/** Wire will-download on a partition session to custody capture. */
function attach(partitionSession, downloadsDir, log, actor) {
  fs.mkdirSync(downloadsDir, { recursive: true });
  partitionSession.on('will-download', (event, item) => {
    const suggested = safeName(item.getFilename());
    const target = uniqueTarget(downloadsDir, suggested);
    item.setSavePath(target);
    let url = null;
    try { url = item.getURL(); } catch {}
    let urlChain = [];
    try { urlChain = item.getURLChain() || []; } catch {}
    let mime = null;
    try { mime = item.getMimeType() || null; } catch {}
    let etag = null;
    try { etag = item.getETag() || null; } catch {}

    item.once('done', async (_e, state) => {
      if (state !== 'completed') {
        // cancelled/interrupted: remove the partial so the staged dir
        // never drains junk (the importer's partial-suffix skip cannot
        // cover an Electron direct-save).
        try { fs.rmSync(target, { force: true }); } catch {}
        log.emit('download_failed', { actor, url, filename: suggested, state });
        return;
      }
      let size = null;
      let sha = null;
      try { size = fs.statSync(target).size; sha = await sha256File(target); } catch {}
      log.emit('download_captured', {
        actor,
        filename: path.basename(target),
        url,
        size,
        content_type: guessMime(path.basename(target)), // daemon parity: guessed from filename
        mime,                                            // slice-2 candidate: engine-reported
        url_chain: urlChain.length > 1 ? urlChain : undefined, // slice-2 candidate
        etag: etag || undefined,
        sha256: sha,                                     // slice-2 candidate
        captured_at: nowIso(),
        session: log.session,
        machine: log.machine,
      });
    });
  });
}

module.exports = { attach, guessMime, sha256File, safeName, uniqueTarget };
