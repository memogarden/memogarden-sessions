// End-to-end Electron smoke for the status-bubble slice (2026-12-28):
// Chrome-style link-target preview at the bottom-left of the page area.
//
// 1. REAL pointer hover over a link → the bubble mounts bottom-left showing
//    the RESOLVED absolute target URL (update-target-url — the probed
//    main-process source event).
// 2. Pointer away from any link → the bubble hides (the '' event).
// 3. CLICK THROUGH the shown bubble → the click lands on the page underneath
//    and NAVIGATES (the pinned pass-through invariant, via the relay+mirror
//    — E45 has no per-view ignore-mouse API; see statusbubble.cjs header).
// 4. Tab switch hides the bubble.
//
// Honesty note on the pass-through proof boundary: playwright injects input
// per-target (there is no window-geometry-routed injection in the toolchain;
// OS-level input cannot be synthesized on this Wayland desktop). The click
// is therefore handed to the BUBBLE's webContents — exactly the input the
// window's hit-test would hand it while the bubble is topmost — and the
// assertion is that this click LANDS ON THE PAGE as a real navigation. That
// is the same boundary standard the held-hotkeys smoke used for the shield's
// input handler. Presses additionally require a focused window (probed live:
// hover delivers unfocused, presses do not) — the smoke boot takes focus,
// the same condition every other smoke's click leg relies on.
// Scratch --root only — never touches operator sessions. No keymap pinning
// (this slice ships no hotkeys).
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-statusbubble-smoke-'));
const NAME = 's-statusbubble-smoke';

const fixtureUrl = 'file://' + path.join(shellDir, 'test', 'fixtures', 'status-bubble', 'fixture.html');
const targetUrl = 'file://' + path.join(shellDir, 'test', 'fixtures', 'status-bubble', 'target.html');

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

// Bubble module truth, main-side (the module is the unit of assertion — its
// DOM is secondary; the visible flag + bounds + renderer text are read).
const bubbleState = (app) => app.evaluate(`(() => {
  const b = globalThis.__terrariumStatusBubble;
  if (!b) return { present: false };
  const r = (b.view && b.visible) ? b.view.getBounds() : null;
  return {
    present: true,
    visible: b.visible,
    bounds: r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null,
    url: b._url || null,
  };
})()`);

async function waitForBubble(app, cond, what, ms = 10000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const s = await bubbleState(app);
    if (s.present && cond(s)) return s;
    if (Date.now() > deadline) throw new Error('never: ' + what + ' (saw ' + JSON.stringify(s) + ')');
    await sleep(150);
  }
}

