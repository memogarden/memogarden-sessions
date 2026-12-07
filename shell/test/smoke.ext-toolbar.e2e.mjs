// Extension toolbar smoke (M8 slice 3) via playwright's Electron driver.
// Boots the shell with ALL fixtures (visit-marker, browser-ns-module,
// action-popup) and asserts FUNCTIONALLY, in order (HANDOVER: assert
// behavior, not targets):
//   1. the vendored <browser-action-list> landed in the chrome UI toolbar
//      (before #session-pill, partition attribute set) with a shadow-root
//      action node for action-popup — the only fixture with a manifest `action`
//   2. clicking the action node opens the extension's action popup window
//      (chrome-extension://<id>/popup.html, DOM sentinel present)
//   3. the popup's RUNTIME badge ("3", setBadgeText from the popup FRAME —
//      Electron 45 SW chrome.action is a stub that never reaches the
//      actionMap, see the fixture) paints on the toolbar node through the
//      browserAction.update push loop
//   4. closing the popup window programmatically drops it from windows()
//      (focus choreography deliberately NOT asserted — KWin/live verify is
//      a parent-side scratch session)
//   5. dispatchCommand('_execute_action') re-opens the popup (activateClick
//      end-to-end, incl. the toolbar anchor probe)
//   6. extension_popup_opened landed in events.jsonl
import { _electron } from 'playwright';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');

const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturesDir = path.join(shellDir, 'test', 'fixtures');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-toolbar-smoke-'));
const NAME = 'extsmoke';

