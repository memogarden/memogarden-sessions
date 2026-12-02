'use strict';
// Download pane state model (UI-agnostic, shell-side). custody hooks feed
// it; pane.cjs renders tracker.snapshot(). v1 is deliberately shell-only:
// visibility, progress, captured→scope states, and same-session re-download
// detection (sha hydrated from this session's own events.jsonl). The
// cross-session sha256 lookup needs the API endpoint + a key lane, so it is
// a follow-up slice — the tracker leaves room for it (row.source fields).
const fs = require('fs');
const path = require('path');

const MAX_COMPLETED = 20;
const HYDRATE_TAIL = 512 * 1024; // read at most the last 512KB of events.jsonl

function readTail(path, bytes) {
  try {
    const st = fs.statSync(path);
    const start = Math.max(0, st.size - bytes);
    const fh = fs.openSync(path, 'r');
    try {
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fh, buf, 0, buf.length, start);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fh);
    }
  } catch {
    return '';
  }
}

function createTracker({ sessionDir, scopeRef = null, onChanged = null }) {
  const rows = new Map(); // id -> row
  const capturedShas = new Set();
  let order = []; // insertion order of ids, for stable rendering
  let doneSeq = 0; // monotonic tiebreak — 25 dones can share one millisecond

  const scopeLabel = scopeRef ? String(scopeRef) : 'Triage';

  // Hydrate same-session captured shas from our own events.jsonl tail —
  // downloads this session captured before a shell restart still count as
  // "already captured" for re-download detection.
  const tail = readTail(path.join(sessionDir, 'events.jsonl'), HYDRATE_TAIL);
  for (const line of tail.split('\n')) {
    try {
      const rec = JSON.parse(line);
      if (rec && rec.event === 'download_captured' && rec.sha256) {
        capturedShas.add(rec.sha256);
      }
    } catch {}
  }

  function row(id) {
    let r = rows.get(id);
    if (!r) {
      r = { id, filename: 'download', url: null, state: 'active',
            received: 0, total: null, size: null, sha256: null,
            dup: false, captured_at: null, scopeLabel };
      rows.set(id, r);
      order.push(id);
    }
    return r;
  }

  function changed() {
    if (typeof onChanged === 'function') {
      try { onChanged(snapshot()); } catch {}
    }
  }

  function begin({ id, filename, url }) {
    const r = row(id);
    r.filename = filename || r.filename;
    r.url = url || null;
    changed();
  }

  function progress({ id, received, total }) {
    const r = row(id);
    r.received = received;
    r.total = (total && total > 0) ? total : null;
    changed();
  }

  function done({ id, filename, size, sha256, actor }) {
    const r = row(id);
    r.state = 'captured';
    if (filename) r.filename = filename;
    r.size = size || r.received;
    r.sha256 = sha256 || null;
    r.captured_at = Date.now();
    r.seq = ++doneSeq;
    r.actor = actor || null;
    // Same-session re-download: the drain's (session, sha256) probe will
    // discard this copy at drain time — say so truthfully.
    r.dup = !!(sha256 && capturedShas.has(sha256));
    if (sha256) capturedShas.add(sha256);
    changed();
  }

  function failed({ id, filename, url, state }) {
    const r = row(id);
    r.state = 'failed';
    if (filename) r.filename = filename || r.filename;
    r.failState = state || 'interrupted';
    r.captured_at = Date.now();
    r.seq = ++doneSeq;
    changed();
  }

  function snapshot() {
    const active = [];
    const completed = [];
    for (const id of order) {
      const r = rows.get(id);
      if (!r) continue;
      (r.state === 'active' ? active : completed).push(r);
    }
    completed.sort((a, b) => (b.captured_at || 0) - (a.captured_at || 0)
      || (b.seq || 0) - (a.seq || 0));
    let pct = null;
    if (active.length) {
      const known = active.filter((r) => r.total);
      pct = known.length
        ? Math.round(known.reduce((acc, r) => acc + Math.min(100, (r.received / r.total) * 100), 0) / active.length)
        : null; // totals unknown (chunked/no-length responses) → indeterminate
    }
    return {
      scopeLabel,
      active,
      completed: completed.slice(0, MAX_COMPLETED),
      badge: { active: active.length, pct },
      // epoch ms of the most recent completed capture — lets the UI flash a
      // short "captured" cue; instant downloads finish before the badge's
      // active count would ever be seen (found live 2026-12-02).
      lastCapturedAt: (completed[0] && completed[0].state === 'captured'
        && completed[0].captured_at) || 0,
    };
  }

  return { begin, progress, done, failed, snapshot,
           capturedShas: { has: (sha) => capturedShas.has(sha) } };
}

module.exports = { createTracker, readTail };
