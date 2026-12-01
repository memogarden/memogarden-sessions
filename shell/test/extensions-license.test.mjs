// electron-chrome-extensions licensing trap (architecture §11): versions
// ≤4.5.x are GPL-3-classified and must never resolve — the pin is ^4.10.0
// (MIT). This guard fails the suite if the tree ever resolves an older
// major, or if the package.json pin drifts below the MIT boundary.
import { test } from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('package.json pins electron-chrome-extensions ^4.10.0 (MIT boundary)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(shellDir, 'package.json'), 'utf8'));
  const pin = pkg.dependencies['electron-chrome-extensions'];
  assert.ok(pin, 'dependency declared');
  assert.match(pin, /^\^4\.(1[0-9]|[2-9][0-9])/, 'pin is ^4.10.0-or-newer-minor, got: ' + pin);
});

test('resolved electron-chrome-extensions is MIT and >= 4.10.0', () => {
  // fs, not require — the package's exports map blocks './package.json'
  const p = JSON.parse(fs.readFileSync(
    path.join(shellDir, 'node_modules', 'electron-chrome-extensions', 'package.json'), 'utf8'));
  assert.equal(p.license, 'MIT', 'license must be MIT (≤4.5.x is GPL-3), got: ' + p.license);
  const [maj, min] = p.version.split('.').map(Number);
  assert.ok(maj > 4 || (maj === 4 && min >= 10), 'resolved version >= 4.10.0, got: ' + p.version);
});