function events(name) {
  try {
    return fs.readFileSync(path.join(root, name, 'events.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Content scripts need a real origin (see smoke.extensions.e2e.mjs); the
// toolbar itself does not, but the same boot shape keeps the smokes comparable.
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><html><head><title>toolbar smoke page</title></head><body><h1 id="h">toolbar-smoke</h1></body></html>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

let ok = false;
let app = null;
try {
  const created = spawnSync(process.execPath, ['bin/terrarium.js', 'create', NAME, '--root', root], { cwd: shellDir, encoding: 'utf8' });
  assert.equal(created.status, 0, 'create failed: ' + created.stderr);

  app = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', 'http://127.0.0.1:' + port + '/'],
    cwd: shellDir,
    env: { ...process.env, MEMOGARDEN_EXTENSIONS_DIR: fixturesDir },
  });

  // Boot synchronization (main-smoke parity): globals appear when main()
  // finishes — evaluating earlier races the boot and reads undefined.
  async function chromeWindow(electronApp) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const w = electronApp.windows().find((x) => x.url().includes('chrome/index.html'));
      if (w) return w;
      await sleep(300);
    }
    throw new Error('chrome UI window not found');
  }
  const win = await chromeWindow(app);
  await win.waitForSelector('.tab.active', { timeout: 15000 });

  // -- 0. action-popup registered (all fixtures load from the shared dir)
  let exts = [];
  for (let i = 0; i < 40 && !exts.some((x) => x.name === 'action-popup'); i++) {
    exts = await app.evaluate(() =>
      (globalThis.__terrariumExtensions && globalThis.__terrariumExtensions.loaded) || []);
    if (!exts.some((x) => x.name === 'action-popup')) await sleep(250);
  }
  const act = exts.find((x) => x.name === 'action-popup');
  assert.ok(act, 'action-popup fixture loaded: ' + JSON.stringify(exts));
  assert.ok(exts.some((x) => x.name === 'visit-marker'), 'visit-marker loaded alongside (shared dir)');
  console.log('  registered ok:', act.name, act.id, '+ visit-marker');

  const popupUrlPrefix = 'chrome-extension://' + act.id + '/popup.html';

  // -- 1. toolbar element + shadow action node
  let toolbar = null;
  for (let i = 0; i < 60 && !toolbar; i++) {
    toolbar = await win.evaluate((extId) => {
      const list = document.getElementById('ext-actions');
      if (!list || !list.shadowRoot) return null;
      const pill = document.getElementById('session-pill');
      const node = list.shadowRoot.querySelector('[id="' + extId + '"]');
      return {
        beforePill: !!pill && list.nextElementSibling === pill,
        partition: list.getAttribute('partition'),
        nodeCount: list.shadowRoot.querySelectorAll('.action').length,
        hasNode: !!node,
      };
    }, act.id).catch(() => null);
    if (!toolbar || !toolbar.hasNode) { toolbar = null; await sleep(300); }
  }
  assert.ok(toolbar, 'browser-action-list with shadow action node for action-popup appeared: ' + JSON.stringify(toolbar));
  assert.ok(toolbar.beforePill, 'list sits before #session-pill');
  assert.equal(toolbar.partition, 'persist:main', 'partition attribute pinned to the extensions session');
  console.log('  toolbar ok:', JSON.stringify(toolbar));

  const findPopupPage = () => app.windows().find((w) => w.url().startsWith(popupUrlPrefix));

  // -- 2. click opens the action popup (synthetic click is enough — the
  //       component listens for 'click', not trusted-only activation)
  await win.evaluate((extId) => {
    document.getElementById('ext-actions').shadowRoot.querySelector('[id="' + extId + '"]').click();
  }, act.id);
  let popup = null;
  for (let i = 0; i < 50 && !popup; i++) {
    popup = findPopupPage();
    if (!popup) await sleep(300);
  }
  assert.ok(popup, 'popup window opened at ' + popupUrlPrefix);
  await popup.waitForSelector('[data-ext-popup="loaded"]', { timeout: 10000 });
  console.log('  popup ok:', popup.url());

  // -- 2b. the popup window must become VISIBLE (library 4.10.0's only
  //        show() trigger is preferred-size-changed and load() never shows;
  //        the app maps it when the library doesn't — the invisible-popup
  //        class must never silently return)
  let visible = false;
  for (let i = 0; i < 40 && !visible; i++) {
    visible = await app.evaluate(({ BrowserWindow }, prefix) => {
      const w = BrowserWindow.getAllWindows().find((x) => {
        try { return x.webContents.getURL().startsWith(prefix); }
        catch { return false; }
      });
      return w ? w.isVisible() : false;
    }, popupUrlPrefix).catch(() => false);
    if (!visible) await sleep(300);
  }
  assert.ok(visible, 'popup BrowserWindow becomes VISIBLE (invisible-popup regression)');
  console.log('  popup visible ok');

  // -- 2c. popup <-> SW messaging verdict (diagnostic, not just pass/fail:
  //        'ok' = the engine routes chrome.runtime messaging across
  //        contexts; 'fail'/'timeout' = a split at the engine layer — an
  //        extension vault could not bootstrap in this shell)
  let pong = null;
  for (let i = 0; i < 40 && pong === null; i++) {
    pong = await popup.evaluate(() => document.documentElement.getAttribute('data-pong')).catch(() => null);
    if (pong === null) await sleep(300);
  }
  assert.ok(pong === 'ok', 'popup->SW chrome.runtime messaging verdict: ' + JSON.stringify(pong)
    + " ('ok' expected; 'fail' = response error or sync throw; 'timeout' = SW listener never answered — engine-layer messaging gap)");
  console.log('  pong ok:', pong);

  // -- 3. the popup's runtime badge painted through the update push loop
  let badgeText = null;
  for (let i = 0; i < 40 && badgeText !== '3'; i++) {
    badgeText = await win.evaluate((extId) => {
      const l = document.getElementById('ext-actions');
      const n = l && l.shadowRoot ? l.shadowRoot.querySelector('[id="' + extId + '"] .badge') : null;
      return n ? n.textContent : null;
    }, act.id).catch(() => null);
    if (badgeText !== '3') await sleep(300);
  }
  assert.equal(badgeText, '3', 'runtime badge text painted through the update push');
  console.log('  badge ok:', badgeText);

  // -- 4. programmatic close drops the popup from windows()
  const found = await app.evaluate(({ BrowserWindow }, prefix) => {
    const w = BrowserWindow.getAllWindows().find((x) => {
      try { return x.webContents.getURL().startsWith(prefix); }
      catch { return false; }
    });
    if (w) { w.close(); return true; }
    return false;
  }, popupUrlPrefix);
  assert.ok(found, 'popup BrowserWindow reachable from main');
  let closed = false;
  for (let i = 0; i < 50 && !closed; i++) {
    closed = !findPopupPage();
    if (!closed) await sleep(300);
  }
  assert.ok(closed, 'popup window closed and gone from windows()');
  console.log('  popup close ok');

  // -- 5. dispatchCommand('_execute_action') re-opens the popup — the
  //       activateClick path end-to-end (anchor probe runs against the
  //       real toolbar element; win=null → this.win fallback)
  await app.evaluate((e, id) => globalThis.__terrariumExtensions.dispatchCommand(id, '_execute_action', null), act.id);
  let popup2 = null;
  for (let i = 0; i < 50 && !popup2; i++) {
    popup2 = findPopupPage();
    if (!popup2) await sleep(300);
  }
  assert.ok(popup2, 'dispatchCommand re-opened the popup');
  await popup2.waitForSelector('[data-ext-popup="loaded"]', { timeout: 10000 });
  console.log('  dispatch ok:', popup2.url());

  // -- 6. popup opens are facts: extension_popup_opened in the event lane
  let opened = null;
  for (let i = 0; i < 40 && !opened; i++) {
    opened = events(NAME).find((e) => e.event === 'extension_popup_opened' && e.extension_id === act.id);
    if (!opened) await sleep(250);
  }
  assert.ok(opened, 'extension_popup_opened emitted');
  console.log('  event ok: extension_popup_opened', opened.url || '(url pending)');

  await app.close();
  app = null;
  ok = true;
  console.log('TOOLBAR SMOKE PASS');
} finally {
  if (!ok) {
    console.log('TOOLBAR SMOKE FAILED — session root kept at ' + root);
    try { if (app) await app.close(); } catch {}
  } else {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  server.close();
}
