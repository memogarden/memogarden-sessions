// End-to-end Electron smoke for find-in-page (Ctrl+F): controller →
// chrome find row → findInPage → found-in-page counter → Enter/Shift+Enter
// stepping → Esc close with the match kept selected → reopen with the
// query restored → toolbar-focus close. Scratch --root only — never
// touches operator sessions.
//
// Opening is driven via app.evaluate(find.open) — the RUNNERS.find body —
// for input-path independence: the accelerator→runner wiring is
// data-driven machinery shared by every shortcut, pinned by
// test/keymap.test.mjs (find: CmdOrCtrl+F + menu item) and end-to-end by
// the held-hotkeys smoke (synthetic Ctrl+T rides the shield glue's
// dispatch since the #38 fix); this smoke covers everything below it.
// Doctrine correction 2026-12-30 (issue #38 research): the 12-09 note
// "synthetic input CANNOT fire menu accelerators at all" was WRONG —
// sendInputEvent fires accelerators fine on a page that does not consume
// the key (measured V12, Electron 45.5.0); what eats an accelerator is a
// page-level keydown preventDefault guard (the held.html shield guard).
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-find-smoke-'));
const NAME = 's-find-smoke';
const fixtureHtml = path.join(root, 'page.html');
fs.writeFileSync(fixtureHtml, '<!doctype html><html><head><title>Needles</title></head><body>'
  + '<p>needle one needle two needle three</p>'
  + '<p>plain paragraph without the haystack word</p></body></html>');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function chromeWindow(electronApp) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const w = electronApp.windows().find((x) => x.url().includes('chrome/index.html'));
    if (w) return w;
    await sleep(250);
  }
  throw new Error('chrome UI window not found');
}
const countText = (win) => win.evaluate(() => (document.getElementById('find-count') || {}).textContent || '');
async function waitForCount(win, want, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if ((await countText(win)) === want) return;
    await sleep(120);
  }
  throw new Error('find-count never reached ' + JSON.stringify(want) + ' (saw ' + JSON.stringify(await countText(win)) + ')');
}

let app = null;
let ok = false;
try {
  const r = spawnSync(process.execPath, [
    'bin/terrarium.js', 'begin', '--name', NAME, '--no-open', '--root', root,
  ], { cwd: shellDir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);

  app = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', 'file://' + fixtureHtml],
    cwd: shellDir,
  });
  const win = await chromeWindow(app);
  await win.waitForSelector('.tab.active', { timeout: 15000 });
  await sleep(500); // let the fixture page settle

  // 0. The built menu (the accelerator registry) carries Find with a live
  // click handler — the runtime artifact of keymap.buildMenuSpec + RUNNERS
  // wiring (physical-key firing is shared machinery, see header note).
  const menuItem = await app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu().items[0].submenu.items
      .filter((i) => i.label === 'Find in page…');
    return items.map((i) => ({ label: i.label, accel: String(i.accelerator), clickable: typeof i.click === 'function' }));
  });
  assert.equal(menuItem.length, 1, 'exactly one Find menu item');
  assert.match(menuItem[0].accel, /Ctrl\+F/i);
  assert.ok(menuItem[0].clickable, 'Find item has a click handler');
  console.log('  menu registration ok:', JSON.stringify(menuItem[0]));

  // 1. Open (the RUNNERS.find body): the find row appears and takes focus
  await app.evaluate(() => globalThis.__terrariumFind.open());
  await win.waitForSelector('#find-input', { state: 'visible', timeout: 5000 });
  assert.equal(
    await win.evaluate(() => document.activeElement && document.activeElement.id),
    'find-input', 'find input takes focus');
  console.log('  open + focus ok');

  // 2. Typing runs the search: 3 matches, first one active
  await win.keyboard.type('needle');
  await waitForCount(win, '1/3');
  console.log('  search + counter ok (1/3)');

  // 3. Enter steps forward, Shift+Enter steps back
  await win.keyboard.press('Enter');
  await waitForCount(win, '2/3');
  await win.keyboard.press('Shift+Enter');
  await waitForCount(win, '1/3');
  console.log('  Enter/Shift+Enter stepping ok');

  // 4. Esc closes; the omnibox slot is restored and the search stopped
  await win.keyboard.press('Escape');
  await win.waitForSelector('#find-input', { state: 'hidden', timeout: 5000 });
  assert.equal(
    await app.evaluate(() => globalThis.__terrariumFind.openState),
    false, 'controller closed on Esc');
  const sel = await app.evaluate(() =>
    globalThis.__terrariumTabs.activeWc().executeJavaScript('String(window.getSelection())'));
  assert.match(sel, /needle/, 'Esc keeps the found match as a selection');
  console.log('  Esc close + keepSelection ok');

  // 5. Reopen: query restored, search re-run, count repopulates
  await app.evaluate(() => globalThis.__terrariumFind.open());
  await win.waitForSelector('#find-input', { state: 'visible', timeout: 5000 });
  assert.equal(await win.inputValue('#find-input'), 'needle', 'query survives close/reopen');
  await waitForCount(win, '1/3');
  console.log('  reopen re-find ok');

  // 6. Toolbar focus move closes the bar — blur-close semantics (focus a
  // visible toolbar control; the omnibox itself is display:none while the
  // find row holds the slot, and .focus() on a hidden element no-ops)
  await win.evaluate(() => document.getElementById('session-pill').focus());
  await win.waitForSelector('#find-input', { state: 'hidden', timeout: 5000 });
  assert.equal(await app.evaluate(() => globalThis.__terrariumFind.openState), false);
  console.log('  blur-close ok');

  ok = true;
} finally {
  try { if (app) await app.close(); } catch {}
  try { await sleep(300); } catch {}
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (ok) console.log('FIND SMOKE PASS');
process.exit(ok ? 0 : 1);
