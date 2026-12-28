// End-to-end Electron smoke for the tab-reorder slice (2026-12-28): REAL
// pointer drag in the chrome strip (Playwright mouse down/move/up with
// steps) swaps two tabs with live reorder; a FORCED state push mid-drag does
// not drop the drag (render() re-keys the dragged element by tab id); a
// vertical pointer excursion mid-drag (+30/-20) moves the dragged tab
// vertically by ZERO — horizontal-only followDrag, operator ruling
// 2026-12-29, Chrome parity; no leftover drag transform/class after release;
// a post-drag plain click still activates; moveActive (the move_tab_* RUNNER
// body) moves the active tab and clamps; both menu items exist with the
// right accelerators.
//
// Honesty note (pinned E45 limitation, held-hotkeys/smoke.find precedent):
// synthetic input CANNOT fire menu accelerators, so the physical
// Ctrl+Shift+PageUp/PageDown firing is asserted artifact-level (menu items
// with accelerators + the RUNNER body invoked directly); the physical-key
// confirmation rides the operator lookover, the same gate held-hotkeys
// passed. Menu-accelerator assertions read the EFFECTIVE keymap — the
// move_tab_* actions ship new (no operator rebinding exists), so defaults
// display. Scratch --root only — never touches operator sessions.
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-tabreorder-smoke-'));
const NAME = 's-tabreorder-smoke';

// Three fixture pages with distinct titles — the strip order is asserted by
// title (ids are boot-dependent).
const page = (letter) => '<!doctype html><html><head><title>' + letter + '</title></head>'
  + '<body><p>reorder fixture ' + letter + '</p></body></html>';
for (const L of ['A', 'B', 'C']) {
  fs.writeFileSync(path.join(root, 'page' + L + '.html'), page(L));
}
const urlOf = (L) => 'file://' + path.join(root, 'page' + L + '.html');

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

// The state push is subscription-only (NO replay — tabstrip-smoke gotcha):
// subscribe early and poll the latest snapshot. __smokeState lives in the
// CHROME PAGE's JS world — read it via win.evaluate, never app.evaluate
// (the main process has no `window`; held-hotkeys reads main-side globals
// only through globalThis.__terrarium*).
const stateNow = () => win.evaluate(`(() => {
  const s = window.__smokeState;
  return s ? { tabs: s.tabs.map((t) => ({ id: t.id, title: t.title, active: !!t.active })), activeId: s.activeId } : null;
})()`);
async function waitFor(cond, what, ms = 10000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const s = await stateNow();
    if (s && cond(s)) return s;
    if (Date.now() > deadline) throw new Error('never: ' + what + ' (saw ' + JSON.stringify(s) + ')');
    await sleep(150);
  }
}
const titlesOf = (s) => s.tabs.map((t) => t.title);

// Center of strip slot i (DOM order == state order — render builds from it).
const slotCenter = (win, i) => win.evaluate((idx) => {
  const el = document.querySelectorAll('.tab')[idx];
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
}, i);
const draggingCount = (win) => win.evaluate(
  () => document.querySelectorAll('.tab.dragging').length);
// boundingClientRect().top of the single dragged tab (null if none) — the
// vertical-excursion leg pins this across pointer y-wobbles.
const draggedTop = (win) => win.evaluate(() => {
  const el = document.querySelector('.tab.dragging');
  return el ? el.getBoundingClientRect().top : null;
});

