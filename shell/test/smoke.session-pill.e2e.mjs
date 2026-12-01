// End-to-end Electron smoke for Slice 1 + 2: Session Pill, live inline
// rename, keep toggle, window title formatting, dehydrate/rehydrate
// persistence, and the standalone scope picker's optional label field.
// Uses a throwaway temp --root — never touches operator sessions.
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-pill-smoke-'));
const NAME = 's-20261201999999';
const fixtureHtml = path.join(root, 'page.html');
fs.writeFileSync(fixtureHtml, '<!doctype html><html><head><title>StashAway</title></head><body>ok</body></html>');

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

function readManifest(name) {
  return JSON.parse(fs.readFileSync(path.join(root, name, 'session.json'), 'utf8'));
}

function readEvents(name) {
  return fs.readFileSync(path.join(root, name, 'events.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

let ok = false;
try {
  // 1. Standalone scope picker: optional label + scope card click
  const cfgDir = path.join(root, 'cfg');
  fs.mkdirSync(path.join(cfgDir, 'terrarium'), { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'terrarium', 'scopes.json'),
    JSON.stringify({ scopes: ['Finances', 'Household'] }));
  const choiceFile = path.join(root, 'choice.json');
  const pickerApp = await _electron.launch({
    args: ['src/picker.cjs', '--out', choiceFile, '--class=terrarium-picker'],
    cwd: shellDir,
    env: { ...process.env, TERRARIUM_CONFIG_DIR: cfgDir },
  });
  const pickerWin = await pickerApp.firstWindow();
  await pickerWin.waitForSelector('#sessionlabel', { timeout: 10000 });
  await pickerWin.fill('#sessionlabel', 'Tax prep');
  await pickerWin.click('button.card:has-text("Finances")');
  for (let i = 0; i < 40 && !fs.existsSync(choiceFile); i++) await sleep(100);
  assert.ok(fs.existsSync(choiceFile), 'picker wrote choice file');
  const choice = JSON.parse(fs.readFileSync(choiceFile, 'utf8'));
  assert.deepEqual(choice, { scope: 'Finances', label: 'Tax prep' });
  try { await pickerApp.close(); } catch {}
  console.log('  picker ok:', JSON.stringify(choice));

  // 2. Scoped session boot (unnamed initially) → pill shows scope, title shows scope + id
  const r = spawnSync(process.execPath, [
    'bin/terrarium.js', 'begin', '--name', NAME, '--scope', 'Finances', '--no-open', '--root', root,
  ], { cwd: shellDir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);

  const app = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', 'file://' + fixtureHtml],
    cwd: shellDir,
  });
  const win = await chromeWindow(app);
  await win.waitForSelector('.tab.active', { timeout: 15000 });
  await sleep(600);

  const initPill = await win.textContent('#session-pill .pill-text');
  assert.equal(initPill, 'Finances');
  const initKept = await win.$eval('#session-pill', (el) => el.classList.contains('is-kept'));
  assert.equal(initKept, false);
  const initTitle = await app.evaluate(() => globalThis.__terrariumWin.getTitle());
  assert.match(initTitle, /StashAway — Finances · s-20261201999999 · Terrarium/);
  console.log('  initial pill/title ok:', initPill, '|', initTitle);

  // 3. Inline rename via chrome:rename-session (exact path invoked by native menu)
  await app.evaluate(() => {
    globalThis.__terrariumWin.webContents.focus();
    globalThis.__terrariumWin.webContents.send('chrome:rename-session', { label: '' });
  });
  await win.waitForSelector('#rename-input', { state: 'visible', timeout: 5000 });
  const omniHidden = await win.$eval('#omni', (el) => el.style.display === 'none');
  assert.equal(omniHidden, true, 'omnibox hidden while renaming');
  await win.fill('#rename-input', 'Investments');
  await win.press('#rename-input', 'Enter');
  await win.waitForSelector('#omni', { state: 'visible', timeout: 5000 });
  await sleep(200);

  const renamedPill = await win.textContent('#session-pill .pill-text');
  assert.equal(renamedPill, 'Finances · Investments');
  const renamedTitle = await app.evaluate(() => globalThis.__terrariumWin.getTitle());
  assert.equal(renamedTitle, 'StashAway — Investments [Finances] · Terrarium');
  assert.equal(readManifest(NAME).label, 'Investments');
  assert.ok(readEvents(NAME).some((e) => e.event === 'session_labeled' && e.label === 'Investments'));
  console.log('  live rename ok:', renamedPill, '|', renamedTitle);

  // 4. Toggle keep live
  await win.evaluate(() => window.terrarium.invoke('toggle_keep', {}));
  await sleep(200);
  const keptNow = await win.$eval('#session-pill', (el) => el.classList.contains('is-kept'));
  assert.equal(keptNow, true, 'keep shield shown on pill');
  assert.equal(readManifest(NAME).keep, true);
  console.log('  keep toggle ok');

  // 5. Close (dehydrate) & reopen → label, scope, keep persist
  await app.close();
  await sleep(400);
  const parked = readManifest(NAME);
  assert.equal(parked.state, 'dehydrated');
  assert.equal(parked.label, 'Investments');
  assert.equal(parked.scope, 'Finances');
  assert.equal(parked.keep, true);

  const app2 = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root],
    cwd: shellDir,
  });
  const win2 = await chromeWindow(app2);
  await win2.waitForSelector('.tab.active', { timeout: 15000 });
  await sleep(400);
  assert.equal(await win2.textContent('#session-pill .pill-text'), 'Finances · Investments');
  assert.equal(await win2.$eval('#session-pill', (el) => el.classList.contains('is-kept')), true);
  await app2.close();
  console.log('  rehydrate persistence ok');

  ok = true;
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (ok) console.log('SESSION-PILL SMOKE PASS');
process.exit(ok ? 0 : 1);
