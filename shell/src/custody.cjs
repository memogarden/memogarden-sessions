'use strict';
// Native custody capture (architecture §2): downloads land in the session's
// own dir — no Downloads dir exists at all. Event fields mirror
// governed._save_download (ingestion register C1) so the drain folds
// provenance into File metadata identically.
//
// 2026-12-02 seam hardening:
// - Downloads stage as `<final>.part` and are atomically renamed into
//   place on completion. The drain runs against LIVE sessions
//   (presence-as-queue) and only skips `.crdownload/.part/.tmp` — without
//   staging, a drain tick during an in-flight download would ingest
//   truncated bytes under the final name, miss the provenance event, and
//   could unlink the file out from under Chromium.
// - Stale `.part` leftovers from a crashed shell are swept on attach so
//   they can neither drain (the partial-suffix skip protects them) nor
//   collide with a future download of the same name.
// - Actor is resolved per-download from the downloading tab's control
//   state (agent-held tab → 'agent') instead of the hardcoded 'operator'.
// - Provenance: page context (URL/title), initiator origin (Electron docs
//   recommend it over the URL for attribution — blob: URLs resolve to the
//   embedding origin), and the tab id — all additive to the event.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { nowIso } = require('./events.cjs');

const PART_EXT = '.part';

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

// Pre-arm download annotations (whatsapp-attachment slice, operator ruling
// 2026-12-02): a scraper arms context (wa_chat_jid, wa_message_id, …) for a
// tab BEFORE clicking a download button; the next download on THAT tab
// carries it in download_captured.annotations, which the drain forwards
// into File metadata. One slot per tab, consumed on first use, TTL-guarded
// (a missed click must not annotate a later, unrelated download).
const ANNOTATION_TTL_MS = 90 * 1000;
const pendingAnnotations = new Map(); // tab id -> { annotations, expires }

/** Arm the next download on `tab` with `annotations` (opaque JSON object).
 *  Returns false for a non-integer tab or a non-object payload. */
function setPendingAnnotation(tab, annotations, ttlMs = ANNOTATION_TTL_MS) {
  const id = Number(tab);
  if (!Number.isInteger(id) || !annotations || typeof annotations !== 'object'
      || Array.isArray(annotations)) {
    return false;
  }
  pendingAnnotations.set(id, { annotations, expires: Date.now() + ttlMs });
  return true;
}

function consumePendingAnnotation(tab) {
  const pending = pendingAnnotations.get(tab);
  if (!pending) return null;
  pendingAnnotations.delete(tab);
  if (Date.now() > pending.expires) return null; // expired: drop silently
  return pending.annotations;
}

function uniqueTarget(dir, name) {
  // A final name whose .part staging file already exists counts as
  // occupied too — two rapid same-name downloads must never share a .part.
  let p = path.join(dir, name);
  if (!fs.existsSync(p) && !fs.existsSync(p + PART_EXT)) return p;
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  for (let i = 1; i < 1000; i++) {
    p = path.join(dir, stem + ' (' + i + ')' + ext);
    if (!fs.existsSync(p) && !fs.existsSync(p + PART_EXT)) return p;
  }
  return path.join(dir, stem + '-' + Date.now() + ext);
}

/** Wire will-download on a partition session to custody capture.
 *  resolveCtx(webContents) → {actor: 'agent'|'operator', tab: id|null}
 *  (capture-time control state); broadcast(frame), when given, mirrors
 *  capture completion to the bridge daemon (it schedules the near-instant
 *  drain trigger); hooks.on* (onStart/onProgress/onDone/onFailed), when
 *  given, feed the download pane's tracker (UI only — the events.jsonl
 *  contract is unchanged); transient = {eligible(tabId, webContents),
 *  close(tabId)}, when given, auto-closes download-born transient tabs at
 *  the detach point (F2, Chrome parity — guard in tabs.cjs
 *  isTransientDownloadTab). */
