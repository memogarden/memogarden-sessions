// End-to-end Electron smoke for issue #34 (ctrl/middle-click background tab
// opening) over REAL Chromium input: a ctrl+click on a plain link must birth
// the target tab OFF-active (opener keeps the active slot — the Chrome
// parity the fix adds), while a window.open button birth must foreground
// (parity unchanged). The disposition verdict is captured at the create()
// seam (birth log patched in the main process) so the smoke reports the
// OBSERVED Chromium disposition, not an assumption about it — if Electron
// ever stops mapping ctrl+click to 'background-tab' this fails loudly with
// the observation. Scratch --root only — never touches operator sessions.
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-bgopen-smoke-'));
const NAME = 's-bgopen-smoke';
const fixtureDir = path.join(shellDir, 'test', 'fixtures', 'background-open');
const fixtureUrl = 'file://' + path.join(fixtureDir, 'index.html');
const secondUrl = 'file://' + path.join(fixtureDir, 'second.html');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function chromeWindow(electronApp) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const w = electronApp.windows().find((x) => x.url().includes('chrome/index.html'));
    if (w) return w;
    await sleep(250);
  }
  throw new Error('chrome UI window not found');
}

let app = null;
let ok = false;
try {
  const r = spawnSync(process.execPath, [
    'bin/terrarium.js', 'begin', '--name', NAME, '--no-open', '--root', root,
  ], { cwd: shellDir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);

  app = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', fixtureUrl],
    cwd: shellDir,
  });
  const win = await chromeWindow(app);
  await win.waitForSelector('.tab.active', { timeout: 20000 });

  // Wait for the fixture page to commit (file:// is fast; the box may be
  // loaded — poll with headroom, fence-smoke style).
  let openerTabId = null;
  const cDeadline = Date.now() + 45000;
  while (Date.now() < cDeadline && openerTabId == null) {
    const rows = await app.evaluate(`(() => {
      const t = globalThis.__terrariumTabs;
      return t.list().tabs.map((x) => ({ id: x.id, url: x.url }));
    })()`).catch(() => []);
    const mine = rows.find((x) => x.url === fixtureUrl);
    if (mine) openerTabId = mine.id;
    else await sleep(500);
  }
  assert.ok(openerTabId != null, 'fixture page committed');

  // Birth log at the create() seam: args[5] is the background flag the
  // window-open handler derived from the payload disposition (embedded
  // expression — this playwright's evaluate arg-passing arrived opaque).
  await app.evaluate(`(() => {
    const t = globalThis.__terrariumTabs;
    t.__bgOpenLog = [];
    const orig = t.create.bind(t);
    t.create = (...args) => {
      const id = orig(...args);
      t.__bgOpenLog.push({ id, url: args[0], openerId: args[4] ?? null, background: !!args[5] });
      return id;
    };
    return true;
  })()`);

  // The page view's Playwright Page (WebContentsView webContents surface as
  // a CDP target like any page — clicks here are real trusted input).
  let page = null;
  const pDeadline = Date.now() + 15000;
  while (Date.now() < pDeadline && !page) {
    page = app.windows().find((x) => x.url() === fixtureUrl);
    if (!page) await sleep(250);
  }
  assert.ok(page, 'fixture page surfaced as a Playwright Page');

  const mainState = () => app.evaluate(`(() => {
    const t = globalThis.__terrariumTabs;
    return {
      births: t.__bgOpenLog || [],
      activeId: t.activeId,
      tabs: t.list().tabs.map((x) => ({ id: x.id, url: x.url, active: x.active })),
    };
  })()`);
  const pollUntil = async (cond) => {
    const deadline = Date.now() + 10000;
    let st = null;
    while (Date.now() < deadline) {
      st = await mainState();
      if (cond(st)) return st;
      await sleep(150);
    }
    return st;
  };
  const rowFor = (st, id) => st.tabs.find((x) => x.id === id);

  // ---- Scenario A (the issue): ctrl+click the plain link ----
  await page.click('#lnk', { modifiers: ['Control'] });
  // Birth is synchronous at the create() seam but the born view's URL
  // commits asynchronously — the poll waits for the committed URL too,
  // otherwise the row read races the load.
  const a = await pollUntil((st) => st.births.length >= 1 && st.tabs.length >= 2
    && (rowFor(st, st.births[0] && st.births[0].id) || {}).url === secondUrl);
  assert.equal(a.births.length, 1, 'exactly one tab born from the ctrl+click');
  const bgBirth = a.births[0];
  // THE disposition capture: ctrl+click must have been observed as
  // 'background-tab'. If this fires with background=false, Chromium's
  // disposition mapping changed — read the birth log in the message.
  assert.equal(bgBirth.background, true,
    'ctrl+click birth must be background (observed births: ' + JSON.stringify(a.births) + ')');
  assert.equal(bgBirth.url, secondUrl, 'born tab targets the link URL');
  assert.equal(bgBirth.openerId, openerTabId, 'born tab records its opener (#33 composes)');
  assert.equal(a.tabs.length, 2, '2 tabs after the ctrl+click');
  assert.equal(a.activeId, openerTabId,
    'the OPENER tab is still active after a ctrl+click (the #34 fix itself)');
  const bgRow = rowFor(a, bgBirth.id);
  assert.ok(bgRow, 'born tab is in the strip');
  assert.equal(bgRow.url, secondUrl);
  assert.equal(bgRow.active, false, 'born tab sits off-active');
  console.log('  ctrl+click ok: born off-active, opener stays active —', JSON.stringify(a.births));

  // ---- Scenario B: window.open button — foreground parity unchanged ----
  await page.click('#btn');
  const b = await pollUntil((st) => st.births.length >= 2 && st.tabs.length >= 3
    && (rowFor(st, st.births[1] && st.births[1].id) || {}).url === secondUrl);
  assert.equal(b.births.length, 2, 'exactly one more tab born from window.open');
  const fgBirth = b.births[1];
  assert.equal(fgBirth.background, false,
    'window.open birth must be foreground (observed births: ' + JSON.stringify(b.births) + ')');
  assert.equal(fgBirth.url, secondUrl);
  assert.equal(fgBirth.openerId, openerTabId);
  assert.equal(b.tabs.length, 3, '3 tabs after the button click');
  assert.equal(b.activeId, fgBirth.id, 'window.open born tab IS active (parity unchanged)');
  assert.equal(rowFor(b, fgBirth.id).active, true);
  assert.equal(rowFor(b, openerTabId).active, false,
    'opener lost the active slot to the foregrounded birth');
  console.log('  window.open ok: born AND active —', JSON.stringify(fgBirth));

  ok = true;
} finally {
  try { if (app) await app.close(); } catch {}
  try { await sleep(300); } catch {}
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (ok) console.log('BACKGROUND-OPEN SMOKE PASS');
process.exit(ok ? 0 : 1);
