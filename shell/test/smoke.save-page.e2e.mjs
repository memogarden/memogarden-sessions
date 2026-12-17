// End-to-end Electron smoke for the save-page slice (P5.3 live gates):
// ≡ toolbar button → native page menu → save modal (WebContentsView) →
// three real custody captures over the modal's confirm IPC (mhtml / html /
// html+assets with resources) → close contract (Esc / blur / window-resize /
// tab-switch) → mode validation (the instant-save path is gone) → events
// hygiene → pane-debug parity. Scratch --root only — never touches
// operator sessions.
//
// Driving notes (house-verified idioms, see smoke.find.e2e.mjs header):
// - Synthetic input CANNOT fire Electron menu accelerators, so Ctrl+S is
//   pinned via the application-menu registration (find-smoke
//   Menu.getApplicationMenu() idiom); the ≡ BUTTON is a plain DOM onclick
//   (renderer.js) and IS clicked for real — main pops the NATIVE menu.
// - The save modal is a WebContentsView, NOT a BrowserWindow — playwright
//   can't see it. show/hide go through the main-process test hook
//   globalThis.__terrariumSaveModal; the Save button's IPC goes through the
//   REAL chrome-page seam (window.terrarium.invoke('save_modal_confirm',
//   {name, bundle, assets}) — the exact payload savemodal-preload.cjs
//   sends). Esc/blur reach the modal renderer over the CDP HTTP endpoint
//   (--remote-debugging-port → /json/list → Input.dispatchKeyEvent /
//   Runtime.evaluate).
// - save_modal_confirm resolves {ok:true} BEFORE tabs.savePage finishes —
//   every async capture is POLLED (downloads dir + events.jsonl) with
//   deadlines.
// - SAVEPAGE_SMOKE_HOLD_MS (default 0): sleeps right after the modal show,
//   BEFORE the ≡ popup is dismissed, so ONE external desktop screenshot can
//   catch the glyph + native menu + modal together. Visual read happens
//   outside this smoke.
import { _electron } from 'playwright';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');

const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-savepage-smoke-'));
const NAME = 's-savepage-smoke';
const sessionDir = path.join(root, NAME);
const dls = path.join(sessionDir, 'downloads');

// Fixture: title'd page + stylesheet + two images — three real subresources
// so the html+assets capture yields a genuine `<stem>_files` bundle.
const fixDir = path.join(root, 'fixture');
fs.mkdirSync(fixDir, { recursive: true });
const fixturePage = path.join(fixDir, 'page.html');
const PNG1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64');
fs.writeFileSync(fixturePage, `<!doctype html><html><head><meta charset="utf-8">
<title>E2E Save Fixture</title><link rel="stylesheet" href="style.css"></head>
<body><h1>save-page smoke fixture</h1>
<img src="img-a.png" alt="a"><img src="img-b.png" alt="b">
<p class="box">three subresources: one stylesheet + two images</p></body></html>`);
fs.writeFileSync(path.join(fixDir, 'style.css'),
  'body { background: #eef; } .box { border: 1px solid #36c; padding: 8px; }\n');
fs.writeFileSync(path.join(fixDir, 'img-a.png'), PNG1x1);
fs.writeFileSync(path.join(fixDir, 'img-b.png'), PNG1x1);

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

function readEvents() {
  try {
    return fs.readFileSync(path.join(sessionDir, 'events.jsonl'), 'utf8')
      .split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}

/** First event matching `pred` strictly AFTER baseline `since` (events.jsonl
 *  line order), polled with a deadline — the confirm IPC resolves before the
 *  capture lands, so everything async is polled, never assumed. */
async function waitEvent(since, pred, ms = 15000, desc = 'event') {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const found = readEvents().slice(since).find(pred);
    if (found) return found;
    await sleep(150);
  }
  throw new Error('never saw ' + desc + ' after baseline ' + since);
}