function attach(partitionSession, downloadsDir, log, resolveCtx, broadcast, hooks, transient) {
  fs.mkdirSync(downloadsDir, { recursive: true });
  sweepStaleParts(downloadsDir);
  partitionSession.on('will-download', (event, item, webContents) => {
    let actor = 'operator';
    let tab = null;
    if (typeof resolveCtx === 'function') {
      try {
        const ctx = resolveCtx(webContents) || {};
        actor = ctx.actor || 'operator';
        tab = ctx.tab === undefined ? null : ctx.tab;
      } catch { actor = 'operator'; }
    }
    const suggested = safeName(item.getFilename());
    const target = uniqueTarget(downloadsDir, suggested);
    const staged = target + PART_EXT;
    item.setSavePath(staged);
    let url = null;
    try { url = item.getURL(); } catch {}
    let urlChain = [];
    try { urlChain = item.getURLChain() || []; } catch {}
    let mime = null;
    try { mime = item.getMimeType() || null; } catch {}
    let etag = null;
    try { etag = item.getETag() || null; } catch {}
    let initiatorOrigin = null;
    try { initiatorOrigin = item.getInitiatorOrigin() || null; } catch {}
    let pageUrl = null;
    let pageTitle = null;
    try {
      pageUrl = webContents ? webContents.getURL() : null;
      pageTitle = webContents ? webContents.getTitle() : null;
    } catch {}
    // Diagnostic for the #31 attribution miss: the raw webContents id the
    // download fired on (kept post-fix — cheap correlation with shell logs).
    let wcId = null;
    try { wcId = webContents ? webContents.id : null; } catch {}
    // Pre-arm annotation (whatsapp-attachment slice): consumed by the next
    // download on the downloading tab, keyed by the resolved tab id.
    const annotations = (tab !== null && tab !== undefined)
      ? consumePendingAnnotation(tab)
      : null;
    const id = crypto.randomUUID();
    if (hooks && typeof hooks.onStart === 'function') {
      try { hooks.onStart({ id, filename: suggested, url, annotations: annotations || undefined }); } catch {}
    }
    // F2 auto-close (Chrome parity, ruled 2026-12-11): a window.open-born
    // tab whose FIRST navigation converted to this download auto-closes —
    // Chrome tears the transient tab down when the download detaches, and
    // will-download IS the detach point (capture continues on the
    // session-owned DownloadItem). Guard + close ride injected callbacks
    // (custody never imports tabs — same seam direction as resolveCtx);
    // the close is deferred off this event dispatch: destroying the
    // emitting webContents synchronously inside will-download is
    // undefined. Forward-compat (#33): if the deny-path WindowProxy ever
    // becomes scriptable, tabs.close for this path must ALSO set that
    // facade's closed flag.
    if (transient && typeof transient.eligible === 'function'
        && typeof transient.close === 'function') {
      let doomed = false;
      try { doomed = !!transient.eligible(tab, webContents); } catch {}
      if (doomed) {
        log.emit('download_tab_autoclosed', { tab: tab ?? undefined, filename: suggested, url });
        setTimeout(() => { try { transient.close(tab); } catch {} }, 0);
      }
    }
    // Pane progress: 'updated' fires on every chunk; throttle to ~5 Hz.
    if (typeof item.on === 'function') {
      let lastTick = 0;
      item.on('updated', () => {
        const now = Date.now();
        if (now - lastTick < 200) return;
        lastTick = now;
        if (hooks && typeof hooks.onProgress === 'function') {
          try {
            hooks.onProgress({ id, received: item.getReceivedBytes(), total: item.getTotalBytes() });
          } catch {}
        }
      });
    }

    item.once('done', async (_e, state) => {
      if (state !== 'completed') {
        // cancelled/interrupted: remove the partial so the staged dir
        // never drains junk and the final name frees up for a retry
        // (the importer's partial-suffix skip cannot cover an Electron
        // direct-save; the .part suffix CAN).
        try { fs.rmSync(staged, { force: true }); } catch {}
        log.emit('download_failed', { actor, url, filename: suggested, state, wc_id: wcId });
        if (hooks && typeof hooks.onFailed === 'function') {
          try { hooks.onFailed({ id, filename: suggested, url, state }); } catch {}
        }
        return;
      }
      // Atomic promote: the drain scans for the FINAL name, so the file
      // only becomes drainable once it is complete and renamed. Re-unique
      // if a retry claimed the name between will-download and done.
      let final = target;
      if (fs.existsSync(final)) final = uniqueTarget(downloadsDir, suggested);
      try { fs.renameSync(staged, final); } catch {}
      let size = null;
      let sha = null;
      try { size = fs.statSync(final).size; sha = await sha256File(final); } catch {}
      log.emit('download_captured', {
        actor,
        filename: path.basename(final),
        url,
        size,
        content_type: guessMime(path.basename(final)), // daemon parity: guessed from filename
        mime,                                            // engine-reported (drain forwards)
        url_chain: urlChain.length > 1 ? urlChain : undefined, // drain forwards
        etag: etag || undefined,                         // drain forwards
        initiator_origin: initiatorOrigin || undefined,  // attribution: blob: URLs
        page_url: pageUrl || undefined,                  // host page at click time
        page_title: pageTitle || undefined,
        tab: tab ?? undefined,
        annotations: annotations || undefined,           // pre-arm context (drain forwards)
        sha256: sha,                                     // drain forwards
        wc_id: wcId,                                    // #31 diagnostic
        captured_at: nowIso(),
        session: log.session,
        machine: log.machine,
      });
      if (typeof broadcast === 'function') {
        try { broadcast({ type: 'event', event: 'download_captured' }); } catch {}
      }
      if (hooks && typeof hooks.onDone === 'function') {
        try {
          hooks.onDone({ id, filename: path.basename(final), size, sha256: sha, actor, url });
        } catch {}
      }
    });
  });
}

/** Remove crashed-shell leftovers: a `.part` can never drain (partial-
 *  suffix skip) and would collide with a retry of the same filename. */
function sweepStaleParts(downloadsDir) {
  try {
    for (const entry of fs.readdirSync(downloadsDir)) {
      if (entry.endsWith(PART_EXT)) {
        try { fs.rmSync(path.join(downloadsDir, entry), { force: true }); } catch {}
      }
    }
  } catch {}
}

module.exports = { attach, guessMime, sha256File, safeName, uniqueTarget, sweepStaleParts, setPendingAnnotation };
