'use strict';
// Omnibox input → URL (with search fallback), plus the capture edge policy
// filter mirroring the daemon's _visitable_url: chrome/about/error pages
// never become facts; SPA route changes count; reloads are kept (facts are
// observations). chrome-extension:// added to the skip list — pages of
// loaded extensions are shell infrastructure, not user trajectory.
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
// Local-path shape (2026-12-16): a leading `/` or `~/` is a filesystem path,
// not a URL. Desktop launchers hand the desktop Exec a PLAIN PATH (KIO passes
// `terrarium open default %u` `/home/…/f.html`, not a file:// URI), and agent
// verbs legitimately take absolute paths — both must become file:// URLs
// instead of mangling into `https://home/…` (ERR_NAME_NOT_RESOLVED). Only the
// `~/` tilde form expands (via os.homedir()); `~` alone and `~user/x` stay
// put, and relative paths keep the existing search/https fallbacks
// (cwd-dependent paths are ambiguous).
const PATH_SHAPE = /^(~\/|\/)/;
// Argv URL-shape test (issue #13): does a string LOOK like a URL at all —
// scheme chars then ':' — regardless of scheme? Used by main.cjs to pick
// URL candidates out of process argv (start URL + second-instance
// forwards). Relaxed from `<scheme>://` so data:/mailto: pass, and from
// ^https?:// so file:// forwards stop being silently dropped.
const URL_SHAPE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const KNOWN_SCHEMES = new Set([
  'http', 'https', 'file', 'about', 'view-source', 'devtools',
  'chrome', 'chrome-extension', 'edge', 'data', 'mailto',
]);
const NON_VISITABLE = /^(chrome:\/\/|chrome-error:\/\/|about:|devtools:\/\/|view-source:|edge:\/\/|chrome-extension:\/\/)/i;

function visitable(url) {
  return typeof url === 'string' && url !== '' && !NON_VISITABLE.test(url);
}

const SEARCH = 'https://duckduckgo.com/?q=';

function toURL(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  // paths first (before scheme/search fallbacks): an absolute path is never
  // a URL. `~/` expands; pathToFileURL percent-encodes (spaces, `#`, `%`).
  if (PATH_SHAPE.test(s)) {
    const abs = s.startsWith('~/') ? path.join(os.homedir(), s.slice(2)) : s;
    try { return pathToFileURL(abs).href; } catch { return null; }
  }
  // localhost first: "localhost:7428" would otherwise parse as scheme "localhost"
  if (/^localhost(:\d+)?([/?#]|$)/i.test(s)) return 'http://' + s;
  const m = s.match(SCHEME);
  if (m) {
    // known scheme → passthrough; unknown word before ':' is a host:port ("example.com:8080")
    return KNOWN_SCHEMES.has(m[1].toLowerCase()) ? s : 'https://' + s;
  }
  if (s.includes(' ') || !s.includes('.')) return SEARCH + encodeURIComponent(s);
  return 'https://' + s;
}

module.exports = { visitable, toURL, SEARCH, URL_SHAPE };
