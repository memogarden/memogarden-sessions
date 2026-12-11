// End-to-end Electron smoke for the F2 transient download-born tab
// auto-close (ruled 2026-12-11, Chrome parity): a page window.opens an
// attachment URL → the deny-and-tabify path materializes a strip tab →
// its navigation converts to a download (will-download) → the tab
// auto-closes while the capture completes. This smoke is also THE
// DownloadItem-survival proof: the file must land COMPLETE even though
// its webContents was destroyed at the detach point (session-owned
// download manager — expected; close-on-done is the fallback if not).
// Negatives (the guard's exclusion classes): window.open to a NORMAL url
// persists, and a same-tab <a download> keeps its document-bearing tab.
// Scratch --root only — never touches operator sessions.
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-transient-smoke-'));
const NAME = 's-transient-smoke';
const BODY = '%PDF-1.4 transient-smoke-body\n';
const downloadsDir = path.join(root, NAME, 'downloads');
const eventsFile = path.join(root, NAME, 'events.jsonl');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fixture server: /parent (case 1 auto-open + cases 2/3 click targets),
// /dl (attachment), /page (a normal document for the persist negative).
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/parent') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><html><body>
      <h1>parent</h1>
      <button id="open-page" onclick="window.open('/page', '_blank')">open page</button>
      <a id="samedl" download href="/dl?name=same-tab.pdf">same-tab download</a>
      <script>setTimeout(() => window.open('/dl?name=transient-smoke.pdf', '_blank'), 400)</script>
    </body></html>`);
  } else if (u.pathname === '/dl') {
    const name = u.searchParams.get('name') || 'file.pdf';
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="' + name + '"',
    });
    res.end(BODY);
  } else if (u.pathname === '/page') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><body><h1 id="marker">normal page</h1></body></html>');
  } else {
    res.writeHead(404);
    res.end('nope');
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;

async function chromeWindow(electronApp) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const w = electronApp.windows().find((x) => x.url().includes('chrome/index.html'));
    if (w) return w;
    await sleep(250);
  }
  throw new Error('chrome UI window not found');
}

const tabState = (app) => app.evaluate(() => {
  const t = globalThis.__terrariumTabs;
  const arr = [...t.views.values()];
  return Promise.resolve({
    size: arr.length,
    activeId: t.activeId,
    tabs: arr.map((v) => ({ id: v.id, openerId: v.openerId, url: v.view.webContents.getURL() })),
  });
});

const readEvents = () => {
  try {
    return fs.readFileSync(eventsFile, 'utf8').trim().split('\n')
      .filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
};

const clickInParent = (app, sel) => app.evaluate((sel) => {
  const t = globalThis.__terrariumTabs;
  const parent = [...t.views.values()].find((v) => v.openerId == null);
  return parent.view.webContents.executeJavaScript(
    'document.getElementById("' + sel + '").click(); true');
}, sel);

let app = null;
let ok = false;
try {
  // Launch with re-spawn retries: this box has a known ~half-rate spawn
  // wedge on CLI/playwright-launched scratch http sessions (loads stay
  // pre-commit forever with zero sockets — documented env quirk 2026-12-01,
  // "the wedge moved with the spawn, not the commit"). A fresh spawn clears
  // it, so each attempt gets a fresh root + process until the fixture page
  // actually commits.
  const parentUrl = base + '/parent';
  let win = null;
  for (let attempt = 1; attempt <= 3 && !win; attempt++) {
    const r = spawnSync(process.execPath, [
      'bin/terrarium.js', 'begin', '--name', NAME, '--no-open', '--root', root,
    ], { cwd: shellDir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const candidate = await _electron.launch({
      args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', parentUrl],
      cwd: shellDir,
    });
    const w = await chromeWindow(candidate);
    await w.waitForSelector('.tab.active', { timeout: 20000 });
    let committed = false;
    const cDeadline = Date.now() + 20000;
    while (Date.now() < cDeadline && !committed) {
      const s = await tabState(candidate);
      if (s.tabs.some((t) => t.url === parentUrl)) { committed = true; break; }
      await sleep(500);
    }
    if (committed) {
      app = candidate;
      win = w;
      console.log('  launch ok (attempt ' + attempt + ')');
    } else {
      console.log('  attempt ' + attempt + ' wedged pre-commit (env quirk) — re-spawning');
      try { await candidate.close(); } catch {}
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  }
  assert.ok(win, 'fixture session launched + parent committed within 3 attempts');

  // ---- case 1: window.open(attachment) → transient tab auto-closes ----
  // Poll the whole lifecycle: birth → will-download → auto-close → capture.
  // Cheap disk polls (events + file) run fast; the slow app round-trip only
  // runs once the capture is on disk (host-load headroom — electron boots
  // and evaluate calls are slow under load).
  let captured = false;
  let st = null;
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline && !captured) {
    const evs = readEvents();
    const auto = evs.find((e) => e.event === 'download_tab_autoclosed');
    const cap = evs.find((e) => e.event === 'download_captured'
      && e.fields && e.fields.filename === 'transient-smoke.pdf');
    if (auto && cap && fs.existsSync(path.join(downloadsDir, 'transient-smoke.pdf'))) {
      const settleDeadline = Date.now() + 8000;
      while (Date.now() < settleDeadline) {
        st = await tabState(app);
        if (st.size === 1) break;
        await sleep(200);
      }
      captured = st && st.size === 1;
      if (!captured) st = st || await tabState(app);
    } else {
      await sleep(250);
    }
  }
  assert.ok(captured, 'transient tab closed + download captured (state: '
    + JSON.stringify(st) + '; events: ' + JSON.stringify(readEvents().map((e) => e.event)) + '; downloads: '
    + (() => { try { return JSON.stringify(fs.readdirSync(downloadsDir)); } catch (e) { return String(e); } })()
    + '; capFields: ' + JSON.stringify((readEvents().find((e) => e.event === 'download_captured') || {}).fields) + ')');
  const auto = readEvents().find((e) => e.event === 'download_tab_autoclosed');
  const cap = readEvents().find((e) => e.event === 'download_captured'
    && e.fields.filename === 'transient-smoke.pdf');
  assert.equal(cap.fields.tab, auto.fields.tab, 'capture correlates with the auto-closed born tab');
  assert.equal(st.activeId, st.tabs[0].id, 'opener is active again after the transient closes');
  assert.equal(fs.readFileSync(path.join(downloadsDir, 'transient-smoke.pdf'), 'utf8'), BODY,
    'file COMPLETE post-close — the DownloadItem survived its webContents');
  console.log('  case 1 ok: window.open(attachment) → tab auto-closed, capture completed, opener active');

  // Pane visibility surface (UX ruling 2026-12-11: the pane, not an
  // indicator): the fresh capture flashes the toolbar glyph for ~2.5s.
  const win2 = await chromeWindow(app);
  let flashed = false;
  const flashDeadline = Date.now() + 10000;
  while (Date.now() < flashDeadline && !flashed) {
    flashed = await win2.evaluate(
      () => document.getElementById('downloads').classList.contains('has-captured'));
    if (!flashed) await sleep(100);
  }
  assert.ok(flashed, 'downloads glyph flashed has-captured (pane auto-open lane)');
  console.log('  pane ok: download flash visible on the toolbar glyph');

  // ---- case 2 (negative): window.open to a NORMAL url persists ----
  await clickInParent(app, 'open-page');
  let settled = null;
  const p2Deadline = Date.now() + 10000;
  while (Date.now() < p2Deadline) {
    settled = await tabState(app);
    if (settled.size === 2
      && settled.tabs.some((t) => t.openerId != null && t.url.includes('/page'))) break;
    await sleep(150);
  }
  assert.equal(settled.size, 2, 'normal window.open tab persists');
  await sleep(1500); // would have been closed within ms if misrouted into the guard
  assert.equal((await tabState(app)).size, 2, 'normal opener-born tab STAYS after settle');
  console.log('  case 2 ok: window.open(normal page) tab persists');

  // ---- case 3 (negative): same-tab <a download> keeps its tab ----
  const evsBefore = readEvents().filter((e) => e.event === 'download_tab_autoclosed').length;
  await clickInParent(app, 'samedl');
  let same = false;
  const p3Deadline = Date.now() + 10000;
  while (Date.now() < p3Deadline && !same) {
    same = fs.existsSync(path.join(downloadsDir, 'same-tab.pdf'));
    if (!same) await sleep(150);
  }
  assert.ok(same, 'same-tab download captured');
  await sleep(1200);
  const st3 = await tabState(app);
  assert.equal(st3.size, 2, 'document-bearing parent tab persists through its download');
  const evsAfter = readEvents().filter((e) => e.event === 'download_tab_autoclosed').length;
  assert.equal(evsAfter, evsBefore, 'no auto-close for the same-tab download');
  console.log('  case 3 ok: same-tab <a download> captured, tab persists');

  ok = true;
} finally {
  try { if (app) await app.close(); } catch {}
  try { await sleep(300); } catch {}
  try { server.close(); } catch {}
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (ok) console.log('TRANSIENT-DOWNLOADS SMOKE PASS');
process.exit(ok ? 0 : 1);
