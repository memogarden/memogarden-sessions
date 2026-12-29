// End-to-end Electron smoke for the held-tab hotkey gate (held-hotkeys
// slice): while the ACTIVE tab is agent-held, hotkeys that mutate/interfere
// with the held tab are blocked (chip shown), read-only/session-scoped
// hotkeys are dispatched, and the operator omnibox path is gated the same
// way. Scratch --root only — never touches operator sessions.
//
// What each assertion proves (honesty per the slice note):
// 1. MENU ARTIFACT — the hidden command menu still carries the
//    accelerators (clickable) while a tab is held. Proves the gate lives
//    in the shield's input path, not by unbinding the menu.
// 2. SHIELD-INPUT LEG (probed) — WebContentsView.sendInputEvent on the
//    shield webContents reaches its before-input-event handler (the
//    gate). Since the #38 fix (option A) the glue IS the dispatcher:
//    allow-class keys are preventDefault'd and dispatched to the action's
//    RUNNER by the glue itself, so synthetic input proves the FULL allow
//    path end to end — Ctrl+T on the shield MUST create a tab (the
//    pre-fix smoke pinned the bug here: it asserted no tab). Doctrine
//    correction 2026-12-30: synthetic sendInputEvent fires menu
//    accelerators fine on a non-consuming page — the accelerator path was
//    never reachable here only because held.html's DOM guard eats the
//    key; irrelevant now that dispatch no longer rides that path.
//    Blocked half: Ctrl+W consumed (held tab survives) + chip 'Ctrl+W —
//    Close tab is blocked…' + auto-hide, no chip on Ctrl+T.
//    If the probe sees NO events, that leg is skipped with a printed NOTE
//    and the decision levels stay pinned by test/held-hotkeys.test.mjs.
// 3. OMNIBOX GATE — chrome:invoke('navigate') refused {ok:false, blocked:
//    'agent-held'} + 'Navigation' chip + held tab URL unchanged while
//    held; the same invoke navigates fine after release (the gate is
//    control-state-dependent).
// 4. RUNNER-LEVEL ALLOW PROOF — tabs.create (the new_tab RUNNER body)
//    works while held: a further operator tab appears and takes focus, the
//    fence lifts with the switch, and re-activating the held tab remounts
//    it.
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-heldkeys-smoke-'));
const NAME = 's-heldkeys-smoke';
const pageUrl = 'file://' + path.join(shellDir, 'test', 'fixtures', 'fence-probe', 'page.html');
const steerUrl = 'file://' + path.join(root, 'steer.html');
fs.writeFileSync(path.join(root, 'steer.html'),
  '<!doctype html><html><head><title>Steer</title></head><body>operator steering page</body></html>');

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
const chipState = (win) => win.evaluate(() => {
  const c = document.getElementById('hotkey-chip');
  return c ? { text: c.textContent, display: getComputedStyle(c).display } : null;
});
async function waitForChip(win, textPart, ms = 6000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const s = await chipState(win);
    if (s && s.display !== 'none' && s.text.includes(textPart)) return s;
    if (Date.now() > deadline) {
      throw new Error('chip never showed ' + JSON.stringify(textPart) + ' (saw ' + JSON.stringify(s) + ')');
    }
    await sleep(120);
  }
}
async function waitForChipHidden(win, ms = 6000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const s = await chipState(win);
    if (!s || s.display === 'none') return;
    if (Date.now() > deadline) throw new Error('chip never auto-hid (saw ' + JSON.stringify(s) + ')');
    await sleep(120);
  }
}
async function assertChipStaysHidden(win, ms = 1200) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const s = await chipState(win);
    assert.ok(!s || s.display === 'none', 'chip must stay hidden (saw ' + JSON.stringify(s) + ')');
    await sleep(150);
  }
}
const heldUrl = (tabId) => app.evaluate(`((tabId) => {
  const t = globalThis.__terrariumTabs;
  try { return t.views.get(tabId).view.webContents.getURL(); } catch { return null; }
})(${JSON.stringify(tabId)})`);

