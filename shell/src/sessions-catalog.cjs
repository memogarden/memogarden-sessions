'use strict';
// Session catalog for the standalone Session Manager (pure Node — no
// Electron imports). Scans a sessions root, reconciles live/stale-open PIDs,
// extracts tab previews for both dehydrated and culled manifests, sorts
// Open → Dehydrated → Culled by recency, and supports multi-token search
// across label, session ID, scope, and saved tab titles/URLs.
const fs = require('fs');
const path = require('path');
const { readManifest, pidReallyAlive } = require('./persist.cjs');
const { normalizeLabel, scopeColor } = require('./session-meta.cjs');

const STATE_RANK = { open: 0, dehydrated: 1, culled: 2 };

function hostFromUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.hostname.replace(/^www\./i, '') || null;
    }
    if (u.protocol === 'file:') {
      return path.basename(u.pathname) || 'file';
    }
    return u.protocol.replace(/:$/, '') || null;
  } catch {
    return null;
  }
}

/**
 * Normalize manifest.tabs into compact { title, url, host } previews.
 * Handles both dehydrated tabs ({ entries: [{url, title}], index }) and
 * culled tabs ({ url, title }).
 */
function extractTabPreviews(rawTabs) {
  if (!Array.isArray(rawTabs)) return [];
  const out = [];
  for (const t of rawTabs) {
    if (!t || typeof t !== 'object') continue;
    let url = null;
    let title = null;
    if (Array.isArray(t.entries)) {
      const active = (t.index != null && t.entries[t.index])
        || t.entries[t.entries.length - 1]
        || null;
      if (active && typeof active === 'object') {
        url = typeof active.url === 'string' ? active.url : null;
        title = typeof active.title === 'string' ? active.title.trim() : null;
      }
    } else {
      url = typeof t.url === 'string' ? t.url : null;
      title = typeof t.title === 'string' ? t.title.trim() : null;
    }
    const host = hostFromUrl(url);
    if (!url && !title) continue;
    out.push({ title: title || host || url, url, host });
  }
  return out;
}

/**
 * Compact one-line summary of the session's tabs (up to 3 distinct labels)
 * so unnamed sessions like s-20261201011233 stay recognizable at a glance.
 */
function formatTabPreview(tabs) {
  if (!tabs.length) return '';
  const seen = new Set();
  const parts = [];
  for (const t of tabs) {
    const piece = (t.title || t.host || '').trim();
    if (!piece) continue;
    const short = piece.length > 34 ? piece.slice(0, 33) + '…' : piece;
    const key = short.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(short);
    if (parts.length >= 3) break;
  }
  return parts.join(' · ');
}

function relativeTime(iso, nowMs) {
  if (!iso || typeof iso !== 'string') return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor(((nowMs ?? Date.now()) - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return diffMin + 'm ago';
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return diffHr + 'h ago';
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return diffDay + 'd ago';
  const diffMo = Math.floor(diffDay / 30);
  if (diffMo < 12) return diffMo + 'mo ago';
  return Math.floor(diffDay / 365) + 'y ago';
}

function effectiveState(manifest, isPidAlive) {
  if (manifest.state === 'culled') return 'culled';
  if (manifest.state === 'open' && isPidAlive(manifest.pid)) return 'open';
  return 'dehydrated';
}

function listSessions(root, opts) {
  const nowMs = (opts && opts.nowMs) ?? Date.now();
  const isPidAlive = (opts && opts.isPidAlive) || pidReallyAlive;
  if (!root || !fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root);
  const out = [];
  for (const entry of entries) {
    const dir = path.join(root, entry);
    try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
    const m = readManifest(dir);
    if (!m || typeof m !== 'object') continue;
    const name = m.name || entry;
    const state = effectiveState(m, isPidAlive);
    const label = normalizeLabel(m.label);
    const scope = (typeof m.scope === 'string' && m.scope.trim()) ? m.scope.trim() : null;
    const tabs = extractTabPreviews(m.tabs);
    const lastActivityAt = m.last_opened_at || m.last_closed_at || m.created_at || null;
    out.push({
      name,
      label,
      scope,
      scopeColor: scopeColor(scope),
      keep: !!m.keep,
      state,
      tabCount: Array.isArray(m.tabs) ? m.tabs.length : 0,
      tabs,
      tabPreview: formatTabPreview(tabs),
      lastActivityAt,
      relativeTime: relativeTime(lastActivityAt, nowMs),
      createdAt: m.created_at || null,
      lastOpenedAt: m.last_opened_at || null,
      lastClosedAt: m.last_closed_at || null,
      culledAt: m.culled_at || null,
    });
  }
  return sortSessions(out);
}

function sortSessions(sessions) {
  return [...sessions].sort((a, b) => {
    const ra = STATE_RANK[a.state] ?? 9;
    const rb = STATE_RANK[b.state] ?? 9;
    if (ra !== rb) return ra - rb;
    const ta = a.lastActivityAt ? Date.parse(a.lastActivityAt) : 0;
    const tb = b.lastActivityAt ? Date.parse(b.lastActivityAt) : 0;
    const va = Number.isFinite(ta) ? ta : 0;
    const vb = Number.isFinite(tb) ? tb : 0;
    if (va !== vb) return vb - va;
    return String(a.name).localeCompare(String(b.name));
  });
}

/**
 * Multi-token case-insensitive search across label, session ID, scope,
 * state, and all saved tab titles/URLs/hosts. Every token must match.
 */
function matchesQuery(session, query) {
  if (!query || typeof query !== 'string') return true;
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const parts = [
    session.name || '',
    session.label || '',
    session.scope || 'unscoped',
    session.state || '',
    session.keep ? 'keep' : '',
  ];
  for (const t of (session.tabs || [])) {
    if (t.title) parts.push(t.title);
    if (t.url) parts.push(t.url);
    if (t.host) parts.push(t.host);
  }
  const haystack = parts.join('\n').toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}

module.exports = {
  STATE_RANK,
  hostFromUrl,
  extractTabPreviews,
  formatTabPreview,
  relativeTime,
  effectiveState,
  listSessions,
  sortSessions,
  matchesQuery,
};
