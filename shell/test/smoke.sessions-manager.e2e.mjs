// End-to-end Electron smoke for Slice 3: standalone Session Manager window
// (`src/sessions-picker.cjs`). Verifies grouping (Open / Parked / collapsed
// Culled), search across saved tab titles, inline Rename, Keep toggle, and
// guarded Cull → Force cull. Uses a throwaway temp --root.
import { _electron } from 'playwright';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');

const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-mgr-smoke-'));

function cli(...args) {
  const r = spawnSync(process.execPath, ['bin/terrarium.js', ...args, '--root', root], {
    cwd: shellDir, encoding: 'utf8',
  });
  assert.equal(r.status, 0, 'cli failed: ' + args.join(' ') + '\n' + r.stderr);
  return r;
}

function readManifest(name) {
  return JSON.parse(fs.readFileSync(path.join(root, name, 'session.json'), 'utf8'));
}

function writeManifest(name, patch) {
  const m = { ...readManifest(name), ...patch };
  fs.writeFileSync(path.join(root, name, 'session.json'), JSON.stringify(m, null, 2));
}

let ok = false;
try {
  // Seed 3 sessions: an unnamed Finances session with StashAway+Wise tabs,
  // an unscoped parked session with an undrained download (triggers cull guard),
  // and a culled session.
  cli('begin', '--name', 's-fin', '--scope', 'Finances', '--no-open');
  writeManifest('s-fin', {
    last_opened_at: '2026-12-01T10:00:00+00:00',
    tabs: [
      { index: 0, entries: [{ url: 'https://app.stashaway.sg/log-in', title: 'StashAway' }] },
      { index: 0, entries: [{ url: 'https://wise.com/', title: 'Wise' }] },
    ],
  });

  cli('begin', '--name', 's-guarded', '--no-open');
  writeManifest('s-guarded', { last_opened_at: '2026-12-01T09:00:00+00:00' });
  fs.writeFileSync(path.join(root, 's-guarded', 'downloads', 'stmt.pdf'), '%PDF');

  cli('begin', '--name', 's-old', '--no-open');
  cli('cull', 's-old', '--yes');

  const app = await _electron.launch({
    args: ['src/sessions-picker.cjs', '--root', root, '--class=terrarium-picker'],
    cwd: shellDir,
  });
  const win = await app.firstWindow();
  await win.waitForSelector('.card[data-session="s-fin"]', { timeout: 15000 });

  // 1. Culled collapsed by default; Parked sessions shown with tab previews
  assert.equal(await win.locator('.card[data-session="s-old"]').count(), 0, 'culled hidden by default');
  assert.ok(await win.locator('#culled-toggle').isVisible(), 'culled toggle visible');
  const previewText = await win.textContent('.card[data-session="s-fin"] .preview');
  assert.match(previewText, /StashAway · Wise \(2 tabs\)/);
  console.log('  initial list + collapsed culled ok');

  // 2. Search matches saved tab title even though session is unnamed
  await win.fill('#search', 'stashaway');
  assert.equal(await win.locator('.card').count(), 1);
  assert.equal(await win.locator('.card[data-session="s-fin"]').count(), 1);
  await win.fill('#search', '');
  console.log('  search-by-tab ok');

  // 3. Inline Rename updates UI and session.json
  await win.click('.card[data-session="s-fin"] button.act:has-text("Rename")');
  await win.waitForSelector('.inline-rename input', { state: 'visible' });
  await win.fill('.inline-rename input', 'Investments');
  await win.press('.inline-rename input', 'Enter');
  await win.waitForFunction(() => {
    const t = document.querySelector('.card[data-session="s-fin"] .title');
    return t && t.textContent === 'Investments';
  });
  assert.equal(readManifest('s-fin').label, 'Investments');
  console.log('  inline rename ok');

  // 4. Keep toggle persists keep:true
  await win.click('.card[data-session="s-fin"] button.act:has-text("Keep")');
  await win.waitForFunction(() => !!document.querySelector('.card[data-session="s-fin"] .keep-icon'));
  assert.equal(readManifest('s-fin').keep, true);
  console.log('  keep toggle ok');

  // 5. Guarded cull surfaces CLI warning, then Force cull succeeds
  await win.click('.card[data-session="s-guarded"] button.act:has-text("Cull")');
  await win.click('.card[data-session="s-guarded"] .inline-cull button:has-text("Confirm cull")');
  await win.waitForSelector('.inline-cull button:has-text("Force cull")', { timeout: 5000 });
  const guardMsg = await win.textContent('.inline-cull');
  assert.match(guardMsg, /undrained artifact/);
  await win.click('.inline-cull button:has-text("Force cull")');
  await win.waitForFunction(() => !document.querySelector('.card[data-session="s-guarded"]'));
  assert.equal(readManifest('s-guarded').state, 'culled');
  console.log('  guarded cull → force cull ok');

  // 6. Expanding culled shows both culled sessions
  await win.click('#culled-toggle');
  assert.equal(await win.locator('.card.is-culled').count(), 2);
  console.log('  culled toggle expand ok');

  await app.close();
  ok = true;
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (ok) console.log('SESSIONS-MANAGER SMOKE PASS');
process.exit(ok ? 0 : 1);