let app = null;
let ok = false;
try {
  // Launch with re-spawn retries (the smoke-corpus spawn-wedge pattern).
  let launched = false;
  for (let attempt = 1; attempt <= 5 && !launched; attempt++) {
    const r = spawnSync(process.execPath, [
      'bin/terrarium.js', 'begin', '--name', NAME, '--no-open', '--root', root,
    ], { cwd: shellDir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const candidate = await _electron.launch({
      args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', fixtureUrl],
      cwd: shellDir,
    });
    const w = await chromeWindow(candidate);
    await w.waitForSelector('.tab.active', { timeout: 20000 });
    // Fixture page must be committed (file:// is fast; poll with headroom).
    let ready = false;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !ready) {
      ready = await candidate.evaluate(`(() => {
        const t = globalThis.__terrariumTabs;
        return !!(t && t.active() && t.active().view.webContents.getURL() === ${JSON.stringify(fixtureUrl)});
      })()`).catch(() => false);
      if (!ready) await sleep(400);
    }
    if (ready) {
      app = candidate;
      launched = true;
      console.log('  launch ok (attempt ' + attempt + ')');
    } else {
      console.log('  attempt ' + attempt + ' wedged pre-commit (env quirk) — re-spawning');
      try { await candidate.close(); } catch {}
    }
  }
  assert.ok(launched, 'fixture session launched within 5 attempts');

  // The page view surfaces as a Playwright Page (CDP target — background-
  // open precedent: input injected here is real trusted input). The BUBBLE
  // view is lazy (created at first show), so its target is resolved after
  // the first hover below.
  let page = null;
  const pDeadline = Date.now() + 15000;
  while (Date.now() < pDeadline && !page) {
    page = app.windows().find((x) => x.url() === fixtureUrl);
    if (!page) await sleep(250);
  }
  assert.ok(page, 'fixture page surfaced as a Playwright Page');

  // ---- 1: REAL hover over the mid-page link → bubble shows bottom-left ----
  await page.hover('#free'); // trusted hover → update-target-url fires
  // width > BUBBLE_MIN floor proves the fit round-trip (renderer measured
  // the text and reported; the init-resend covers the load race)
  const s1 = await waitForBubble(app, (s) => s.visible && !!s.bounds && s.bounds.width > 40, 'bubble visible + fitted after hover');

  let bubblePage = null;
  const bDeadline = Date.now() + 10000;
  while (Date.now() < bDeadline && !bubblePage) {
    bubblePage = app.windows().find((x) => x.url().includes('bubble.html'));
    if (!bubblePage) await sleep(250);
  }
  assert.ok(bubblePage, 'bubble page surfaced as a Playwright Page after mount');
  const bubbleText = () => bubblePage.evaluate(`(() => {
    const el = document.getElementById('url');
    return el ? el.textContent : null;
  })()`);
  assert.equal(s1.url, targetUrl, 'bubble carries the RESOLVED absolute target URL');
  assert.equal(s1.bounds.y + s1.bounds.height, 860, 'flush to the bottom of the 860px window (below the 76px chrome)');
  assert.equal(s1.bounds.x, 0, 'flush left');
  const shownText = await bubbleText();
  assert.equal(shownText, targetUrl, 'the bubble renderer paints the target URL');
  console.log('  hover shows bubble ok:', s1.url, '@', JSON.stringify(s1.bounds));

  // ---- 2: pointer away → bubble hides ----
  await page.mouse.move(1000, 150, { steps: 6 }); // plain text zone, no link
  const s2 = await waitForBubble(app, (s) => !s.visible, 'bubble hidden after pointer-away');
  console.log('  pointer-away hides ok');

  // ---- 3: click THROUGH the shown bubble navigates (pass-through proof) ----
  // Hover the bottom-left link: the bubble mounts ON TOP of the pointer
  // (Chrome parity — the bubble covers links near the bottom-left corner).
  await page.hover('#under');
  const s3 = await waitForBubble(app, (s) => s.visible, 'bubble visible over the under-bubble link');
  assert.equal(s3.url, targetUrl);
  const b = s3.bounds;
  assert.ok(b.y <= 838 && 838 <= b.y + b.height && 80 <= b.width,
    'the bubble rect covers the hovered link point (80, 838): ' + JSON.stringify(b));
  // Hand the click to the BUBBLE's webContents at the pointer's view-local
  // coords — exactly what the window hit-test hands it while the bubble is
  // topmost. The relay must mirror it onto the page; the page must navigate.
  // One retry (presses need the boot focus; the corpus' spawn-retry spirit).
  let navigated = false;
  for (let clickAttempt = 0; clickAttempt < 2 && !navigated; clickAttempt++) {
    if (clickAttempt > 0) {
      console.log('  click leg retry (press delivery needs the boot focus)');
      await page.hover('#under').catch(() => {});
      await sleep(400);
      const still = await bubbleState(app);
      if (!still.visible) {
        await page.hover('#under');
        await waitForBubble(app, (s) => s.visible, 'bubble re-shown for retry');
      }
    }
    const local = { x: 80, y: 838 - b.y }; // view-local pointer coords
    await bubblePage.mouse.click(local.x, local.y);
    const navDeadline = Date.now() + 8000;
    while (Date.now() < navDeadline && !navigated) {
      navigated = await app.evaluate(`(() => {
        const t = globalThis.__terrariumTabs;
        const a = t && t.active();
        return !!(a && a.view.webContents.getURL() === ${JSON.stringify(targetUrl)});
      })()`).catch(() => false);
      if (!navigated) await sleep(200);
    }
  }
  assert.ok(navigated, 'the click THROUGH the shown bubble navigated to ' + targetUrl);
  // The navigation itself clears the bubble (did-start-navigation wiring).
  await waitForBubble(app, (s) => !s.visible, 'bubble cleared by the navigation');
  console.log('  click-through pass-through ok: navigation landed, bubble cleared');

  // ---- 4: tab switch hides the bubble ----
  // Leg 3 navigated the active tab to target.html — bring the fixture back
  // (omnibox seam) before the switch leg.
  await app.evaluate(`(() => { globalThis.__terrariumTabs.navigate(${JSON.stringify(fixtureUrl)}); })()`);
  const backDeadline = Date.now() + 15000;
  for (;;) {
    const back = await app.evaluate(`(() => {
      const t = globalThis.__terrariumTabs;
      const a = t.active();
      return !!(a && a.view.webContents.getURL() === ${JSON.stringify(fixtureUrl)});
    })()`).catch(() => false);
    if (back) break;
    if (Date.now() > backDeadline) throw new Error('fixture never re-committed for the tab-switch leg');
    await sleep(300);
  }
  await sleep(400);
  // Second tab (creation ACTIVATES it), then re-activate the original tab,
  // hover a link (bubble shows), then switch — the bubble must not survive.
  await app.evaluate(`(() => {
    const t = globalThis.__terrariumTabs;
    t.create(${JSON.stringify(fixtureUrl)});
  })()`);
  await sleep(600);
  const ids = await app.evaluate(`(() => {
    const t = globalThis.__terrariumTabs;
    return { activeId: t.activeId, all: t.list().tabs.map((x) => x.id) };
  })()`);
  assert.equal(ids.all.length, 2, 'two tabs now');
  const otherId = ids.all.find((x) => x !== ids.activeId);
  await app.evaluate(`(() => { globalThis.__terrariumTabs.activate(${JSON.stringify(otherId)}); })()`); // back to the hover tab
  await sleep(400);
  await page.hover('#free'); // hover on the active fixture tab → bubble shows
  const s4 = await waitForBubble(app, (s) => s.visible, 'bubble visible before the switch');
  await app.evaluate(`(() => { globalThis.__terrariumTabs.activate(${JSON.stringify(ids.activeId)}); })()`);
  const s4b = await waitForBubble(app, (s) => !s.visible, 'bubble hidden after tab switch');
  console.log('  tab-switch hides ok');

  ok = true;
} finally {
  try { if (app) await app.close(); } catch {}
  try { await sleep(300); } catch {}
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (ok) console.log('STATUS-BUBBLE SMOKE PASS');
process.exit(ok ? 0 : 1);
