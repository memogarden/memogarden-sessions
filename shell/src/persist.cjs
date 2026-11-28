'use strict';
// Custody manifest I/O + cache hygiene + the etag canonicalization.
// The manifest is custody/runtime state only — never PIS truth (store.py
// posture). Fields mirror store.py; tabs/seq are shell additions.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MANIFEST = 'session.json';

const CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'ShaderCache', 'DawnCache', 'GraphiteCache'];

function manifestPath(dir) { return path.join(dir, MANIFEST); }

function readManifest(dir) {
  try { return JSON.parse(fs.readFileSync(manifestPath(dir), 'utf8')); }
  catch { return null; }
}

function writeManifest(dir, m) {
  const p = manifestPath(dir);
  const t = p + '.tmp';
  fs.writeFileSync(t, JSON.stringify(m, null, 2) + '\n');
  fs.renameSync(t, p);
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

// kill(pid, 0) reports ZOMBIES as alive — an unreaped exited shell (e.g.
// parented to a supervisor that hasn't waited()) must count as dead, since
// a zombie can neither save nor hold the profile lock. Linux-only probe,
// with the kill(0) result as the portable fallback.
function pidReallyAlive(pid) {
  if (!pidAlive(pid)) return false;
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    return state !== 'Z';
  } catch {}
  return true;
}

// Dehydration hygiene (lifecycle-v0 parity): purge cache globs, keep
// cookies/localStorage/IndexedDB/service workers — now over dirs we own
// by construction instead of hand-listed Chromium carve-outs.
function purgeCaches(userData) {
  const rm = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} };
  for (const d of CACHE_DIRS) rm(path.join(userData, d));
  try {
    const parts = path.join(userData, 'Partitions');
    for (const part of fs.readdirSync(parts)) {
      for (const d of CACHE_DIRS) rm(path.join(parts, part, d));
    }
  } catch {}
}

// ---- etag canonicalization: EXACT parity with importer._session_etag ----
// python: hashlib.sha256(json.dumps(manifest, sort_keys=True, default=str))
// i.e. sorted keys, ', ' / ': ' separators, ensure_ascii escaping.

function ensureAscii(s) {
  return String(s).replace(/[\u007f-\uffff]/g, (c) => {
    const cp = c.codePointAt(0);
    if (cp < 0x10000) return '\\u' + cp.toString(16).padStart(4, '0');
    const v = cp - 0x10000;
    const hi = (Math.floor(v / 0x400) + 0xd800).toString(16).padStart(4, '0');
    const lo = ((v % 0x400) + 0xdc00).toString(16).padStart(4, '0');
    return '\\u' + hi + '\\u' + lo;
  });
}

function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(canonical).join(', ') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ': ' + canonical(v[k])).join(', ') + '}';
}

function sessionEtag(manifest) {
  return crypto.createHash('sha256')
    .update(ensureAscii(canonical(manifest)))
    .digest('hex');
}

module.exports = {
  MANIFEST, manifestPath, readManifest, writeManifest, pidAlive, pidReallyAlive,
  purgeCaches, sessionEtag, canonical, ensureAscii, CACHE_DIRS,
};
