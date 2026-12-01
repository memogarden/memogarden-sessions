'use strict';
// Session display metadata & formatting (pure module — no Electron imports,
// unit-testable in plain Node). Centralizes label normalization, window
// title formatting, Session Pill text, and scope-dot colors so the shell,
// CLI, and picker share one contract.

const MAX_LABEL_LEN = 120;

// Muted, high-contrast-on-light palette for scope indicator dots.
// Deterministic hash on the scope name so a given scope (e.g. Finances)
// always carries the same visual cue across windows without extra config.
const SCOPE_PALETTE = [
  '#2b6e5a', // pine
  '#2c5ea8', // cobalt
  '#8c4a9e', // plum
  '#b45309', // amber
  '#0f766e', // teal
  '#be3455', // rose
  '#4f46e5', // indigo
  '#4d7c0f', // moss
];

/**
 * Normalize a human session label: collapse whitespace/newlines to single
 * spaces, trim, cap at MAX_LABEL_LEN. Empty/non-string -> null.
 */
function normalizeLabel(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_LABEL_LEN);
}

/**
 * Deterministic color for a scope string; null/empty scope returns neutral
 * slate so unscoped sessions stay visually distinct from scoped ones.
 */
function scopeColor(scope) {
  if (typeof scope !== 'string' || !scope.trim()) return '#6b7280';
  const key = scope.trim().toLowerCase();
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return SCOPE_PALETTE[(h >>> 0) % SCOPE_PALETTE.length];
}

/**
 * Format the browser window title (Alt-Tab + KDE taskbar):
 *   "<Tab> — <Label> [<Scope>] · Terrarium"
 * Falls back cleanly when label and/or scope are absent.
 */
function formatWindowTitle(tabTitle, meta) {
  const m = meta || {};
  const session = m.session || '';
  const label = normalizeLabel(m.label);
  const scope = (typeof m.scope === 'string' && m.scope.trim()) ? m.scope.trim() : null;
  let ident;
  if (label && scope) ident = label + ' [' + scope + ']';
  else if (label) ident = label;
  else if (scope) ident = scope + ' · ' + session;
  else ident = session;
  const tab = (typeof tabTitle === 'string' && tabTitle.trim())
    ? tabTitle.trim().slice(0, 80)
    : null;
  if (!tab) return ident ? 'Terrarium — ' + ident : 'Terrarium';
  return tab + ' — ' + (ident ? ident + ' · Terrarium' : 'Terrarium');
}

/**
 * Concise text for the toolbar Session Pill (far-right of omnibox).
 * Keeps width compact so upcoming extension icons fit cleanly to its left.
 */
function formatPillText(meta) {
  const m = meta || {};
  const session = m.session || 'Terrarium';
  const label = normalizeLabel(m.label);
  const scope = (typeof m.scope === 'string' && m.scope.trim()) ? m.scope.trim() : null;
  if (scope && label) return scope + ' · ' + label;
  if (label) return label;
  if (scope) return scope;
  return session;
}

/**
 * Multi-line tooltip for the Session Pill (full details without cluttering
 * the toolbar).
 */
function formatPillTooltip(meta) {
  const m = meta || {};
  const lines = [];
  const label = normalizeLabel(m.label);
  if (label) lines.push(label);
  lines.push('Scope: ' + (m.scope ? m.scope : 'Unscoped (follows scope policy)'));
  lines.push('Session: ' + (m.session || ''));
  if (m.keep) lines.push('Keep: protected from cull');
  lines.push('Click for session actions');
  return lines.join('\n');
}

/**
 * Pure descriptor for the native Session Pill menu (Menu.buildFromTemplate
 * compatible once `click` handlers are bound by main.cjs).
 */
function buildSessionMenuSpec(meta, tabCount) {
  const m = meta || {};
  const label = normalizeLabel(m.label);
  const scope = (typeof m.scope === 'string' && m.scope.trim()) ? m.scope.trim() : null;
  const n = Number.isFinite(tabCount) ? tabCount : 0;
  const tabWord = n === 1 ? '1 tab' : n + ' tabs';
  const items = [
    {
      label: label ? label + '  (' + m.session + ')' : String(m.session || 'Terrarium'),
      enabled: false,
    },
    {
      label: 'Scope: ' + (scope || 'Unscoped') + ' · ' + tabWord,
      enabled: false,
    },
    { type: 'separator' },
    { id: 'rename_session', label: 'Rename session…' },
    {
      id: 'toggle_keep',
      label: 'Keep session (protect from cull)',
      type: 'checkbox',
      checked: !!m.keep,
    },
    { id: 'copy_id', label: 'Copy session ID' },
    { type: 'separator' },
    { id: 'load_session', label: 'Load / Switch session…' },
    { id: 'new_session', label: 'New session' },
    { id: 'new_scoped_session', label: 'New scoped session…' },
    { type: 'separator' },
    { id: 'dehydrate', label: 'Close session' },
  ];
  return items;
}

module.exports = {
  MAX_LABEL_LEN,
  SCOPE_PALETTE,
  normalizeLabel,
  scopeColor,
  formatWindowTitle,
  formatPillText,
  formatPillTooltip,
  buildSessionMenuSpec,
};