let app = null;
let ok = false;
try {
  const r = spawnSync(process.execPath, [
    'bin/terrarium.js', 'begin', '--name', NAME, '--no-open', '--root', root,
  ], { cwd: shellDir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);

  app = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', pageUrl],
    cwd: shellDir,
  });
  const win = await chromeWindow(app);
  await win.waitForSelector('.tab.active', { timeout: 20000 });
  let tabId = null;
  const cDeadline = Date.now() + 45000;
  while (Date.now() < cDeadline && tabId == null) {
    const tabs = await app.evaluate(() => {
      const t = globalThis.__terrariumTabs;
      const out = [];
      for (const [id, v] of t.views) {
        let url = null;
        try { url = v.view.webContents.getURL(); } catch {}
        out.push({ id, url });
      }
      return out;
    }).catch(() => []);
    tabId = (tabs.find((x) => x.url === pageUrl) || {}).id || null;
    if (tabId == null) await sleep(500);
  }
  assert.ok(tabId != null, 'fixture page committed');

  // ---- hold the tab (fence smoke boot pattern) ----
  await app.evaluate(`((tabId) => {
    globalThis.__terrariumTabs.setControl(tabId, { control: 'agent', useQueued: false, handback: false, reason: 'held-hotkeys smoke' });
  })(${JSON.stringify(tabId)})`);
  const held = await app.evaluate(`((tabId) => {
    const t = globalThis.__terrariumTabs;
    return { fenced: t.list().tabs.find((x) => x.id === tabId).fenced, shield: !!t.shield };
  })(${JSON.stringify(tabId)})`);
  assert.ok(held.fenced && held.shield, 'shield mounted over the held tab');

  // ---- 1: menu artifact carries the accelerators while held ----
  const menu = await app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu().items[0].submenu.items
      .filter((i) => ['New tab', 'Close tab', 'Find in page…'].includes(i.label));
    return items.map((i) => ({ label: i.label, accel: String(i.accelerator), clickable: typeof i.click === 'function' }));
  });
  const newTab = menu.find((i) => i.label === 'New tab');
  const closeTab = menu.find((i) => i.label === 'Close tab');
  assert.ok(newTab && /Ctrl\+T/i.test(newTab.accel) && newTab.clickable, 'New tab accelerator live while held: ' + JSON.stringify(newTab));
  assert.ok(closeTab && /Ctrl\+W/i.test(closeTab.accel) && closeTab.clickable, 'Close tab accelerator live while held: ' + JSON.stringify(closeTab));
  console.log('  menu artifact ok while held:', JSON.stringify(menu));

  // ---- 2: shield-input leg (probed) ----
  const probe = await app.evaluate(`(() => {
    const t = globalThis.__terrariumTabs;
    const wc = t.shield.webContents;
    let hits = 0;
    wc.on('before-input-event', () => { hits++; });
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'w', modifiers: ['control'] });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'w', modifiers: ['control'] });
    return new Promise((res) => setTimeout(() => res({ hits, tabs: t.views.size }), 600));
  })()`);
  if (probe.hits > 0) {
    // full blocked path: consumed (tab survives) + chip with binding+label
    assert.equal(probe.tabs, 1, 'Ctrl+W consumed at the shield — the held tab was NOT closed');
    const s = await waitForChip(win, 'Close tab');
    assert.match(s.text, /Ctrl\+W — Close tab is blocked while the agent holds this tab/,
      'chip text carries binding + label: ' + JSON.stringify(s));
    await waitForChipHidden(win);
    console.log('  blocked leg ok (shield input): consumed + chip shown + auto-hidden');
    // allow key: the glue DISPATCHES it (issue #38 fix) — the new_tab
    // runner runs and a tab MUST be created (the pre-fix smoke pinned the
    // bug here: it asserted NO tab). The created tab takes the active
    // slot, so the fence lifts with the switch; assert that, then restore
    // the one-tab held state the legs below expect.
    await app.evaluate(`(() => {
      const wc = globalThis.__terrariumTabs.shield.webContents;
      wc.sendInputEvent({ type: 'keyDown', keyCode: 't', modifiers: ['control'] });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 't', modifiers: ['control'] });
    })()`);
    await assertChipStaysHidden(win);
    const dispatchDeadline = Date.now() + 6000;
    let dispatched = null;
    while (Date.now() < dispatchDeadline) {
      dispatched = await app.evaluate(`((heldId) => {
        const t = globalThis.__terrariumTabs;
        const list = t.list();
        return {
          tabs: list.tabs.length,
          activeId: list.activeId,
          shieldStacked: t.win.contentView.children.includes(t.shield),
          createdId: (list.tabs.find((x) => x.id !== heldId) || {}).id || null,
        };
      })(${JSON.stringify(tabId)})`);
      if (dispatched.tabs === 2) break;
      await sleep(150);
    }
    assert.equal(dispatched.tabs, 2,
      'synthetic Ctrl+T on the shield CREATES a tab (the glue dispatches allow keys)');
    assert.notEqual(dispatched.activeId, tabId, 'the dispatched new tab took the active slot');
    assert.equal(dispatched.shieldStacked, false, 'fence lifted with the switch to the dispatched tab');
    console.log('  allow leg ok (shield input): Ctrl+T dispatched → tab created, fence lifted on switch');
    // restore: held tab back on top (fence remounts), synthetic tab closed
    await app.evaluate(`((heldId, createdId) => {
      const t = globalThis.__terrariumTabs;
      t.activate(heldId);
      t.close(createdId);
    })(${JSON.stringify(tabId)}, ${JSON.stringify(dispatched.createdId)})`);
    const restored = await app.evaluate(`((heldId) => {
      const t = globalThis.__terrariumTabs;
      const list = t.list();
      return { tabs: list.tabs.length, fenced: list.tabs.find((x) => x.id === heldId).fenced };
    })(${JSON.stringify(tabId)})`);
    assert.equal(restored.tabs, 1, 'the synthetic tab closed; one-tab state restored');
    assert.ok(restored.fenced, 'fence remounts when the held tab is re-activated');
    console.log('  restored: held tab re-fenced, synthetic tab closed');
  } else {
    console.log('  NOTE: synthetic input did NOT reach the shield before-input-event —'
      + ' shield-input leg skipped; decision levels stay pinned by test/held-hotkeys.test.mjs'
      + ' (smoke.find header precedent)');
  }

  // ---- 3: omnibox gate while held ----
  const refused = await win.evaluate(() => window.terrarium.invoke('navigate', { input: 'https://steer-attempt.invalid' }));
  assert.deepEqual(refused, { ok: false, blocked: 'agent-held' }, 'navigate refused on the held active tab');
  const chip = await waitForChip(win, 'Navigation');
  assert.match(chip.text, /Navigation is blocked while the agent holds this tab/, 'navigation-shaped chip text');
  await sleep(600);
  assert.equal(await heldUrl(tabId), pageUrl, 'held tab URL unchanged after the refused steering attempt');
  await waitForChipHidden(win);
  console.log('  omnibox gate ok while held: refused + chip + no navigation');

  // ---- 4: runner-level allow proof — tabs.create works while held ----
  const created = await app.evaluate(`((heldId) => {
    const t = globalThis.__terrariumTabs;
    t.create(null); // the new_tab RUNNER body (blank tab)
    const list = t.list();
    return {
      tabs: list.tabs.length,
      activeId: list.activeId,
      activeControl: list.tabs.find((x) => x.active).control,
      heldFenced: list.tabs.find((x) => x.id === heldId).fenced,
      shieldStacked: t.win.contentView.children.includes(t.shield),
    };
  })(${JSON.stringify(tabId)})`);
  assert.equal(created.tabs, 2, 'a second (operator) tab exists while the other is held');
  assert.notEqual(created.activeId, tabId, 'the new tab took the active slot');
  assert.equal(created.activeControl, 'open', 'the new tab is operator-open');
  assert.equal(created.shieldStacked, false, 'fence lifted with the switch away from the held tab');
  console.log('  allow runner ok while held: new_tab created + fence lifted on switch');

  // re-activate the held tab: the fence remounts
  const remount = await app.evaluate(`((heldId) => {
    const t = globalThis.__terrariumTabs;
    t.activate(heldId);
    const listed = t.list().tabs.find((x) => x.id === heldId);
    return { fenced: listed.fenced, shieldStacked: t.win.contentView.children.includes(t.shield) };
  })(${JSON.stringify(tabId)})`);
  assert.ok(remount.fenced && remount.shieldStacked, 'fence remounts when the held tab is re-activated');

  // ---- release: gate opens (negative control for #3) ----
  await app.evaluate(`((heldId) => {
    globalThis.__terrariumTabs.setControl(heldId, { control: 'open', useQueued: false, handback: false, reason: null });
  })(${JSON.stringify(tabId)})`);
  const allowed = await win.evaluate((url) => window.terrarium.invoke('navigate', { input: url }), steerUrl);
  // tabs.handle('navigate') returns literal true (pre-existing contract —
  // the renderer ignores it); the refused path returns the object shape.
  assert.equal(allowed, true, 'the same invoke navigates once the tab is not held');
  const navDeadline = Date.now() + 8000;
  let steered = null;
  while (Date.now() < navDeadline) {
    steered = await heldUrl(tabId);
    if (steered === steerUrl) break;
    await sleep(300);
  }
  assert.equal(steered, steerUrl, 'operator steering works after release (gate is control-state-dependent)');
  await assertChipStaysHidden(win, 800);
  console.log('  release ok: same invoke navigates, no chip');

  ok = true;
} finally {
  try { if (app) await app.close(); } catch {}
  try { await sleep(300); } catch {}
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (ok) console.log('HELD-HOTKEYS SMOKE PASS');
process.exit(ok ? 0 : 1);
