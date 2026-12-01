// Extension-hosting smoke (§12 bump gate ⑤, M8 slice) via playwright's
// Electron driver. Boots the shell with the visit-marker fixture extension
// and asserts FUNCTIONALLY (HANDOVER: CDP SW listings are a timing-
// sensitive blindspot — assert behavior, not targets):
//   1. the extension registered (Extensions.loaded + extension_loaded event)
//   2. its MV3 service worker is RUNNING (session.serviceWorkers
//      .getAllRunning() has a chrome-extension:// scope) — the exact stage
//      where 1Password died pre-shim (SW registration crash)
//   3. the content script injected into a live http page (DOM marker)
//   4. the visit fact for that page still drains (extension presence does
//      not disturb the trajectory stream)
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-ext-smoke-'));
const NAME = 'extsmoke';

function events(name) {
  try {
    return fs.readFileSync(path.join(root, name, 'events.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Content scripts need a real origin — file:// injection is Chrome-blocked
// by default and the shell's partition webContents load http fine (the
// direct-spawn quirk only hits the DEFAULT session).
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><html><head><title>ext smoke page</title></head><body><h1 id="h">ext-smoke</h1></body></html>');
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

  // -- 1. registered (defensive read: the retry loop must survive the
  //       boot window, not die on its own first probe)
  let exts = [];
  for (let i = 0; i < 40 && !exts.length; i++) {
    exts = await app.evaluate(() =>
      (globalThis.__terrariumExtensions && globalThis.__terrariumExtensions.loaded) || []);
    if (!exts.length) await sleep(250);
  }
  const fm = exts.find((x) => x.name === 'visit-marker');
  assert.ok(fm, 'fixture extension loaded: ' + JSON.stringify(exts));
  console.log('  registered ok:', fm.name, fm.version, fm.id);

  // -- 2. MV3 service worker RUNNING (registration-completed is not enough;
  //       getAllRunning shows the worker alive in a renderer)
  let swScope = null;
  for (let i = 0; i < 60 && !swScope; i++) {
    const scopes = await app.evaluate(({ session }) => {
      try {
        return Object.values(session.fromPartition('persist:main').serviceWorkers.getAllRunning())
          .map((info) => info.scope)
          .filter((s) => s && s.startsWith('chrome-extension://'));
      } catch { return []; }
    });
    if (scopes.length) swScope = scopes[0];
    else await sleep(250);
  }
  assert.ok(swScope, 'MV3 service worker is RUNNING (chrome-extension:// scope)');
  console.log('  service worker ok:', swScope);

  // -- 3. content script injected (DOM marker on the live http page)
  let marker = null;
  for (let i = 0; i < 40 && !marker; i++) {
    marker = await app.evaluate(() => {
      const tabs = globalThis.__terrariumTabs;
      if (!tabs || !tabs.active()) return null;
      return tabs.active().view.webContents
        .executeJavaScript('document.documentElement.getAttribute("data-terrarium-ext") || null')
        .catch(() => null);
    });
    if (!marker) await sleep(250);
  }
  assert.ok(marker, 'content script injected its DOM marker (got ' + marker + ')');
  console.log('  content script ok: marker', marker);

  // -- 4. trajectory undisturbed: the visit fact drains for the same page
  await sleep(4200); // settle window + title budget
  const visit = events(NAME).find((e) => e.event === 'page_visited');
  assert.ok(visit, 'page_visited emitted');
  assert.match(visit.url, /^http:\/\/127\.0\.0\.1:\d+\/$/, 'visit fact for the http page');
  assert.ok(events(NAME).some((e) => e.event === 'extension_loaded'), 'extension_loaded event emitted');
  console.log('  visit ok:', visit.url, '(actor ' + visit.actor + ')');

  await app.close();
  app = null;
  ok = true;
  console.log('EXT SMOKE PASS');
} finally {
  if (!ok) {
    console.log('EXT SMOKE FAILED — session root kept at ' + root);
    try { if (app) await app.close(); } catch {}
  } else {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  server.close();
}
