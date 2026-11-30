'use strict';
// Omnibox input → URL (with search fallback), plus the capture edge policy
// filter mirroring the daemon's _visitable_url: chrome/about/error pages
// never become facts; SPA route changes count; reloads are kept (facts are
// observations). chrome-extension:// added to the skip list — pages of
// loaded extensions are shell infrastructure, not user trajectory.
const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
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
