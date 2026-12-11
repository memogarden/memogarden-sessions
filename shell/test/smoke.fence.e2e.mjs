// End-to-end Electron smoke for the held-tab fence (F1, 12-11 UX review):
// 1. MOUNT-TIME BOUNDS — the regression: a daemon `use` on the already-
//    active tab mounts the shield via setControl → syncShield, which never
//    rode a layout(); the view sat 0×0 until the next activate/resize and
//    wheel/pointer hit-tests fell through to the held page. The shield must
//    carry full page bounds THE MOMENT it mounts.
// 2. AGENT-VISIBLE FENCE STATE — tabs.list() `fenced` is true while the
//    shield covers the active held tab, false after release.
// 3. BANNER LIVE — held.html renders in the shield view.
// 4. SCROLL-INTO-VIEW CONFOUNDER — a synthetic click on a below-fold
//    element scrolls the page while held (expected agent input-class
//    behavior; the 12-11 "operator scrolled the page" observation is
//    explainable by this alone — documented, not a leak).
// Scratch --root only — never touches operator sessions.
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-fence-smoke-'));
const NAME = 's-fence-smoke';
const pageUrl = 'file://' + path.join(shellDir, 'test', 'fixtures', 'fence-probe', 'page.html');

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
    args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', pageUrl],
    cwd: shellDir,
  });
  const win = await chromeWindow(app);
  await win.waitForSelector('.tab.active', { timeout: 20000 });
  // wait for the fixture page to commit (file:// commits fast, but the box
  // may be loaded — poll the committed URL)
  let tabId = null;
  const cDeadline = Date.now() + 20000;
  while (Date.now() < cDeadline && tabId == null) {
    tabId = await app.evaluate((pageUrl) => {
      const t = globalThis.__terrariumTabs;
      for (const [id, v] of t.views) {
        if (v.view.webContents.getURL() === pageUrl) return id;
      }
      return null;
    }, pageUrl);
    if (tabId == null) await sleep(400);
  }
  assert.ok(tabId != null, 'fixture page committed');

  // ---- 1+2: fence mounts WITH bounds; fenced telemetry flips ----
  const mounted = await app.evaluate((tabId) => {
    const t = globalThis.__terrariumTabs;
    t.setControl(tabId, { control: 'agent', useQueued: false, handback: false, reason: 'fence smoke' });
    const listed = t.list().tabs.find((x) => x.id === tabId);
    const bounds = t.shield ? t.shield.getBounds() : null;
    const content = t.win.getContentBounds();
    return { bounds, content, fenced: listed ? listed.fenced : null, control: listed ? listed.control : null };
  }, tabId);
  assert.equal(mounted.control, 'agent', 'tab is agent-held');
  assert.ok(mounted.fenced, 'list() fenced=true while the shield covers the held tab');
  assert.ok(mounted.bounds, 'shield view exists after setControl (no layout() needed)');
  assert.ok(mounted.bounds.width > 0 && mounted.bounds.height > 0,
    'shield has NON-ZERO bounds at mount (was the 0×0 leak window): ' + JSON.stringify(mounted.bounds));
  assert.equal(mounted.bounds.width, mounted.content.width, 'shield spans the content width');
  assert.equal(mounted.bounds.height, mounted.content.height - 76, 'shield spans the page area (76px chrome)');
  console.log('  mount ok: shield bounds ' + JSON.stringify(mounted.bounds) + ' at setControl time, fenced=' + mounted.fenced);

  // ---- 3: banner live in the shield renderer ----
  const banner = await app.evaluate(() => {
    const t = globalThis.__terrariumTabs;
    return t.shield.webContents.executeJavaScript(
      'document.getElementById("bar") ? document.getElementById("bar").textContent : ""');
  });
  assert.match(String(banner), /Agent is using this tab/, 'held banner rendered in the shield');
  console.log('  banner ok');

  // ---- 4: synthetic click on a below-fold element scrolls the held page ----
  const scroll = await app.evaluate((tabId) => {
    const t = globalThis.__terrariumTabs;
    const v = t.views.get(tabId);
    return v.view.webContents.executeJavaScript('window.scrollY')
      .then((before) => t.click(tabId, '#deep-target')
        .then((res) => v.view.webContents.executeJavaScript('window.scrollY')
          .then((after) => ({ before, after, mode: res && res.mode }))));
  }, tabId);
  assert.ok(scroll.after > scroll.before + 100,
    'below-fold click scrolled the page while held (before=' + scroll.before + ' after=' + scroll.after + ')');
  console.log('  scrollIntoView ok: page moved ' + scroll.before + '→' + scroll.after + ' under the fence (mode ' + scroll.mode + ')');

  // ---- release: fence lifts, telemetry flips back ----
  const released = await app.evaluate((tabId) => {
    const t = globalThis.__terrariumTabs;
    t.setControl(tabId, { control: 'open', useQueued: false, handback: false, reason: null });
    const listed = t.list().tabs.find((x) => x.id === tabId);
    return { fenced: listed.fenced, shieldUp: !!t.shield };
  }, tabId);
  assert.equal(released.fenced, false, 'fenced=false after release');
  assert.equal(released.shieldUp, false, 'shield unmounted after release');

  ok = true;
} finally {
  try { if (app) await app.close(); } catch {}
  try { await sleep(300); } catch {}
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (ok) console.log('FENCE SMOKE PASS');
process.exit(ok ? 0 : 1);
