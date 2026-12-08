// Extension toolbar smoke (M8 slice 3 + popup-anchor slice) via playwright's
// Electron driver. Boots the shell with ALL fixtures (visit-marker,
// browser-ns-module, action-popup) and asserts FUNCTIONALLY, in order
// (HANDOVER: assert behavior, not targets):
//   1. the vendored <browser-action-list> landed in the chrome UI toolbar
//      (before #session-pill, partition attribute set) with a shadow-root
//      action node for action-popup — the only fixture with a manifest `action`
//   2. clicking the action node opens the popup as an IN-WINDOW overlay
//      (Wayland popup-anchor slice: the library's detached PopupView can
//      never be positioned/sized here — client window moves are dropped,
//      pre- and post-map) — so: NO detached chrome-extension:// window,
//      overlay bounds icon-anchored and clamped (not the 25×25
//      preferred-size-less blip), DOM sentinel present
//   3. popup <-> SW messaging verdict over the overlay (data-pong:
//      'ok' = the engine routes chrome.runtime messaging across contexts;
//      'fail'/'timeout' = engine-layer gap — an extension vault could not
//      bootstrap in this shell)
//   4. the popup's RUNTIME badge ("3", setBadgeText from the popup FRAME —
//      Electron 45 SW chrome.action is a stub that never reaches the
//      actionMap, see the fixture) paints on the toolbar node through the
//      browserAction.update push loop
//   5. icon re-click toggles the overlay closed; dispatchCommand
//      ('_execute_action') re-opens it; Esc closes it (before-input-event)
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
  const overlayRef = () => app.evaluate(() => {
    const o = (globalThis.__terrariumExtensions || {}).popupOverlay;
    if (!o || !o.view) return null;
    try { return { url: o.view.webContents.getURL(), bounds: o.view.getBounds(), ext: o.extensionId }; }
    catch { return null; }
  }).catch(() => null);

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

  // -- 2. click opens the popup as an IN-WINDOW overlay (synthetic click is
  //       enough — the component listens for 'click')
  await win.evaluate((extId) => {
    document.getElementById('ext-actions').shadowRoot.querySelector('[id="' + extId + '"]').click();
  }, act.id);
  let overlay = null;
  for (let i = 0; i < 50 && !overlay; i++) {
    overlay = await overlayRef();
    if (!overlay || !overlay.url.startsWith(popupUrlPrefix)) overlay = null; // pre-navigation url is ''
    if (!overlay) await sleep(300);
  }
  assert.ok(overlay, 'popup overlay opened and loading ' + popupUrlPrefix);
  assert.ok(overlay.url.startsWith(popupUrlPrefix), 'overlay loads the popup URL: ' + overlay.url);
  // NO detached window: the library's PopupView is destroyed — no new
  // BrowserWindow beyond the chrome UI + http tab pages.
  const detached = await app.evaluate((e, prefix) => {
    const { BrowserWindow } = e;
    return BrowserWindow.getAllWindows().filter((w) => {
      try { return w.webContents.getURL().startsWith(prefix); }
      catch { return false; }
    }).length;
  }, popupUrlPrefix);
  assert.equal(detached, 0, 'library detached popup window must be destroyed (Wayland: it cannot be positioned), found: ' + detached);
  console.log('  overlay ok:', overlay.url, 'bounds', JSON.stringify(overlay.bounds), 'detached windows:', detached);

  // -- 2b. overlay bounds icon-anchored + clamped (the positioning-class
  //        regression guard): right-aligned under the action node
  //        (library updatePosition parity, in content coords), size at the
  //        overlay defaults — never 25×25.
  const nodeRect = await win.evaluate((extId) => {
    const l = document.getElementById('ext-actions');
    const n = l && l.shadowRoot ? l.shadowRoot.querySelector('[id="' + extId + '"]') : null;
    if (!n) return null;
    const r = n.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }, act.id);
  assert.ok(nodeRect, 'action node rect readable from the chrome UI');
  const winBounds = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('chrome/index.html')).getContentBounds());
  const OVERLAY_W = 380, OVERLAY_H = 600, GAP = 5, MARGIN = 8;
  const expX = Math.min(Math.max(nodeRect.x + nodeRect.width - OVERLAY_W, MARGIN), Math.max(MARGIN, winBounds.width - OVERLAY_W - MARGIN));
  const expY = Math.min(Math.max(nodeRect.y + nodeRect.height + GAP, 76), Math.max(76, winBounds.height - OVERLAY_H - MARGIN));
  assert.ok(Math.abs(overlay.bounds.x - expX) <= 2, 'overlay x icon-anchored: ' + overlay.bounds.x + ' vs expected ' + expX);
  assert.ok(Math.abs(overlay.bounds.y - expY) <= 2, 'overlay y under the icon: ' + overlay.bounds.y + ' vs expected ' + expY);
  assert.equal(overlay.bounds.width, Math.min(OVERLAY_W, winBounds.width - MARGIN * 2), 'overlay width at the clamped default');
  assert.equal(overlay.bounds.height, Math.min(OVERLAY_H, winBounds.height - 76 - MARGIN * 2), 'overlay height at the clamped default');
  console.log('  bounds ok:', JSON.stringify(overlay.bounds), 'expected x/y', expX + '/' + expY);

  const overlayWc = () => app.evaluate(() => {
    const o = (globalThis.__terrariumExtensions || {}).popupOverlay;
    if (!o || !o.view) return null;
    return !!o.view.webContents;
  }).catch(() => false);

  // -- 3. popup <-> SW messaging verdict over the overlay (diagnostic, not
  //       just pass/fail: 'ok' = the engine routes chrome.runtime messaging
  //       across contexts; 'fail'/'timeout' = engine-layer gap — an
  //       extension vault could not bootstrap in this shell). The overlay
  //       sits on persist:main, so the crx frame preloads must reach it.
  let pong = null;
  for (let i = 0; i < 40 && pong === null; i++) {
    pong = await app.evaluate(() => {
      const o = (globalThis.__terrariumExtensions || {}).popupOverlay;
      if (!o || !o.view) return null;
      return o.view.webContents.executeJavaScript('document.documentElement.getAttribute("data-pong")').catch(() => null);
    }).catch(() => null);
    if (pong === null) await sleep(300);
  }
  assert.ok(pong === 'ok', 'popup->SW chrome.runtime messaging verdict: ' + JSON.stringify(pong)
    + " ('ok' expected; 'fail' = response error or sync throw; 'timeout' = SW listener never answered — engine-layer messaging gap)");
  console.log('  pong ok:', pong);
  assert.ok(await overlayWc(), 'overlay webContents alive after messaging');

  // -- 4. the popup's runtime badge painted through the update push loop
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

  // -- 5a. icon re-click toggles the overlay closed (Chrome parity)
  await win.evaluate((extId) => {
    document.getElementById('ext-actions').shadowRoot.querySelector('[id="' + extId + '"]').click();
  }, act.id);
  let toggledClosed = false;
  for (let i = 0; i < 40 && !toggledClosed; i++) {
    toggledClosed = !(await overlayRef());
    if (!toggledClosed) await sleep(300);
  }
  assert.ok(toggledClosed, 'icon re-click toggles the overlay closed');
  console.log('  toggle close ok');

  // -- 5b. dispatchCommand('_execute_action') re-opens the overlay — the
  //        activateClick path end-to-end (anchor probe runs against the
  //        real toolbar element; win=null → this.win fallback)
  await app.evaluate((e, id) => globalThis.__terrariumExtensions.dispatchCommand(id, '_execute_action', null), act.id);
  let overlay2 = null;
  for (let i = 0; i < 50 && !overlay2; i++) {
    overlay2 = await overlayRef();
    if (!overlay2 || !overlay2.url.startsWith(popupUrlPrefix)) overlay2 = null;
    if (!overlay2) await sleep(300);
  }
  assert.ok(overlay2 && overlay2.url.startsWith(popupUrlPrefix), 'dispatchCommand re-opened the overlay');
  console.log('  dispatch ok:', overlay2.url);

  // -- 5c. window resize closes the overlay (Chrome parity: popups close on
  //        move/resize — an open overlay would hold stale bounds). Also
  //        asserts no detached window appeared in the shuffle.
  const resized = await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('chrome/index.html'));
    if (!w) return false;
    const [wd, ht] = w.getContentSize();
    w.setSize(wd + 120, ht + 60);
    return true;
  });
  assert.ok(resized, 'chrome window resized from main');
  let resizeClosed = false;
  for (let i = 0; i < 40 && !resizeClosed; i++) {
    resizeClosed = !(await overlayRef());
    if (!resizeClosed) await sleep(300);
  }
  assert.ok(resizeClosed, 'window resize closes the overlay (stale-bounds class)');
  const detachedAfterResize = await app.evaluate((e, prefix) => {
    const { BrowserWindow } = e;
    return BrowserWindow.getAllWindows().filter((w) => {
      try { return w.webContents.getURL().startsWith(prefix); }
      catch { return false; }
    }).length;
  }, popupUrlPrefix);
  assert.equal(detachedAfterResize, 0, 'no detached window after resize');
  console.log('  resize close ok (detached:', detachedAfterResize + ')');

  // -- 5d. re-open for the Esc test
  await app.evaluate((e, id) => globalThis.__terrariumExtensions.dispatchCommand(id, '_execute_action', null), act.id);
  let overlay3 = null;
  for (let i = 0; i < 50 && !overlay3; i++) {
    overlay3 = await overlayRef();
    if (!overlay3 || !overlay3.url.startsWith(popupUrlPrefix)) overlay3 = null;
    if (!overlay3) await sleep(300);
  }
  assert.ok(overlay3 && overlay3.url.startsWith(popupUrlPrefix), 'overlay re-opened after resize (dispatch)');
  console.log('  re-open ok:', overlay3.url);

  // -- 5e. Esc closes the overlay (before-input-event on the overlay
  //        webContents; sendInputEvent rides the same input pipeline)
  await app.evaluate(() => {
    const o = (globalThis.__terrariumExtensions || {}).popupOverlay;
    o.view.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    o.view.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  });
  let escClosed = false;
  for (let i = 0; i < 40 && !escClosed; i++) {
    escClosed = !(await overlayRef());
    if (!escClosed) await sleep(300);
  }
  assert.ok(escClosed, 'Escape closes the overlay (before-input-event)');
  console.log('  esc close ok');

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
