'use strict';
// Save-page planner (save-page slice P0): PURE — no electron import (seam
// rule; node:test-able like downloads.cjs). Owns the capture-shape decisions
// the save path shares between the operator modal (P0) and the custody
// orchestration (P1):
//
// - planName  — the tabs.cjs savePage sanitize (title-or-host, strip,
//   trim, 60-char cap, hostish/'page' fallbacks) + timestamp + the mode's
//   extension: the modal name-field prefill and the P1 final-name source.
// - MODES     — the R2/R3 decision map: modal mode → webContents.savePage
//   type, mime, extension, and whether a resources dir is expected.
// - planTarget — custody uniqueTarget pre-pick BEFORE savePage (R3: pick
//   first, so Chromium's own ` (1)` suffixing can never collide), plus the
//   resources-dir glob stem derived from the PICKED target (never assume a
//   fixed path — enumerate only after the savePage promise resolves).
// - ensureExt — a user-typed name made mode-correct (P1 reuses this for the
//   verb path).
// - modeFor  — the mode-id lookup with the throw-on-unknown contract (the
//   orchestration entry resolves its MODES entry through this, never inline).
// - listResourceFiles — the post-save enumeration (P1): recursive walk of
//   the HTMLComplete resources dir (Chromium nests subdirs), sorted
//   deterministically; a missing dir is a legitimate zero-resource page
//   (never an error), any other read error propagates (the caller treats
//   enumeration failure as capture failure — no partial event set).
const path = require('path');
const fs = require('fs');
const { uniqueTarget } = require('./custody.cjs');

/** R2/R3 capture modes. Keys are the public mode ids (menu verb --mode,
 *  modal radios, event `mode` field). */
const MODES = {
  mhtml: { savePageMode: 'MHTML', mime: 'multipart/related', ext: '.mhtml' },
  html: { savePageMode: 'HTMLOnly', mime: 'text/html', ext: '.html' },
  'html+assets': { savePageMode: 'HTMLComplete', mime: 'text/html', ext: '.html', resources: true },
};

function modeFor(mode) {
  const m = MODES[mode];
  if (!m) throw new TypeError('unknown save mode: ' + JSON.stringify(mode));
  return m;
}

/** Hostname minus the leading www., or 'page' when the URL is unusable —
 *  the tabs.cjs hostish fallback, single-sourced here. */
function hostishFrom(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'page'; }
}

/** The tabs.cjs sanitize: title-or-hostish, strip everything outside
 *  [A-Za-z0-9._ -], trim, 60-char cap, hostish/'page' fallbacks. Returns
 *  the stem only (no stamp, no extension). */
function sanitizeStem(title, url) {
  const hostish = hostishFrom(url);
  return (String(title || hostish).replace(/[^A-Za-z0-9._ -]/g, '').trim().slice(0, 60) || hostish || 'page');
}

/** Same timestamp shape as today's savePage: 20261217T093015-style. */
function stampFor(now) {
  return (now || new Date()).toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
}

/** Full planned name for a capture: sanitized stem + '-' + stamp + the
 *  mode's extension. `now` is injectable so tests pin the exact name. */
function planName(title, url, mode, now) {
  const m = modeFor(mode);
  return sanitizeStem(title, url) + '-' + stampFor(now) + m.ext;
}

/** Pre-pick the unique target for `name` under the session downloads dir
 *  (custody uniqueTarget: an occupied name OR a live `.part` counts as
 *  taken → ` (i)` suffixing), and derive the HTMLComplete resources-dir
 *  glob stem (`<basename>_files`) from the PICKED target — the suffix is
 *  part of the bundle stem. Returns {target, resourcesGlob}; resourcesGlob
 *  is a NAME inside downloadsDir, to be probed only after savePage resolves. */
function planTarget(downloadsDir, name) {
  const target = uniqueTarget(downloadsDir, name);
  const stem = path.basename(target, path.extname(target));
  return { target, resourcesGlob: stem + '_files' };
}

/** A user-typed name made mode-correct: trimmed; the mode's extension
 *  appended unless the name already ends with it. Empty stays empty (the
 *  caller replans). */
function ensureExt(name, mode) {
  const m = modeFor(mode);
  const clean = String(name || '').trim();
  if (!clean) return '';
  return path.extname(clean) === m.ext ? clean : clean + m.ext;
}

/** Every regular file under `dir`, recursively (Chromium nests subdirs
 *  inside `<stem>_files` for some sites), deterministic name-order at each
 *  level. A missing/unreadable-as-dir `dir` (ENOENT/ENOTDIR) means the save
 *  legitimately produced no resources — returns [] rather than throwing.
 *  Any OTHER read error propagates: the save orchestration treats an
 *  enumeration failure as a failed capture (no download_captured at all —
 *  a failed save never leaves a partial event set). */
function listResourceFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return out;
    throw e;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) listResourceFiles(p, out);
    else if (ent.isFile()) out.push(p); // symlinks are never followed
  }
  return out;
}

module.exports = { MODES, modeFor, hostishFrom, sanitizeStem, planName, planTarget, ensureExt, listResourceFiles };