let app = null;
let win = null;
let ok = false;
try {
  // Launch with re-spawn retries (the smoke-corpus spawn-wedge pattern,
  // smoke.transient-downloads.e2e.mjs): each attempt gets a fresh root +
  // process until the fixture pages actually commit.
  let launched = false;
  for (let attempt = 1; attempt <= 5 && !launched; attempt++) {
    const r = spawnSync(process.execPath, [
      'bin/terrarium.js', 'begin', '--name', NAME, '--no-open', '--root', root,
    ], { cwd: shellDir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const candidate = await _electron.launch({
      args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', urlOf('A')],
      cwd: shellDir,
    });
    const w = await chromeWindow(candidate);
    await w.waitForSelector('.tab.active', { timeout: 20000 });
    await w.evaluate(() => {
      window.__smokeState = null;
      window.terrarium.state((s) => { window.__smokeState = s; });
    });
    // Birth the B/C tabs (each create() activates — strip order [A, B, C]).
    // app.evaluate hands the Electron API object as the FIRST fn param —
    // destructure it away or the URL arrives object-wrapped (PW gotcha).
    await candidate.evaluate(({}, uB) => globalThis.__terrariumTabs.create(uB), urlOf('B'));
    await candidate.evaluate(({}, uC) => globalThis.__terrariumTabs.create(uC), urlOf('C'));
    let ready = false;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !ready) {
      const st = await w.evaluate(`(() => {
        const s = window.__smokeState;
        return s ? s.tabs.map((t) => t.title) : null;
      })()`).catch(() => null);
      ready = !!st && st.length >= 3 && st.every((t) => t && t.trim());
      if (!ready) await sleep(400);
    }
    if (ready) {
      app = candidate;
      win = w;
      launched = true;
      console.log('  launch ok (attempt ' + attempt + ')');
    } else {
      console.log('  attempt ' + attempt + ' wedged pre-commit (env quirk) — re-spawning');
      try { await candidate.close(); } catch {}
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
      fs.mkdirSync(root, { recursive: true });
      for (const L of ['A', 'B', 'C']) {
        fs.writeFileSync(path.join(root, 'page' + L + '.html'), page(L));
      }
    }
  }
  assert.ok(launched, 'fixture session launched within 5 attempts');

  const st0 = await waitFor((s) => titlesOf(s).join('|') === 'A|B|C', 'initial strip order A|B|C');
  assert.equal(st0.tabs.filter((t) => t.active).length, 1, 'exactly one active tab');
  console.log('  boot order ok:', titlesOf(st0).join(', '), '(active: ' + st0.tabs.find((t) => t.active).title + ')');

  // ---- 1: REAL pointer drag swaps slots 0 and 1 (A over B) ----
  const r0 = await slotCenter(win, 0);
  const r1 = await slotCenter(win, 1);
  assert.ok(r0 && r1, 'slot rects resolved');
  await win.mouse.move(r0.x, r0.y);
  await win.mouse.down();
  await win.mouse.move(r1.x, r1.y, { steps: 14 });
  await sleep(300); // pushes land + renders settle
  const engaged = await draggingCount(win);
  assert.equal(engaged, 1, 'exactly the dragged tab carries .dragging while held');
  await win.mouse.up();
  await sleep(300);
  const s1 = await waitFor((s) => titlesOf(s).join('|') === 'B|A|C', 'drag 1 swaps A/B');
  assert.equal(s1.tabs.find((t) => t.active).title, 'C', 'the drag never changes the active tab');
  console.log('  real drag swap ok:', titlesOf(s1).join(', '));

  // ---- 2: mid-drag FORCED state push does not drop the drag ----
  // Drag B (slot 0) across A (slot 1) toward C (slot 2); halfway, fire a
  // manual tabs.push() — the same render() rebuild a loading flip or title
  // change would trigger — and prove the drag survives it.
  const rB = await slotCenter(win, 0);
  const rC = await slotCenter(win, 2);
  await win.mouse.move(rB.x, rB.y);
  await win.mouse.down();
  await win.mouse.move(Math.round((rB.x + rC.x) / 2), rB.y, { steps: 12 });
  await sleep(300);
  assert.equal(await draggingCount(win), 1, 'drag 2 engaged');
  const s2a = await waitFor((s) => titlesOf(s).join('|') === 'A|B|C', 'live reorder crossed A');
  console.log('  live reorder mid-drag ok:', titlesOf(s2a).join(', '));
  await app.evaluate(() => globalThis.__terrariumTabs.push()); // FORCED push mid-drag
  await sleep(300);
  assert.equal(await draggingCount(win), 1, 'the forced push did NOT drop the drag');
  console.log('  mid-drag forced push ok: drag still live');
  await win.mouse.move(rC.x, rC.y, { steps: 12 });
  await sleep(300);
  await win.mouse.up();
  await sleep(300);
  const s2b = await waitFor((s) => titlesOf(s).join('|') === 'A|C|B', 'drag 2 lands B right of C');
  console.log('  drag through a forced push ok:', titlesOf(s2b).join(', '));

  // ---- 3: vertical pointer excursion mid-drag moves the tab vertically by
  // ZERO (horizontal-only followDrag — operator ruling 2026-12-29, Chrome
  // parity) ----
  // State in: A|C|B (B last). Drag B (slot 2) left over C (slot 1) — the
  // horizontal target dictates the order (A|B|C). Then wobble the pointer
  // VERTICALLY (+30 then -20, x untouched) and pin the dragged tab's
  // rect.top across the excursion; drop lands and persists.
  const rB2 = await slotCenter(win, 2);
  const rC2 = await slotCenter(win, 1);
  assert.ok(rB2 && rC2, 'excursion slot rects resolved');
  await win.mouse.move(rB2.x, rB2.y);
  await win.mouse.down();
  await win.mouse.move(rC2.x, rB2.y, { steps: 12 }); // pure horizontal approach
  await sleep(300);
  assert.equal(await draggingCount(win), 1, 'excursion drag engaged');
  const s3a = await waitFor((s) => titlesOf(s).join('|') === 'A|B|C',
    'live reorder crossed C — order follows the horizontal target');
  console.log('  excursion horizontal approach ok:', titlesOf(s3a).join(', '));
  const topBase = await draggedTop(win);
  assert.ok(topBase !== null, 'dragged element found for the rect.top baseline');
  await win.mouse.move(rC2.x, rB2.y + 30); // vertical excursion DOWN (+30, x unchanged)
  await sleep(200);
  const topDown = await draggedTop(win);
  await win.mouse.move(rC2.x, rB2.y + 10); // vertical excursion UP (-20 → net +10, x unchanged)
  await sleep(200);
  const topUp = await draggedTop(win);
  assert.equal(topDown, topBase,
    'rect.top unchanged after the +30px vertical excursion (' + topBase + ' → ' + topDown + ')');
  assert.equal(topUp, topBase,
    'rect.top unchanged after the -20px vertical excursion (' + topBase + ' → ' + topUp + ')');
  const s3b = await waitFor((s) => titlesOf(s).join('|') === 'A|B|C',
    'order STILL follows the horizontal target through the excursions');
  assert.equal(s3b.tabs.find((t) => t.active).title, 'C', 'the excursion never changes the active tab');
  console.log('  vertical excursion ok: rect.top pinned at ' + topBase + ', order', titlesOf(s3b).join(', '));
  await win.mouse.up();
  await sleep(300);
  const s3c = await waitFor((s) => titlesOf(s).join('|') === 'A|B|C',
    'excursion drop completes and persists');
  const residue3 = await win.evaluate(() => [...document.querySelectorAll('.tab')]
    .map((el) => ({ cls: el.className, tf: el.style.transform }))
    .filter((x) => x.cls.includes('dragging') || (x.tf && x.tf !== '')));
  assert.deepEqual(residue3, [], 'excursion drop leaves no .dragging class or inline transform: ' + JSON.stringify(residue3));
  console.log('  excursion drop ok:', titlesOf(s3c).join(', '), '— no drag residue');

  // ---- 4: no leftover drag state; a plain click still activates ----
  const leftovers = await win.evaluate(() => [...document.querySelectorAll('.tab')]
    .map((el) => ({ cls: el.className, tf: el.style.transform }))
    .filter((x) => x.cls.includes('dragging') || (x.tf && x.tf !== '')));
  assert.deepEqual(leftovers, [], 'no leftover .dragging class or inline transform: ' + JSON.stringify(leftovers));
  const sA = await waitFor((s) => titlesOf(s).indexOf('A') === 0, 'A at slot 0 for the click leg');
  const aId = sA.tabs.find((t) => t.title === 'A').id;
  const rA = await slotCenter(win, 0);
  await win.mouse.click(rA.x, rA.y);
  const s3 = await waitFor((s) => s.activeId === aId, 'post-drag plain click activates A');
  console.log('  post-drag plain click ok: A active, no drag residue');

  // ---- 5: moveActive — the move_tab_* RUNNER body — moves the active tab and clamps ----
  const runner = await app.evaluate(`(() => {
    const t = globalThis.__terrariumTabs;
    const ids = t.list().tabs.map((x) => x.id);
    const lastId = ids[ids.length - 1];
    t.activate(lastId);
    const moved = t.moveActive(-1);
    const order = t.list().tabs.map((x) => x.id);
    const activeId = t.activeId;
    t.activate(ids[0]);
    const clamp = t.moveActive(-1);
    return { moved, lastId, order, activeId, clamp };
  })()`);
  assert.ok(runner.moved, 'moveActive moved the active (last) tab left');
  assert.equal(runner.activeId, runner.lastId, 'the runner never changes the active id');
  assert.equal(runner.order[runner.order.length - 2], runner.lastId, 'the moved tab sits one slot left of the end');
  assert.equal(runner.clamp, false, 'moveActive(-1) on the first tab clamps to a no-op');
  console.log('  moveActive runner ok:', JSON.stringify(runner.order), 'active', runner.activeId, 'clamp', runner.clamp);

  // ---- 6: menu artifact — both items exist with the right accelerators ----
  // (synthetic input cannot FIRE menu accelerators — E45 limitation; the
  // physical Ctrl+Shift+PgUp/PgDn confirmation rides the operator lookover)
  const menu = await app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu().items[0].submenu.items
      .filter((i) => ['Move tab left', 'Move tab right'].includes(i.label));
    return items.map((i) => ({ label: i.label, accel: String(i.accelerator), clickable: typeof i.click === 'function' }));
  });
  const left = menu.find((i) => i.label === 'Move tab left');
  const right = menu.find((i) => i.label === 'Move tab right');
  assert.ok(left && /Ctrl\+Shift\+(PageUp|PgUp)/i.test(left.accel) && left.clickable,
    'Move tab left accelerator live: ' + JSON.stringify(menu));
  assert.ok(right && /Ctrl\+Shift\+(PageDown|PgDn)/i.test(right.accel) && right.clickable,
    'Move tab right accelerator live: ' + JSON.stringify(menu));
  console.log('  menu artifact ok:', JSON.stringify(menu));

  ok = true;
} finally {
  try { if (app) await app.close(); } catch {}
  try { await sleep(300); } catch {}
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (ok) console.log('TAB-REORDER SMOKE PASS');
process.exit(ok ? 0 : 1);
