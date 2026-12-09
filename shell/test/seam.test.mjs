import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Seam discipline (architecture §6): src/adapter/surface.cjs is the ONLY
// main-process module that imports electron. chrome-preload.cjs and
// opener-facade.preload.cjs are exempt (renderer context: require('electron')
// IS the sanctioned API there).
// items.cjs imports nothing electron — it runs in plain node via the CLI.

test('adapter seam: no electron imports outside the sanctioned places', () => {
  const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const violations = [];
  for (const f of fs.readdirSync(srcDir)) {
    if (!f.endsWith('.cjs') && !f.endsWith('.js')) continue;
    if (f === 'chrome-preload.cjs') continue; // renderer preload — sanctioned
    if (f === 'opener-facade.preload.cjs') continue; // renderer preload — sanctioned (#33)
    const text = fs.readFileSync(path.join(srcDir, f), 'utf8');
    if (/require\(\s*['"]electron['"]\s*\)|from\s+['"]electron['"]/.test(text)) {
      violations.push('src/' + f);
    }
  }
  const adapterDir = path.join(srcDir, 'adapter');
  const adapterFiles = fs.readdirSync(adapterDir).filter((f) => f.endsWith('.cjs'));
  assert.ok(adapterFiles.includes('surface.cjs'), 'surface.cjs exists');
  assert.deepEqual(violations, [],
    'electron imports found outside the seam: ' + violations.join(', ')
    + ' — route them through src/adapter/surface.cjs');
});