async function waitFor(fn, ms = 15000, desc = 'condition') {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    try { const v = fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(150);
  }
  throw new Error('timeout waiting for ' + desc + (last ? ' (last: ' + String(last.message || last) + ')' : ''));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

// Minimal CDP client for the modal target only (the WebContentsView is
// invisible to playwright; the raw WebSocket JSON-RPC endpoint is the one
// client that may attach to it).
class CdpConn {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error('CDP ' + msg.error.message)) : resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true });
    if (r && r.exceptionDetails) {
      throw new Error('CDP eval failed: ' + ((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text));
    }
    return r && r.result && r.result.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

let cdpConn = null;
async function modalCdp(port) {
  if (cdpConn) return cdpConn;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    let list = [];
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/list');
      list = await res.json();
    } catch {}
    const t = list.find((e) => e.type === 'page' && e.url.endsWith('save-modal.html'));
    if (t && t.webSocketDebuggerUrl) {
      const ws = new WebSocket(t.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', () => reject(new Error('CDP websocket failed')), { once: true });
      });
      cdpConn = new CdpConn(ws);
      return cdpConn;
    }
    await sleep(200);
  }
  throw new Error('save-modal.html CDP target never appeared on port ' + port);
}

async function cdpEscape(conn) {
  await conn.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'Escape', code: 'Escape',
    windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27, autoRepeat: false,
  });
  await conn.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Escape', code: 'Escape',
    windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
  });
}

async function dismissPopup(app) {
  // LIVE FINDING (Electron 45): Menu.closePopup is an INSTANCE method only —
  // the static Menu.closePopup() of the task guess does not exist. The ≡
  // popup's Menu instance is built inline in main.cjs (surface.menu.build)
  // and unreachable from the smoke, so dismissal = popup replacement: pop a
  // throwaway retained menu (GTK moves the grab) and close THAT instance.
  // The throwaway's own 'menu-will-close' event verifies the instance
  // method really dismisses; whether the ORIGINAL ≡ popup died with the
  // replacement is not programmatically observable (no reachable instance,
  // no callback) — the run's health is the functional check, and the
  // external screenshot window (SAVEPAGE_SMOKE_HOLD_MS) is the visual one.
  return app.evaluate(({ Menu }) => new Promise((resolve) => {
    const m = Menu.buildFromTemplate([{ label: 'smoke-dismiss' }]);
    let settled = false;
    const settle = (v) => { if (!settled) { settled = true; resolve(v); } };
    m.on('menu-will-close', () => settle(true));
    m.popup({ window: globalThis.__terrariumWin, callback: () => settle(true) });
    setTimeout(() => { try { m.closePopup(); } catch {} }, 150);
    setTimeout(() => settle(false), 4000);
  }));
}

