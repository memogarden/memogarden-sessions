// End-to-end Electron smoke for the tab-strip overflow slice (2026-12-11):
// scrollable strip (plain wheel → horizontal), edge fades, active-tab
// reveal on switch, pin hover-reveal on inactive tabs — plus the
// constant-tab-width slice (2026-12-28): ONE uniform width per strip, pure
// f(tab count, strip width) — hover and custody flips move no geometry —
// and the 500ms post-resize interaction guard that dead-zones tab pointer
// input after an actual width change. Scratch --root only — never touches
// operator sessions.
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-tabstrip-smoke-'));
const NAME = 's-tabstrip-smoke';
const fixtureHtml = path.join(root, 'page.html');
fs.writeFileSync(fixtureHtml, '<!doctype html><html><head><title>Strip</title></head>'
  + '<body><p>overflow fixture</p></body></html>');
const fixtureUrl = 'file://' + fixtureHtml;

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

const stripState = (win) => win.evaluate(() => {
  const el = document.getElementById('tabs');
  return { scrollLeft: el.scrollLeft, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
});
const fadeOn = (win, id) => win.evaluate(
  (i) => document.getElementById(i).classList.contains('on'), id);
const pinDisplay = (win, sel) => win.evaluate((s) => {
  const tab = document.querySelector(s);
  const pin = tab && tab.querySelector('.ctl.use');
  return pin ? getComputedStyle(pin).display : null;
}, sel);
const tabWidth = (win, sel) => win.evaluate((s) => {
  const el = document.querySelector(s);
  return el ? el.getBoundingClientRect().width : null;
}, sel);
// The state push is subscription-only (no replay on subscribe — a Promise
// waiting for the next push would hang when nothing changes). Subscribe
// EARLY and keep the latest snapshot; the create/activate storm below
// pushes constantly.
const tabIds = (win) => win.evaluate(() => {
  const s = window.__smokeState;
  if (!s) return null;
  return s.tabs.map((t) => ({ id: t.id, active: !!t.active }));
});

let app = null;
let ok = false;
try {
  const r = spawnSync(process.execPath, [
    'bin/terrarium.js', 'begin', '--name', NAME, '--no-open', '--root', root,
  ], { cwd: shellDir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);

  app = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', fixtureUrl],
    cwd: shellDir,
  });
  const win = await chromeWindow(app);
  await win.waitForSelector('.tab.active', { timeout: 15000 });
  await win.evaluate(() => {
    window.__smokeState = null;
    window.terrarium.state((s) => { window.__smokeState = s; });
  });

  // Narrow window: few tabs are enough to overflow the strip.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setBounds({ width: 460, height: 600 });
  });
  await app.evaluate(({}, fixtureUrl2) => {
    for (let i = 0; i < 14; i++) globalThis.__terrariumTabs.create(fixtureUrl2);
  }, fixtureUrl);
  await win.waitForFunction(() => document.querySelectorAll('.tab').length >= 15, null,
    { timeout: 15000 });
  await sleep(400); // let renders + geometry settle

  // 1. The strip overflows, and because every create() activated the new
  //    tab, the reveal-on-switch already scrolled to the end: left fade on,
  //    right fade off, no scrollbar eating the 38px strip.
  let st = await stripState(win);
  assert.ok(st.scrollWidth > st.clientWidth, 'strip overflows (' + JSON.stringify(st) + ')');
  assert.ok(st.scrollLeft > 0, 'reveal-on-switch auto-scrolled to the active (last) tab');
  assert.ok(await fadeOn(win, 'fade-l'), 'left fade on while scrolled to the end');
  assert.ok(!(await fadeOn(win, 'fade-r')), 'right fade off at max scroll');
  assert.equal(
    await win.evaluate(() => getComputedStyle(document.getElementById('tabs')).scrollbarWidth),
    'none', 'scrollbar hidden');
  console.log('  overflow + fades ok:', JSON.stringify(st));

  // 2. Back to the start (scroll-event path): left off, right on. Then plain
  //    wheel over the strip scrolls it horizontally, both fades on mid-scroll.
  await win.evaluate(() => { document.getElementById('tabs').scrollLeft = 0; });
  await win.waitForFunction(() => document.getElementById('tabs').scrollLeft === 0, null,
    { timeout: 5000 });
  await sleep(120); // scroll event → fade toggle
  assert.ok(await fadeOn(win, 'fade-r'), 'right fade on at scrollLeft=0');
  assert.ok(!(await fadeOn(win, 'fade-l')), 'left fade off at scrollLeft=0');
  await win.mouse.move(200, 20);
  await win.mouse.wheel(0, 240);
  await win.waitForFunction(() => document.getElementById('tabs').scrollLeft > 0, null,
    { timeout: 5000 });
  assert.ok(await fadeOn(win, 'fade-l'), 'left fade on once scrolled');
  assert.ok(await fadeOn(win, 'fade-r'), 'right fade still on mid-scroll');
  console.log('  wheel scroll ok, scrollLeft =', (await stripState(win)).scrollLeft);

  // 3. Switching to a clipped tab reveals it (minimal nudge): activate tab
  //    #1 (far left, currently scrolled out) and the strip scrolls back.
  const ids = await tabIds(win);
  assert.equal(ids.length >= 15, true, 'state push carries all tabs');
  const first = ids[0], last = ids[ids.length - 1];
  assert.ok(last.active, 'last created tab is active');
  await win.evaluate((id) => window.terrarium.invoke('activate', { id }), first.id);
  await win.waitForFunction(() => {
    const t = document.querySelector('.tab.active');
    const c = document.getElementById('tabs').getBoundingClientRect();
    const r = t.getBoundingClientRect();
    return r.left >= c.left - 1 && r.right <= c.right + 1;
  }, null, { timeout: 5000 });
  st = await stripState(win);
  assert.equal(st.scrollLeft, 0, 'strip nudged back to reveal tab #1');
  console.log('  active-tab reveal ok (scrollLeft back to 0)');

  // 4. Pin (custody use): hidden on inactive tabs, hover-revealed there,
  //    always visible on the active tab — and since the constant-width
  //    slice (2026-12-28) the reveal moves NO geometry: the tab sits at the
  //    uniform 96px floor at this window size and hover changes nothing
  //    (the old hover-grow rule shifted × buttons under a stationary
  //    cursor — that instability is the point of this slice).
  const second = '.tab:nth-child(2)';
  assert.equal(await pinDisplay(win, second), 'none', 'inactive tab hides the pin');
  const restW = await tabWidth(win, second);
  assert.ok(Math.abs(restW - 96) <= 0.5, 'inactive tab at the uniform 96px floor (got ' + restW + ')');
  await win.hover(second);
  assert.equal(await pinDisplay(win, second), 'flex', 'hover reveals the pin');
  const hoveredW = await tabWidth(win, second);
  assert.ok(Math.abs(hoveredW - restW) <= 0.5,
    'hover changes no geometry (got ' + hoveredW + ' vs rest ' + restW + ')');
  await win.mouse.move(230, 300); // off the strip
  assert.equal(await pinDisplay(win, second), 'none', 'pin hides again after unhover');
  assert.ok(await pinDisplay(win, '.tab.active') !== 'none',
    'active tab keeps the pin visible');
  console.log('  pin hover-reveal + constant width ok');

  // 5. Custody flip (use_tab → op-held → release) with the always-visible
  //    negotiation control: this flip used to jump the width 64↔96 (state
  //    min-widths) and steal room from every other tab via flex-shrink —
  //    the reported instability trigger. Width must be IDENTICAL before /
  //    during / after; ⮕ release still never hides.
  const activeId = (await tabIds(win)).find((t) => t.active).id;
  const openW = await tabWidth(win, '.tab.active');
  await win.evaluate((id) => window.terrarium.invoke('use_tab', { id }), activeId);
  await win.waitForSelector('.tab.op-held', { timeout: 5000 });
  const heldW = await tabWidth(win, '.tab.op-held');
  assert.ok(Math.abs(heldW - openW) <= 0.5,
    'hold moves no geometry (got ' + heldW + ' vs open ' + openW + ')');
  const rel = await win.evaluate(() => {
    const b = document.querySelector('.tab.op-held .ctl.release');
    return b ? getComputedStyle(b).display : null;
  });
  assert.ok(rel !== 'none', 'release button never hides');
  await win.evaluate((id) => window.terrarium.invoke('release_tab', { id }), activeId);
  await win.waitForSelector('.tab.op-held', { state: 'hidden', timeout: 5000 });
  const releasedW = await tabWidth(win, '.tab.active');
  assert.ok(Math.abs(releasedW - openW) <= 0.5,
    'release moves no geometry either (got ' + releasedW + ' vs open ' + openW + ')');
  console.log('  custody flip keeps width constant + always-visible release ok');

  // 6. Constant width + post-resize interaction guard (constant-tab-width
  //    slice, 2026-12-28): +1 tab at the 96px floor recomputes W but lands
  //    on the SAME 96 — no guard (a create that moves nothing must not
  //    freeze the strip). Widening the window lifts W off the floor — a
  //    real width change — so the 500ms guard engages: a REAL click on a
  //    non-active tab is dead while it holds, and the same click activates
  //    once it expires.
  await app.evaluate(({}, fixtureUrl2) => {
    globalThis.__terrariumTabs.create(fixtureUrl2);
  }, fixtureUrl);
  await win.waitForFunction(() => document.querySelectorAll('.tab').length >= 16, null,
    { timeout: 15000 });
  await sleep(400); // let renders + geometry settle
  assert.equal(
    await win.evaluate(() => document.getElementById('tabs').classList.contains('resize-guard')),
    false, 'floor-clamped create: W recomputed but unchanged — no guard');
  const floorWidths = await win.evaluate(() =>
    [...document.querySelectorAll('.tab')].map((t) => t.getBoundingClientRect().width));
  assert.equal(floorWidths.length, 16, '16 tabs present');
  for (const w of floorWidths) {
    assert.ok(Math.abs(w - 96) <= 0.5, 'every tab at the uniform floor (got ' + w + ')');
    assert.ok(Math.abs(w - floorWidths[0]) <= 0.5, 'all tabs share ONE width');
  }

  const nonActive = '.tab:nth-child(2)'; // tab #2 — the ACTIVE tab is the 16th (each create() activates)
  // W > 96 with 16 tabs needs clientWidth ≥ 96*16 + 31 = 1567 — 1700 left
  // the strip ONE px short (floor clamped, no guard — found by probe), so
  // go to 1800: viewport ~1761 → W = 108, a real change on a 1920px screen.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setBounds({ width: 1800, height: 600 });
  });
  await sleep(250); // past the 150ms resize debounce → applyTabWidth fired, guard live
  // ONE atomic capture (guard flag + widths + click point): every evaluate
  // roundtrip here burns guard window (500ms from the W change ~150ms after
  // setBounds) — the click must land well inside it.
  const cap = await win.evaluate((sel) => {
    const el = document.getElementById('tabs');
    const r = document.querySelector(sel).getBoundingClientRect();
    return {
      guard: el.classList.contains('resize-guard'),
      widths: [...el.querySelectorAll('.tab')].map((t) => t.getBoundingClientRect().width),
      pt: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) },
    };
  }, nonActive);
  assert.ok(cap.guard, 'a real width change engages the post-resize guard');
  assert.ok(cap.widths[0] > 96.5,
    'width lifted off the floor by the wider window (got ' + cap.widths[0] + ')');
  for (const w of cap.widths) {
    assert.ok(Math.abs(w - cap.widths[0]) <= 0.5, 'uniform width survives the resize');
  }
  const wideW = cap.widths[0];
  // During the guard: a real (trusted-input) click on tab #2 must be dead.
  const beforeClick = await tabIds(win);
  const activeBefore = beforeClick.find((t) => t.active); // the 16th tab — every create() activates
  await win.mouse.click(cap.pt.x, cap.pt.y);
  await sleep(300); // an activation push would have landed by now
  const duringGuard = await tabIds(win);
  assert.ok(duringGuard && !duringGuard[1].active,
    'click during the guard does NOT activate');
  const stillActive = duringGuard.find((t) => t.id === activeBefore.id);
  assert.ok(stillActive && stillActive.active,
    'the active tab keeps focus through the guard');
  // Guard expiry: same click, same coordinates — now it activates.
  await sleep(700); // generously past RESIZE_GUARD_MS = 500
  assert.equal(
    await win.evaluate(() => document.getElementById('tabs').classList.contains('resize-guard')),
    false, 'guard expires after RESIZE_GUARD_MS');
  await win.mouse.click(cap.pt.x, cap.pt.y);
  await win.waitForFunction(() => {
    const s = window.__smokeState;
    return !!(s && s.tabs[1] && s.tabs[1].active);
  }, null, { timeout: 5000 });
  console.log('  constant width + post-resize guard ok (floor 96 → ' + wideW + 'px, click dead→live)');

  ok = true;
} finally {
  try { if (app) await app.close(); } catch {}
  try { await sleep(300); } catch {}
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (ok) console.log('TABSTRIP SMOKE PASS');
process.exit(ok ? 0 : 1);
