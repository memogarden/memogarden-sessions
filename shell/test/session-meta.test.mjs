// session-meta.cjs — pure unit tests for label normalization, window title
// formatting, Session Pill text/tooltip, scope dot colors, and native menu
// template construction. Plain Node — no Electron.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const {
  MAX_LABEL_LEN,
  SCOPE_PALETTE,
  normalizeLabel,
  scopeColor,
  formatWindowTitle,
  formatPillText,
  formatPillTooltip,
  buildSessionMenuSpec,
} = require('../src/session-meta.cjs');

test('normalizeLabel: trims, collapses newlines/tabs, caps length, empty → null', () => {
  assert.equal(normalizeLabel(null), null);
  assert.equal(normalizeLabel(undefined), null);
  assert.equal(normalizeLabel('   \n\t  '), null);
  assert.equal(normalizeLabel('  Monthly\n\tstatements  '), 'Monthly statements');
  const over = 'a'.repeat(MAX_LABEL_LEN + 25);
  assert.equal(normalizeLabel(over).length, MAX_LABEL_LEN);
});

test('scopeColor: deterministic palette entry for scopes, neutral slate for unscoped', () => {
  assert.equal(scopeColor(null), '#6b7280');
  assert.equal(scopeColor(''), '#6b7280');
  const fin = scopeColor('Finances');
  assert.ok(SCOPE_PALETTE.includes(fin), 'scope gets palette color');
  assert.equal(scopeColor('  finances  '), fin, 'case/whitespace insensitive');
});

test('formatWindowTitle: surfaces label + scope cleanly with fallbacks', () => {
  assert.equal(
    formatWindowTitle('StashAway', { session: 's-20261201', label: 'Investments', scope: 'Finances' }),
    'StashAway — Investments [Finances] · Terrarium'
  );
  assert.equal(
    formatWindowTitle('StashAway', { session: 's-20261201', label: null, scope: 'Finances' }),
    'StashAway — Finances · s-20261201 · Terrarium'
  );
  assert.equal(
    formatWindowTitle('StashAway', { session: 's-20261201', label: 'Investments', scope: null }),
    'StashAway — Investments · Terrarium'
  );
  assert.equal(
    formatWindowTitle('StashAway', { session: 'default', label: null, scope: null }),
    'StashAway — default · Terrarium'
  );
  assert.equal(
    formatWindowTitle(null, { session: 's-1', label: 'Tax', scope: 'Finances' }),
    'Terrarium — Tax [Finances]'
  );
});

test('formatPillText: concise toolbar pill text across all label/scope combinations', () => {
  assert.equal(
    formatPillText({ session: 's-20261201', label: 'Investments', scope: 'Finances' }),
    'Finances · Investments'
  );
  assert.equal(
    formatPillText({ session: 's-20261201', label: null, scope: 'Finances' }),
    'Finances'
  );
  assert.equal(
    formatPillText({ session: 's-20261201', label: 'Investments', scope: null }),
    'Investments'
  );
  assert.equal(
    formatPillText({ session: 'default', label: null, scope: null }),
    'default'
  );
});

test('formatPillTooltip: includes full session identity, scope, and keep status', () => {
  const tip = formatPillTooltip({
    session: 's-20261201', label: 'Investments', scope: 'Finances', keep: true,
  });
  assert.match(tip, /Investments/);
  assert.match(tip, /Scope: Finances/);
  assert.match(tip, /Session: s-20261201/);
  assert.match(tip, /Keep: protected from cull/);

  const unscoped = formatPillTooltip({ session: 'default', label: null, scope: null, keep: false });
  assert.match(unscoped, /Scope: Unscoped/);
  assert.doesNotMatch(unscoped, /Keep:/);
});

test('buildSessionMenuSpec: reflects label, scope, tab count, keep checkbox, and action ids', () => {
  const spec = buildSessionMenuSpec(
    { session: 's-20261201', label: 'Investments', scope: 'Finances', keep: true },
    2
  );
  assert.equal(spec[0].enabled, false);
  assert.match(spec[0].label, /Investments.*s-20261201/);
  assert.equal(spec[1].enabled, false);
  assert.match(spec[1].label, /Scope: Finances · 2 tabs/);
  const keepItem = spec.find((i) => i.id === 'toggle_keep');
  assert.equal(keepItem.type, 'checkbox');
  assert.equal(keepItem.checked, true);
  const closeItem = spec.find((i) => i.id === 'dehydrate');
  assert.equal(closeItem.label, 'Close session');
  assert.ok(!closeItem.label.includes('&'), 'no unescaped & mnemonic in native menu label');
  const ids = spec.map((i) => i.id).filter(Boolean);
  assert.deepEqual(ids, [
    'rename_session', 'toggle_keep', 'copy_id', 'load_session', 'new_session', 'new_scoped_session', 'dehydrate',
  ]);
  const unscopedSpec = buildSessionMenuSpec({ session: 'default', label: null, scope: null, keep: false }, 1);
  assert.equal(unscopedSpec[1].label, 'Scope: Unscoped · 1 tab');
});
