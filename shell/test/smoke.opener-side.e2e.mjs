// End-to-end Electron smoke for the OPENER-side window.open facade (issue
// #39): the DBS regression case. A parent page window.opens a relay child
// WITH features (disposition 'new-popup'), polls the RETURNED HANDLE for
// .closed, and reads the auth code the child left in shared-origin
// localStorage — no postMessage, no window.opener use on the child side at
// all (the real login-redirection.html pattern). Before the fix window.open
// returned null and the first poll threw TypeError — the live hang.
// Asserts: the shim returns a REAL object (#open-ret = RETURNED-OBJECT),
// the full store→self-close→closed-poll→read chain lands
// (#result = CODE:TEST-CODE-42), the child self-closed leaving the opener
// active, and (mid-flight, conditional) the openerId wiring.
// The child's whole lifecycle is ~1s (born → store → self-close), so
// polling starts immediately at launch; the verdict + final single-tab
// state are the load-bearing proofs.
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-opener-side-smoke-'));
const NAME = 's-opener-side-smoke';
// Fixtures live in-tree: parent auto-opens child-close-store.html (same
// dir) at 400ms, polls w.closed at 250ms.
const parentUrl = 'file://' + path.join(shellDir, 'test', 'fixtures', 'opener-relay', 'parent-closed-poll.html');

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

let app = null;
let ok = false;
try {
  const r = spawnSync(process.execPath, [
    'bin/terrarium.js', 'begin', '--name', NAME, '--no-open', '--root', root,
  ], { cwd: shellDir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);

  app = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', parentUrl],
    cwd: shellDir,
  });
  const win = await chromeWindow(app);
  await win.waitForSelector('.tab.active', { timeout: 15000 });

  // Tab set + the parent fixture's verdicts (read from the PARENT tab's own
  // webContents — the opener tab, openerId == null; executeJavaScript works
  // regardless of which tab is active).
  const snapshot = () => app.evaluate(() => {
    const t = globalThis.__terrariumTabs;
    const arr = [...t.views.values()];
    const pv = arr.find((v) => v.openerId == null);
    const read = pv
      ? pv.view.webContents.executeJavaScript(
          'JSON.stringify({ ret: (document.getElementById("open-ret") || {}).textContent || "", res: (document.getElementById("result") || {}).textContent || "" })').catch(() => '{}')
      : Promise.resolve('{}');
    return Promise.resolve(read).then((v) => {
      let verdict = {};
      try { verdict = JSON.parse(v); } catch (e) {}
      return {
        size: arr.length,
        activeId: t.activeId,
        tabs: arr.map((x) => ({ id: x.id, openerId: x.openerId })),
        ret: verdict.ret || '',
        res: verdict.res || '',
      };
    });
  });

  // Poll the whole lifecycle: birth (2 tabs, opener wiring) → child
  // store + self-close → facade.closed flip → CODE read.
  let seenTwo = null;
  let st = null;
  let verdict = '';
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    st = await snapshot();
    if (st.size >= 2 && !seenTwo) seenTwo = st;
    if (st.res && st.res.includes('CODE:')) { verdict = st.res; break; }
    await sleep(100);
  }
  assert.equal(st.ret, 'RETURNED-OBJECT',
    'window.open must return the synchronous facade object (got: ' + JSON.stringify(st && st.ret) + ')');
  assert.match(verdict, /CODE:TEST-CODE-42/,
    'closed-poll chain completed (result: ' + JSON.stringify(st && st.res) + ')');
  console.log('  opener-side facade ok:', JSON.stringify({ ret: st.ret, res: verdict }));
  if (seenTwo) {
    const parent = seenTwo.tabs.find((x) => x.openerId == null);
    const child = seenTwo.tabs.find((x) => x.openerId != null);
    assert.ok(parent && child, 'one opener + one opener-born tab');
    assert.equal(child.openerId, parent.id, 'child records its opener');
    console.log('  window.open birth ok:', JSON.stringify(seenTwo.tabs));
  } else {
    console.log('  (child lifecycle completed before a mid-flight snapshot — verdict proves the path)');
  }

  // The child self-closed (window.close() relay) and the opener is what
  // remains, active — the popup lifecycle ended inside the tab registry.
  const cDeadline = Date.now() + 8000;
  while (Date.now() < cDeadline) {
    st = await snapshot();
    if (st.size === 1) break;
    await sleep(120);
  }
  assert.equal(st.size, 1, 'child self-closed (saw ' + st.size + ' tabs)');
  assert.equal(st.tabs[0].openerId, null, 'the survivor is the opener');
  assert.equal(st.activeId, st.tabs[0].id, 'opener is the active tab');
  console.log('  child self-close + opener active ok');

  ok = true;
} finally {
  try { if (app) await app.close(); } catch {}
  try { await sleep(300); } catch {}
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (ok) console.log('OPENER-SIDE SMOKE PASS');
process.exit(ok ? 0 : 1);
