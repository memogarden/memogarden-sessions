'use strict';
// Scope-picker config: the operator's scope labels for "Begin New Scoped
// Session" (~/.config/terrarium/scopes.json, XDG-overridable). Pure module
// (no electron) so the CLI can render the effective list — the same
// doctrine as keymap.cjs ("edit file + restart, no rebuild"; here the
// picker reads it fresh on every begin, so not even a restart is needed).
const fs = require('fs');
const os = require('os');
const path = require('path');

function configPath() {
  const base = process.env.TERRARIUM_CONFIG_DIR
    || process.env.XDG_CONFIG_HOME
    || path.join(os.homedir(), '.config');
  return path.join(base, 'terrarium', 'scopes.json');
}

/**
 * Load the configured scope labels. JSON shape: {"scopes": ["Finances", …]}.
 * An object's `scopes` array of strings is the contract; entries that are
 * not non-empty strings are warned + skipped. Missing file → empty list
 * (loaded: false), invalid JSON → empty list + warning. Never throws.
 * Returns { scopes, warnings, path, loaded }.
 */
function loadScopes(userPath) {
  const p = userPath || configPath();
  const warnings = [];
  let scopes = [];
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') warnings.push('config unreadable (' + e.message + ') — empty list in use');
    return { scopes, warnings, path: p, loaded: false };
  }
  const arr = raw && raw.scopes;
  if (!Array.isArray(arr)) {
    warnings.push('no "scopes" array found — empty list in use');
    return { scopes, warnings, path: p, loaded: true };
  }
  for (const s of arr) {
    if (typeof s === 'string' && s.trim()) scopes.push(s.trim());
    else warnings.push('non-string or empty scope entry ignored: ' + JSON.stringify(s));
  }
  return { scopes, warnings, path: p, loaded: true };
}

/** The manifest/drain label limit (CLI validation mirrors it). */
const MAX_SCOPE_LEN = 200;

module.exports = { configPath, loadScopes, MAX_SCOPE_LEN };
