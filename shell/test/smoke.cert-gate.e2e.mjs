// End-to-end Electron smoke for the cert-gate slice (cert gate + auth pane):
// self-signed HTTPS fixture → blank-fail → cert gate overlay → Proceed via
// the REAL chrome seam (the save_modal_confirm seam) → marker renders →
// dismiss/no-grant leg → the full router-shaped flow (self-signed cert AND
// a Basic challenge): cert gate → Proceed → auth pane → Sign in → marker →
// wrong creds → re-challenge → Cancel → load never completes. Scratch --root
// only — never touches operator sessions.
//
// Driving notes (house-verified idioms, see smoke.save-page.e2e.mjs header):
// - The gate and the auth pane are WebContentsViews, NOT BrowserWindows —
//   playwright can't see them; their state goes through the main-process
//   test hooks globalThis.__terrariumCertGate / __terrariumAuthPane, and
//   their BUTTONS are driven through the real seam the preloads use
//   (window.terrarium.invoke('cert_gate_proceed'/'auth_pane_signin', …) on
//   the chrome page — the exact invoke certgate-preload.cjs /
//   authpane-preload.cjs send).
// - Navigation is driven per-leg (tabs.handle('navigate')), the URL INLINED
//   into the expression (JSON) rather than passed as an evaluate arg — the
//   arg form mis-serialized live ("[object Object]" arrived main-side).
// - Everything async is POLLED (events.jsonl + tab text), never assumed.
//
// LIVE FINDING baked into the legs (2026-12-28): once a Proceed's
// callback(true) lands, Chromium caches the cert exception SESSION-WIDE
// (profile network context) — a fresh tab to the same host then loads
// WITHOUT re-failing. So the no-grant/dismiss leg runs on a DIFFERENT
// loopback host (127.0.0.2), and leg 1 pins the session-wide behavior
// explicitly. Each server gets its own loopback IP so one leg's override
// can never silence another leg's cert failure.
import { _electron } from 'playwright';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');

const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-certgate-smoke-'));
const NAME = 's-certgate-smoke';
const sessionDir = path.join(root, NAME);

// Fixture certs: committed self-signed pair (CN=localhost, no SAN — the
// honest router-shaped case: untrusted authority).
const certDir = path.join(shellDir, 'test', 'fixtures', 'cert-gate');
const tls = { cert: fs.readFileSync(path.join(certDir, 'cert.pem')), key: fs.readFileSync(path.join(certDir, 'key.pem')) };
const MARKER1 = 'CERT-GATE SMOKE MARKER OK';
const MARKER2 = 'AUTH SMOKE MARKER OK';
const MARKER3 = 'NEVER RENDER WRONG-CREDS PAGE';

// Four TLS endpoints sharing the self-signed pair, one loopback IP each:
// plain marker (proceed leg) / plain marker (dismiss leg) / Basic realm
// "Fixture" (admin:fixturepass → marker) / Basic realm "Fixture-Wrong"
// (same good creds — leg 4 signs in with WRONG ones on purpose).
// /favicon.ico is served unauthenticated on the auth endpoints: a favicon
// challenge would re-trigger login AFTER signin (favicon fetch follows the
// page commit) and re-show the pane for the wrong request — fixture noise,
// not behavior.
const GOOD = 'Basic ' + Buffer.from('admin:fixturepass').toString('base64');
function markerPage(marker) {
  return '<!doctype html><html><head><meta charset="utf-8"><title>certgate fixture</title></head>'
    + '<body><h1>' + marker + '</h1></body></html>';
}
function basicHandler(realm, marker) {
  return (req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(200, { 'content-type': 'image/x-icon' });
      res.end('');
      return;
    }
    if (req.headers.authorization === GOOD) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(markerPage(marker));
    } else {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="' + realm + '"' });
      res.end('auth required');
    }
  };
}
function listen(ip, handler) {
  return new Promise((resolve, reject) => {
    const srv = https.createServer(tls, handler);
    srv.on('error', reject);
    srv.listen(0, ip, () => resolve({ srv, port: srv.address().port }));
  });
}
const plain = await listen('127.0.0.1', (req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(markerPage(MARKER1));
});
const dismiss = await listen('127.0.0.2', (req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(markerPage(MARKER1)); // would only render if a grant leaked — it must not
});
const authOk = await listen('127.0.0.3', basicHandler('Fixture', MARKER2));
const authNo = await listen('127.0.0.4', basicHandler('Fixture-Wrong', MARKER3));
const URL1 = 'https://127.0.0.1:' + plain.port + '/';
const URL4 = 'https://127.0.0.2:' + dismiss.port + '/';
const URL2 = 'https://127.0.0.3:' + authOk.port + '/';
const URL3 = 'https://127.0.0.4:' + authNo.port + '/';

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

