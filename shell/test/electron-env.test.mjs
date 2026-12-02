// Regression test: the CLI's GUI-electron spawn sites must strip
// ELECTRON_RUN_AS_NODE from the child env. The CLI itself often runs under
// that flag (the shell's Ctrl+N / Session Pill menu and the Session Manager
// spawn it via the electron binary as plain node); without stripping, the
// spawned "GUI" electron also boots as plain node, tries to execute the app
// DIRECTORY as a script, and dies instantly-silently (stdio ignored) —
// found live 2026-12-01: Session Manager open/New/Scoped and Session Pill
// New/Load menu items did nothing on 0.1.0-18.
// Source-scan discipline (same style as seam.test.mjs): bin/terrarium.js is
// a run-on-require script, so the spawn contract is pinned textually.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'terrarium.js');
const src = fs.readFileSync(CLI, 'utf8');

test('CLI electron spawns strip ELECTRON_RUN_AS_NODE (electronGuiEnv at every GUI spawn site)', () => {
  assert.match(src, /function electronGuiEnv\(\)/, 'helper defined');
  assert.match(src, /ELECTRON_RUN_AS_NODE[\s\S]{0,60}process\.env/, 'helper strips the flag from process.env');

  const sites = src.match(/spawn(Sync)?\(electronPath/g) || [];
  assert.equal(sites.length, 3, 'exactly three electron spawn sites (picker, open, sessions)');
  const envUses = src.match(/env: electronGuiEnv\(\)/g) || [];
  assert.ok(
    envUses.length >= sites.length,
    `every electron spawn passes electronGuiEnv() (${envUses.length} uses for ${sites.length} sites)`
  );
  // The ONLY sanctioned ELECTRON_RUN_AS_NODE references: the strip helper and
  // the two intentional CLI-spawn sites (shell main.cjs + sessions-picker.cjs
  // spawn the CLI under the flag deliberately — that part is correct).
  const bare = src.split('function electronGuiEnv').slice(1).join('')
    .match(/ELECTRON_RUN_AS_NODE/g) || [];
  assert.equal(bare.length, 1, 'flag referenced only inside the strip helper');
});

test('CLI open splits WM_CLASS: terrarium-bg for --background, terrarium for foreground (#27)', () => {
  assert.match(src, /background \? 'terrarium-bg' : 'terrarium'/, 'background/foreground WM_CLASS split present');
  assert.match(src, /'--class=' \+ wmClass/, 'open passes split wmClass');
});