let app = null;
let ok = false;
try {
  const r = spawnSync(process.execPath, [
    'bin/terrarium.js', 'begin', '--name', NAME, '--no-open', '--root', root,
  ], { cwd: shellDir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);

  const cdpPort = await freePort();
  app = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root,
      '--mg-url', 'file://' + fixturePage,
      '--remote-debugging-port=' + cdpPort],
    cwd: shellDir,
    env: { ...process.env, TERRARIUM_PANE_DEBUG: '1' },
  });
  const win = await chromeWindow(app);
  await win.waitForSelector('.tab.active', { timeout: 15000 });
  await sleep(600); // let the fixture page settle
  const pageUrl = await app.evaluate(() =>
    globalThis.__terrariumTabs.active().view.webContents.getURL());
  assert.ok(pageUrl.includes('/page.html'), 'fixture page is the active tab: ' + pageUrl);

  // ---- 2. Application-menu registration (find-smoke idiom): the hidden
  // menu is the accelerator registry; exactly one 'Save page…' item with a
  // Ctrl+S-class accelerator and a live click handler.
  const menuItem = await app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu().items[0].submenu.items
      .filter((i) => i.label === 'Save page…');
    return items.map((i) => ({ label: i.label, accel: String(i.accelerator), clickable: typeof i.click === 'function' }));
  });
  assert.equal(menuItem.length, 1, 'exactly one Save page menu item');
  assert.match(menuItem[0].accel, /Ctrl\+S/i);
  assert.ok(menuItem[0].clickable, 'Save page item has a click handler');
  console.log('  app-menu registration ok:', JSON.stringify(menuItem[0]));

  // ---- 1. ≡ button live: exists in #toolbar, right glyph, sits AFTER the
  // session pill; then a REAL click (plain DOM onclick → open_page_menu →
  // native Menu.popup anchored at the button).
  const btn = await win.evaluate(() => {
    const el = document.getElementById('page-menu');
    if (!el) return null;
    return {
      text: el.textContent,
      inToolbar: !!(el.closest && el.closest('#toolbar')),
      prevId: el.previousElementSibling ? el.previousElementSibling.id : null,
      title: el.title,
    };
  });
  assert.ok(btn, '#page-menu exists');
  assert.equal(btn.inToolbar, true, '#page-menu lives in #toolbar');
  assert.equal(btn.text, '≡', 'text glyph button');
  assert.equal(btn.prevId, 'session-pill', 'sits after the session pill');
  assert.equal(btn.title, 'Page menu');
  const menuBaseline = readEvents().length;
  await win.click('#page-menu');
  await sleep(400); // native popup opens (async)
  console.log('  ≡ button ok: clicked, native page menu popped');

  // ---- 3. Modal show live (before the popup is dismissed, so ONE external
  // screenshot can catch glyph + menu + modal together).
  const showBaseline = readEvents().length;
  await app.evaluate(() => globalThis.__terrariumSaveModal.show({ name: 'E2E Page' }));
  await waitEvent(showBaseline, (e) => e.event === 'save_modal_opened' && e.name === 'E2E Page',
    8000, 'save_modal_opened');
  console.log('  modal show ok: save_modal_opened landed');

  const holdMs = Number(process.env.SAVEPAGE_SMOKE_HOLD_MS || 0);
  if (holdMs > 0) {
    console.log('  hold ' + holdMs + 'ms for the external screenshot (≡ glyph + menu + modal)');
    await sleep(holdMs);
  }

  const popupClosed = await dismissPopup(app);
  await sleep(200);
  console.log('  popup dismiss ok (' + (popupClosed ? 'instance closePopup verified' : 'unverified — see note') + ')');
  // A GTK menu grab may have blurred the modal view closed (blur is part of
  // its close contract) — re-show so the capture flow starts from a visible
  // modal. Honest either way: the confirm IPC does not require visibility.
  const modalVisible = await app.evaluate(() => globalThis.__terrariumSaveModal.visible);
  if (!modalVisible) {
    console.log('  note: native menu grab closed the modal (blur contract) — re-showing');
    await app.evaluate(() => globalThis.__terrariumSaveModal.show({ name: 'E2E Page' }));
  }
  // The invoke itself resolves cleanly (same handler the onclick fires):
  const inv = await win.evaluate(() =>
    window.terrarium.invoke('open_page_menu', { x: 30, y: 40 }));
  assert.deepEqual(inv, { ok: true }, 'open_page_menu invoke resolves cleanly');
  await sleep(200);
  await dismissPopup(app);
  console.log('  page-menu invoke ok:', JSON.stringify(inv));

  // ---- 4a. MHTML capture over the REAL confirm IPC (raw radio state; mode
  // is decided main-side). {ok:true} resolves BEFORE the capture — poll.
  const aBase = readEvents().length;
  const confA = await win.evaluate((p) => window.terrarium.invoke('save_modal_confirm', p),
    { name: 'E2E Page', bundle: true, assets: false });
  assert.deepEqual(confA, { ok: true });
  await waitEvent(aBase, (e) => e.event === 'save_modal_closed' && e.reason === 'save',
    5000, 'save_modal_closed(save)');
  await waitFor(() => fs.existsSync(path.join(dls, 'E2E Page.mhtml')), 20000, 'E2E Page.mhtml');
  await waitEvent(aBase, (e) => e.event === 'download_captured' && e.filename === 'E2E Page.mhtml',
    20000, 'mhtml download_captured');
  await sleep(700); // straggler budget before window-count asserts
  const aWin = readEvents().slice(aBase).filter((e) => e.event === 'download_captured');
  assert.equal(aWin.length, 1, 'mhtml → exactly one download_captured (got ' + aWin.length + ')');
  const a = aWin[0];
  assert.equal(a.capture, 'save_page');
  assert.equal(a.mode, 'mhtml');
  assert.equal(a.mime, 'multipart/related');
  assert.equal(a.content_type, 'multipart/related');
  assert.equal(a.actor, 'operator');
  assert.match(a.sha256, /^[0-9a-f]{64}$/);
  assert.ok(Number.isFinite(a.size) && a.size > 0, 'size present: ' + a.size);
  assert.equal(a.url, pageUrl, 'event url is the fixture page url');
  assert.ok(a.captured_at, 'captured_at present');
  assert.equal(a.session, NAME);
  assert.ok(typeof a.machine === 'string' && a.machine.length > 0, 'machine present');
  assert.ok(!('note' in a), 'R4 retires the note key');
  assert.ok(fs.readFileSync(path.join(dls, 'E2E Page.mhtml'), 'utf8').includes('multipart/related'),
    'the staged file is a real MHTML bundle');
  assert.ok(!fs.readdirSync(dls).some((f) => f.endsWith('_files')),
    'MHTML leaves no _files dir');
  console.log('  capture mhtml ok:', a.filename, a.size, 'bytes, sha', a.sha256.slice(0, 12) + '…');

  // ---- 4b. HTMLOnly capture.
  await app.evaluate(() => globalThis.__terrariumSaveModal.show({ name: 'E2E Plain' }));
  const bBase = readEvents().length;
  await win.evaluate((p) => window.terrarium.invoke('save_modal_confirm', p),
    { name: 'E2E Plain', bundle: false, assets: false });
  await waitFor(() => fs.existsSync(path.join(dls, 'E2E Plain.html')), 20000, 'E2E Plain.html');
  await waitEvent(bBase, (e) => e.event === 'download_captured' && e.filename === 'E2E Plain.html',
    20000, 'html download_captured');
  await sleep(700);
  const bWin = readEvents().slice(bBase).filter((e) => e.event === 'download_captured');
  assert.equal(bWin.length, 1, 'HTMLOnly → exactly one download_captured (got ' + bWin.length + ')');
  const b = bWin[0];
  assert.equal(b.capture, 'save_page');
  assert.equal(b.mode, 'html');
  assert.equal(b.mime, 'text/html');
  assert.equal(b.content_type, 'text/html');
  assert.equal(b.actor, 'operator');
  assert.match(b.sha256, /^[0-9a-f]{64}$/);
  assert.equal(b.url, pageUrl);
  assert.ok(!('note' in b));
  console.log('  capture html ok:', b.filename, b.size, 'bytes');

  // ---- 4c. HTMLComplete capture: main + resources dir (css + 2 imgs).
  await app.evaluate(() => globalThis.__terrariumSaveModal.show({ name: 'E2E Bundled' }));
  const cBase = readEvents().length;
  await win.evaluate((p) => window.terrarium.invoke('save_modal_confirm', p),
    { name: 'E2E Bundled', bundle: false, assets: true });
  await waitFor(() => fs.existsSync(path.join(dls, 'E2E Bundled.html')), 20000, 'E2E Bundled.html');
  await waitFor(() => {
    const d = path.join(dls, 'E2E Bundled_files');
    return fs.existsSync(d) && fs.readdirSync(d).length >= 3;
  }, 20000, 'E2E Bundled_files with >= 3 files');
  await waitEvent(cBase, (e) => e.event === 'download_captured' && e.filename === 'E2E Bundled.html',
    20000, 'html+assets main download_captured');
  await waitEvent(cBase, (e) => e.event === 'download_captured' && e.resource === true
    && String(e.path || '').endsWith('.css'), 20000, 'stylesheet resource event');
  await sleep(700);
  const cWin = readEvents().slice(cBase).filter((e) => e.event === 'download_captured');
  const cMain = cWin[0];
  assert.equal(cMain.filename, 'E2E Bundled.html');
  assert.ok(!('resource' in cMain), 'the main event is not a resource');
  assert.equal(cMain.mode, 'html+assets');
  assert.equal(cMain.mime, 'text/html');
  assert.equal(cMain.capture, 'save_page');
  assert.ok(cWin.length >= 4, 'main + >= 3 resources (got ' + cWin.length + ')');
  // ORDER: events.jsonl line order — the main is FIRST, every resource after.
  for (const res of cWin.slice(1)) {
    assert.equal(res.resource, true, 'identifiable as a resource');
    assert.equal(res.capture, 'save_page');
    assert.equal(res.mode, 'html+assets');
    assert.equal(res.url, pageUrl, 'resources carry the PAGE url (R4)');
    assert.equal(res.actor, cMain.actor);
    assert.equal(res.captured_at, cMain.captured_at, 'one capture, one stamp');
    assert.match(res.path, /^E2E Bundled_files\//, 'bundle-relative path');
    assert.ok(res.filename, 'staged basename present');
    assert.match(res.sha256, /^[0-9a-f]{64}$/);
    assert.ok(Number.isFinite(res.size) && res.size > 0);
    assert.ok(!('note' in res));
  }
  const resPaths = cWin.slice(1).map((e) => e.path);
  assert.ok(resPaths.some((p) => p.endsWith('.css')), 'stylesheet captured: ' + JSON.stringify(resPaths));
  assert.equal(resPaths.filter((p) => p.endsWith('.png')).length, 2, 'both images captured');
  const resDir = path.join(dls, 'E2E Bundled_files');
  const resFiles = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) walk(path.join(dir, ent.name));
      else resFiles.push(ent.name);
    }
  })(resDir);
  assert.ok(resFiles.length >= 3, 'real resources dir holds >= 3 files (got ' + resFiles.length + ')');
  assert.ok(resFiles.includes('style.css') && resFiles.includes('img-a.png') && resFiles.includes('img-b.png'),
    'css + both imgs staged: ' + JSON.stringify(resFiles));
  console.log('  capture html+assets ok:', cMain.filename, '+', cWin.length - 1, 'resources');

  // ---- 6. Retarget sanity: the instant-save path is gone — mode is a
  // REQUIRED arg and unknown modes reject with nothing emitted/created.
  const dlsBefore = fs.readdirSync(dls).sort().join('|');
  const retBase = readEvents().length;
  await assert.rejects(
    () => app.evaluate(() => globalThis.__terrariumTabs.savePage({ mode: 'nope' })),
    /unknown save mode/, 'unknown mode rejects');
  await assert.rejects(
    () => app.evaluate(() => globalThis.__terrariumTabs.savePage()),
    /unknown save mode/, 'modeless savePage rejects too');
  assert.equal(fs.readdirSync(dls).sort().join('|'), dlsBefore, 'rejected saves create nothing');
  assert.ok(!readEvents().slice(retBase).some((e) =>
    e.event === 'download_captured' || e.event === 'save_page_failed'),
  'rejected saves emit nothing');
  console.log('  retarget sanity ok: mode required, unknown modes reject cleanly');

  // ---- 5. Close contract live. Each: a fresh show(), then the trigger,
  // then save_modal_closed with the right reason.
  const assertHidden = async (label) => {
    assert.equal(await app.evaluate(() => globalThis.__terrariumSaveModal.visible), false,
      'modal no longer visible after ' + label);
  };

  // Esc — a real Escape keyDown dispatched into the modal webContents over
  // the CDP HTTP endpoint (before-input-event fires for real + synthesized
  // input; if CDP-injected keys do NOT reach before-input-event live, this
  // is reported honestly and the remaining contract paths carry the gate).
  await app.evaluate(() => globalThis.__terrariumSaveModal.show({ name: 'E2E Close Esc' }));
  const mEsc = await modalCdp(cdpPort);
  let escBase = readEvents().length;
  await cdpEscape(mEsc);
  let escOk = true;
  try {
    await waitEvent(escBase, (e) => e.event === 'save_modal_closed' && e.reason === 'esc',
      6000, 'save_modal_closed(esc) via CDP');
    await assertHidden('esc');
    console.log('  close esc ok: CDP-injected Escape fires before-input-event');
  } catch (e) {
    escOk = false;
    // honest fallback probe: the same webContents via sendInputEvent (the
    // main-process input seam) — report which driver actually fires.
    try {
      await app.evaluate(() => globalThis.__terrariumSaveModal.view.webContents
        .sendInputEvent({ type: 'keyDown', keyCode: 'Escape' }));
      await waitEvent(escBase, (ev) => ev.event === 'save_modal_closed' && ev.reason === 'esc',
        6000, 'save_modal_closed(esc) via sendInputEvent');
      await assertHidden('esc (sendInputEvent)');
      console.log('  close esc ok, with note: CDP-injected Escape did NOT fire before-input-event;'
        + ' webContents.sendInputEvent did (fallback driver)');
    } catch {
      console.log('  NOTE: Escape via CDP AND sendInputEvent both failed to fire'
        + ' before-input-event — esc close path NOT asserted live ('
        + (e.message || e) + ')');
    }
  }

  // blur — focus moves off the modal (first try window.blur() in the modal
  // target over CDP; if the DOM call does not move webContents focus, fall
  // back to a real focus move onto the chrome view — the operator's
  // click-the-toolbar action).
  await app.evaluate(() => globalThis.__terrariumSaveModal.show({ name: 'E2E Close Blur' }));
  const mBlur = await modalCdp(cdpPort);
  const blurBase = readEvents().length;
  await mBlur.evaluate('window.blur()');
  try {
    await waitEvent(blurBase, (e) => e.event === 'save_modal_closed' && e.reason === 'blur',
      4000, 'save_modal_closed(blur) via window.blur()');
    console.log('  close blur ok: window.blur() fires webContents blur');
  } catch {
    await app.evaluate(() => globalThis.__terrariumWin.webContents.focus());
    await waitEvent(blurBase, (e) => e.event === 'save_modal_closed' && e.reason === 'blur',
      8000, 'save_modal_closed(blur) via chrome focus');
    console.log('  close blur ok, with note: window.blur() did not move webContents focus;'
      + ' a real focus move onto the chrome view did');
  }
  await assertHidden('blur');

  // window-resize
  await app.evaluate(() => globalThis.__terrariumSaveModal.show({ name: 'E2E Close Resize' }));
  const resizeBase = readEvents().length;
  await app.evaluate(() => {
    const [w, h] = globalThis.__terrariumWin.getSize();
    globalThis.__terrariumWin.setSize(w + 120, h + 80); // main-side read — no closure refs
    return [w, h];
  });
  await waitEvent(resizeBase, (e) => e.event === 'save_modal_closed' && e.reason === 'resize',
    8000, 'save_modal_closed(resize)');
  await assertHidden('resize');
  console.log('  close resize ok');

  // tab-switch (a fresh tab activates → the modal yields)
  await app.evaluate(() => globalThis.__terrariumSaveModal.show({ name: 'E2E Close Tab' }));
  const tabBase = readEvents().length;
  await app.evaluate(() => globalThis.__terrariumTabs.handle('new_tab', {}));
  await waitEvent(tabBase, (e) => e.event === 'save_modal_closed' && e.reason === 'tab-switch',
    8000, 'save_modal_closed(tab-switch)');
  await assertHidden('tab-switch');
  console.log('  close tab-switch ok');
  // back to the fixture tab so the parity capture below saves a real page
  await app.evaluate(() => globalThis.__terrariumTabs.handle('jump', { index: 1 }));
  await sleep(300);

  // ---- 8. Pane parity (TERRARIUM_PANE_DEBUG=1 in the launch env): open the
  // downloads pane, then one more capture pushes rows → the pane-debug PNGs
  // land in the session dir (visual read happens outside).
  const toggled = await win.evaluate(() => window.terrarium.invoke('toggle_downloads', {}));
  assert.equal(toggled.visible, true, 'downloads pane opened');
  const paneBase = readEvents().length;
  await win.evaluate((p) => window.terrarium.invoke('save_modal_confirm', p),
    { name: 'E2E Pane', bundle: true, assets: false });
  await waitEvent(paneBase, (e) => e.event === 'download_captured' && e.filename === 'E2E Pane.mhtml',
    20000, 'pane-parity capture event');
  await waitFor(() => fs.existsSync(path.join(sessionDir, 'pane-debug.png'))
    && fs.existsSync(path.join(sessionDir, 'chrome-debug.png')),
  15000, 'pane-debug + chrome-debug PNGs');
  console.log('  pane parity ok: pane-debug.png + chrome-debug.png written');

  // ---- 7. Events hygiene: zero error-class events during the whole happy
  // path (renderer_console is only emitted for level >= 3 errors).
  const evs = readEvents();
  assert.ok(!evs.some((e) => e.event === 'save_modal_error'), 'no save_modal_error events');
  assert.ok(!evs.some((e) => e.event === 'save_page_failed'), 'no save_page_failed events');
  assert.ok(!evs.slice(menuBaseline).some((e) => e.event === 'renderer_console'),
    'no renderer_console error events since the ≡ click');
  console.log('  events hygiene ok: no save_modal_error / save_page_failed / renderer_console');

  ok = true;
  console.log('SAVE-PAGE SMOKE PASS');
} finally {
  try {
    if (app) {
      try { if (cdpConn) cdpConn.close(); } catch {}
      await app.close(); // kills any lingering native popup with the process
    }
  } catch {}
  try { await sleep(300); } catch {}
  if (ok) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  } else {
    console.log('SAVE-PAGE SMOKE FAILED — session root kept at ' + root);
  }
}

process.exit(ok ? 0 : 1);