async function waitEvent(since, pred, ms = 20000, desc = 'event') {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const found = readEvents().slice(since).find(pred);
    if (found) return found;
    await sleep(150);
  }
  throw new Error('never saw ' + desc + ' after baseline ' + since);
}

async function waitFor(fn, ms = 20000, desc = 'condition') {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(150);
  }
  throw new Error('timeout waiting for ' + desc + (last ? ' (last: ' + String(last.message || last) + ')' : ''));
}

const GATEABLE = [-200, -201, -202, -203, -206, -207, -210, -211, -212];
async function tabText(app) {
  return app.evaluate(() => globalThis.__terrariumTabs.active().view.webContents
    .executeJavaScript('document.body ? document.body.innerText : ""'));
}
// The URL is INLINED into the expression (JSON) — see the header note.
const navigate = (app, url) => app.evaluate(
  `(globalThis.__terrariumTabs.handle('navigate', { input: ${JSON.stringify(String(url))} }), true)`);

let app = null;
let ok = false;
try {
  const r = spawnSync(process.execPath, [
    'bin/terrarium.js', 'begin', '--name', NAME, '--no-open', '--root', root,
  ], { cwd: shellDir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);

  app = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root],
    cwd: shellDir,
  });
  const win = await chromeWindow(app);
  await win.waitForSelector('.tab.active', { timeout: 15000 });
  await sleep(600); // boot settle
  const certGateVisible = () => app.evaluate(() => globalThis.__terrariumCertGate.visible);

  // ---- Leg 1: self-signed fail → gate → Proceed (REAL seam) → marker.
  const base1 = readEvents().length;
  await navigate(app, URL1);
  const failed = await waitEvent(base1, (e) => e.event === 'load_failed'
    && e.url === URL1 && GATEABLE.includes(e.error_code), 20000, 'load_failed (gateable cert code)');
  console.log('  load_failed ok:', failed.error_code, failed.error);
  const shown1 = await waitEvent(base1, (e) => e.event === 'cert_gate_shown' && e.url === URL1,
    8000, 'cert_gate_shown');
  assert.equal(shown1.subject, 'localhost', 'cert subject from the certificate-error stash');
  assert.equal(shown1.issuer, 'localhost');
  assert.equal(await certGateVisible(), true, 'gate overlay visible');
  console.log('  cert_gate_shown ok: subject=' + shown1.subject + ' issuer=' + shown1.issuer);

  const proceedBase = readEvents().length;
  const inv = await win.evaluate(() => window.terrarium.invoke('cert_gate_proceed', {}));
  assert.deepEqual(inv, { ok: true }, 'cert_gate_proceed invoke resolves (save_modal_confirm seam)');
  await waitEvent(proceedBase, (e) => e.event === 'cert_gate_decided'
    && e.action === 'proceed' && e.url === URL1, 8000, 'cert_gate_decided proceed');
  assert.equal(await certGateVisible(), false, 'gate closed after Proceed');
  await waitFor(async () => (await tabText(app)).includes(MARKER1), 20000, 'marker1 rendered after Proceed');
  console.log('  proceed ok: marker rendered —', JSON.stringify(await tabText(app)).slice(0, 60));

  // Grant covers a same-tab retry (wcId + host:port scoped): no new gate.
  const retryBase = readEvents().length;
  await navigate(app, URL1);
  await waitFor(async () => (await tabText(app)).includes(MARKER1), 20000, 'retry renders (grant honored)');
  await sleep(1200); // straggler budget: a gate re-show here would be a BUG
  assert.ok(!readEvents().slice(retryBase).some((e) => e.event === 'cert_gate_shown'),
    'same-tab retry after Proceed must NOT re-gate');
  console.log('  grant retry ok: no re-gate on the same tab');

  // LIVE FINDING pinned: Chromium applies the exception SESSION-WIDE — a
  // fresh tab (fresh webContents) to the same host loads without a gate.
  const freshBase = readEvents().length;
  await app.evaluate(`(globalThis.__terrariumTabs.handle('new_tab', {}), true)`);
  await navigate(app, URL1);
  await waitFor(async () => (await tabText(app)).includes(MARKER1), 20000,
    'fresh tab renders (Chromium session-wide cert exception)');
  await sleep(1000);
  const freshWin = readEvents().slice(freshBase);
  assert.ok(!freshWin.some((e) => e.event === 'cert_gate_shown' || e.event === 'load_failed'),
    'fresh tab to the proceeded host must not re-fail (session-wide override)');
  console.log('  session-wide override ok: fresh tab loaded without a gate');
  await app.evaluate(`(globalThis.__terrariumTabs.handle('close_tab', { id: globalThis.__terrariumTabs.activeId }), true)`);
  await sleep(400);

  // ---- Leg 2 (dismiss leg, FRESH HOST): dismiss grants NOTHING — the same
  // tab re-navigating re-fails into the gate. (Same-host fresh-tab re-gate
  // is untestable — Chromium's session-wide exception, pinned above.)
  const base3 = readEvents().length;
  await navigate(app, URL4); // active tab is tab 1 (the leg-1 marker tab)
  await waitEvent(base3, (e) => e.event === 'cert_gate_shown' && e.url === URL4,
    20000, 'cert_gate_shown on the dismiss host');
  const disBase = readEvents().length;
  const dis = await win.evaluate(() => window.terrarium.invoke('cert_gate_dismiss', {}));
  assert.deepEqual(dis, { ok: true });
  await waitEvent(disBase, (e) => e.event === 'cert_gate_decided' && e.action === 'dismiss',
    8000, 'cert_gate_decided dismiss');
  assert.equal(await certGateVisible(), false);
  const reBase = readEvents().length;
  await navigate(app, URL4);
  await waitEvent(reBase, (e) => e.event === 'cert_gate_shown' && e.url === URL4,
    20000, 'cert_gate_shown again after dismiss (no grant was made)');
  await win.evaluate(() => window.terrarium.invoke('cert_gate_dismiss', {})); // cleanup for leg 3
  await sleep(300);
  console.log('  dismiss ok: no grant — re-navigate re-gated');

  // ---- Leg 3: the router shape — self-signed cert AND a Basic challenge.
  // Navigate → gate → Proceed → 401 Basic → auth pane → Sign in → marker.
  const base4 = readEvents().length;
  await navigate(app, URL2);
  await waitEvent(base4, (e) => e.event === 'cert_gate_shown' && e.url === URL2,
    20000, 'cert_gate_shown for the auth fixture');
  await win.evaluate(() => window.terrarium.invoke('cert_gate_proceed', {}));
  const shown2 = await waitEvent(base4, (e) => e.event === 'auth_prompt_shown',
    20000, 'auth_prompt_shown (Basic challenge after cert Proceed)');
  assert.equal(shown2.host, '127.0.0.3');
  assert.equal(shown2.port, authOk.port);
  assert.equal(shown2.realm, 'Fixture');
  assert.equal(shown2.scheme, 'basic');
  assert.ok(!('username' in shown2) && !('password' in shown2), 'no credentials in the shown event');
  console.log('  auth_prompt_shown ok: realm=Fixture scheme=basic (pane over the active tab)');
  const signinBase = readEvents().length;
  const sin = await win.evaluate((c) => window.terrarium.invoke('auth_pane_signin', c),
    { username: 'admin', password: 'fixturepass' });
  assert.deepEqual(sin, { ok: true }, 'auth_pane_signin invoke resolves');
  await waitEvent(signinBase, (e) => e.event === 'auth_prompt_decided'
    && e.action === 'signin' && e.host === '127.0.0.3', 8000, 'auth_prompt_decided signin');
  await waitFor(async () => (await tabText(app)).includes(MARKER2), 20000, 'marker2 rendered after Sign in');
  console.log('  signin ok: Basic challenge answered — marker rendered');

  // ---- Leg 4: wrong creds → re-challenge (pane re-shows, last-wins) →
  // Cancel → decided cancel, the load never completes.
  const base5 = readEvents().length;
  await navigate(app, URL3);
  await waitEvent(base5, (e) => e.event === 'cert_gate_shown' && e.url === URL3,
    20000, 'cert_gate_shown for the wrong-creds fixture');
  await win.evaluate(() => window.terrarium.invoke('cert_gate_proceed', {}));
  await waitEvent(base5, (e) => e.event === 'auth_prompt_shown' && e.realm === 'Fixture-Wrong',
    20000, 'auth_prompt_shown (Fixture-Wrong)');
  const wrongBase = readEvents().length;
  await win.evaluate((c) => window.terrarium.invoke('auth_pane_signin', c),
    { username: 'admin', password: 'WRONG' });
  await waitEvent(wrongBase, (e) => e.event === 'auth_prompt_shown' && e.realm === 'Fixture-Wrong',
    20000, 'auth_prompt_shown AGAIN (failed auth re-challenges — Firefox parity)');
  assert.equal(await app.evaluate(() => globalThis.__terrariumAuthPane.visible), true,
    'pane re-shown after the re-challenge');
  console.log('  re-challenge ok: pane re-showed after wrong creds');
  const cancelBase = readEvents().length;
  const can = await win.evaluate(() => window.terrarium.invoke('auth_pane_cancel', {}));
  assert.deepEqual(can, { ok: true });
  await waitEvent(cancelBase, (e) => e.event === 'auth_prompt_decided' && e.action === 'cancel',
    8000, 'auth_prompt_decided cancel');
  assert.equal(await app.evaluate(() => globalThis.__terrariumAuthPane.visible), false);
  await sleep(2500); // a committed wrong-creds page would need to land in this window
  const text = await tabText(app);
  assert.ok(!text.includes(MARKER3), 'cancelled auth must not complete the load');
  // LIVE NOTE: the cancel hands the auth error back to the page, so Chromium
  // COMMITS a net-error page for the attempted URL (a visit fact fires; the
  // omnibox shows the URL) — that is the router's blank-white symptom, and
  // "the load never completed" is pinned honestly by marker-absence: no
  // fixture content ever renders.
  console.log('  cancel ok: load never completed — no marker content');

  // ---- Events hygiene: the panes never errored, no renderer console noise.
  const evs = readEvents();
  assert.ok(!evs.some((e) => e.event === 'cert_gate_error'), 'no cert_gate_error');
  assert.ok(!evs.some((e) => e.event === 'auth_pane_error'), 'no auth_pane_error');
  assert.ok(!evs.some((e) => e.event === 'renderer_console'), 'no renderer_console error events');
  const decideds = evs.filter((e) => e.event === 'cert_gate_decided' || e.event === 'auth_prompt_decided');
  assert.ok(decideds.length >= 5, 'decisions all on the log stream: ' + decideds.length);
  console.log('  events hygiene ok: no pane errors; decisions:',
    decideds.map((e) => (e.action || '?')).join(','));

  ok = true;
  console.log('CERT-GATE SMOKE PASS');
} finally {
  try {
    if (app) await app.close();
  } catch {}
  try { await sleep(300); } catch {}
  if (ok) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  } else {
    console.log('CERT-GATE SMOKE FAILED — session root kept at ' + root);
  }
}

process.exit(ok ? 0 : 1);
