// End-to-end Electron smoke for the opener facade (issue #33): a page
// window.opens a relay child whose HEAD-INLINE script (parse time — the
// strict timing case, mirroring real bank relay pages) does the full
// Chrome handback: opener.postMessage(payload, '*') → opener.focus() →
// window.close(). Asserts the opener tab RECEIVES the payload with the
// child's origin (synthetic MessageEvent delivery — native postMessage
// from an injected script would stamp the opener's own origin), the
// child's self-close removes its tab, and the opener ends up the active
// tab — the flow that was dead before the fix.
// The child's whole lifecycle is ~1s (born → relay → self-close), so
// polling starts immediately at launch and the mid-flight openerId wiring
// assertion is conditional on catching it alive; the verdict + final
// single-tab state are the load-bearing proofs.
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-opener-smoke-'));
const NAME = 's-opener-smoke';
// Fixtures live in-tree: parent auto-opens child.html (same dir) at 400ms.
const parentUrl = 'file://' + path.join(shellDir, 'test', 'fixtures', 'opener-relay', 'parent.html');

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

  // Tab set + the parent fixture's #result verdict (read from the parent's
  // own webContents — the ACTIVE tab is the child during the flow).
  const snapshot = () => app.evaluate(() => {
    const t = globalThis.__terrariumTabs;
    const arr = [...t.views.values()];
    const pv = arr.find((v) => v.openerId == null);
    const read = pv
      ? pv.view.webContents.executeJavaScript(
          'document.getElementById("result") ? document.getElementById("result").textContent : ""').catch(() => '')
      : Promise.resolve('');
    return Promise.resolve(read).then((verdict) => ({
      size: arr.length,
      activeId: t.activeId,
      tabs: arr.map((v) => ({ id: v.id, openerId: v.openerId })),
      verdict,
    }));
  });

  // Poll the whole lifecycle: birth (2 tabs, opener wiring) → relay (GOT)
  // → self-close (back to 1 tab).
  let seenTwo = null;
  let verdict = '';
  let st = null;
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    st = await snapshot();
    if (st.size >= 2 && !seenTwo) seenTwo = st;
    if (st.verdict && st.verdict.includes('GOT:')) { verdict = st.verdict; break; }
    await sleep(100);
  }
  assert.match(verdict, /GOT:\{"code":"TESTCODE-123"\}/,
    'payload relayed into the opener (verdict: ' + JSON.stringify(st && st.verdict) + ')');
  assert.match(verdict, /origin=file:\/\//,
    'event.origin is the child origin, not the opener (verdict: ' + JSON.stringify(verdict) + ')');
  console.log('  opener.postMessage relay ok:', verdict);
  if (seenTwo) {
    const parent = seenTwo.tabs.find((x) => x.openerId == null);
    const child = seenTwo.tabs.find((x) => x.openerId != null);
    assert.ok(parent && child, 'one opener + one opener-born tab');
    assert.equal(child.openerId, parent.id, 'child records its opener');
    console.log('  window.open birth ok:', JSON.stringify(seenTwo.tabs));
  } else {
    console.log('  (child lifecycle completed before a mid-flight snapshot — verdict proves the path)');
  }

  // The child self-closed (script-opened window.close() parity) and the
  // opener is what remains, active — the "switches back" behavior.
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

if (ok) console.log('OPENER SMOKE PASS');
process.exit(ok ? 0 : 1);
