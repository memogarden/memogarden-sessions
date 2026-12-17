// End-to-end smoke via playwright's experimental Electron driver
// (test-only dependency — never the runtime path). Flashes a real window.
// Proves: CLI create → shell opens → file:// page visit → page_visited +
// download_captured events → graceful close (SIGTERM path) → manifest
// dehydrated → REOPEN restores the tab (the core promise).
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-smoke-'));
const NAME = 'smoke';

const fixtureHtml = path.join(root, 'fixture.html');
fs.writeFileSync(fixtureHtml, `<!doctype html><html><head><title>Smoke fixture</title></head>
<body><h1>terrarium smoke</h1>
<a id="dl" href="data:text/plain,hello-custody" download="hello.txt">download</a>
<form>
  <input id="field" value="init">
  <input type="checkbox" id="chk" aria-label="newsletter">
  <button type="button" id="chip" aria-pressed="false">chip</button>
  <select id="sel"><option id="opta">a</option><option id="optb" selected>b</option></select>
  <input type="file" id="up">
  <div id="keyecho" tabindex="0"></div>
</form>
<script>
  // dispatch-coverage probes: real key events + upload change events
  window.__keys = [];
  window.__enterOnEcho = false;
  addEventListener('keydown', (e) => {
    window.__keys.push(e.key);
    if (e.key === 'Enter' && e.target.id === 'keyecho') window.__enterOnEcho = true;
  });
  window.__fileChange = false;
  addEventListener('change', (e) => { if (e.target.id === 'up') window.__fileChange = true; });
  // F8 probe: chip toggles its own aria-pressed (as real chip UIs do)
  document.getElementById('chip').addEventListener('click', () => {
    const b = document.getElementById('chip');
    b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
  });
  // F5 canary: a React-style framework field. The instance "value" IGNORES
  // rogue direct writes (framework state only moves via input events) and
  // a render loop pulls the DOM back to framework state — exactly the
  // "silent revert" that broke the Carousell fills.
  (() => {
    const input = document.getElementById('field');
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    const nativeSet = desc.set, nativeGet = desc.get;
    let state = 'init';
    Object.defineProperty(input, 'value', {
      get() { return nativeGet.call(input); },
      set(_v) { /* ignored: not how frameworks take input */ },
    });
    input.addEventListener('input', () => { state = nativeGet.call(input); });
    setInterval(() => { if (nativeGet.call(input) !== state) nativeSet.call(input, state); }, 100);
  })();
</script>
</body></html>`);
const uploadFile = path.join(root, 'upload-me.txt');
fs.writeFileSync(uploadFile, 'file-set-files-proof');

function events(name) {
  try {
    return fs.readFileSync(path.join(root, name, 'events.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Playwright's electron driver exposes WebContentsView contents as pages
// too — firstWindow() may return a TAB page, not the chrome UI. Find the
// chrome window explicitly.
async function chromeWindow(electronApp) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const w = electronApp.windows().find((x) => x.url().includes('chrome/index.html'));
    if (w) return w;
    await sleep(300);
  }
  throw new Error('chrome UI window not found');
}

let ok = false;
try {
  // -- create
  const created = spawnSync(process.execPath, ['bin/terrarium.js', 'create', NAME, '--root', root], { cwd: shellDir, encoding: 'utf8' });
  assert.equal(created.status, 0, 'create failed: ' + created.stderr);

  // -- open with a file:// start URL
  const app = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', 'file://' + fixtureHtml],
    cwd: shellDir,
    env: { ...process.env, TERRARIUM_FIXTURE: fixtureHtml, TERRARIUM_UPLOAD: uploadFile },
  });
  const win = await chromeWindow(app);
  const dbg = [];
  win.on('console', (m) => dbg.push(m.text()));
  win.on('pageerror', (e) => dbg.push('PAGEERROR: ' + e.message));
  try {
    await win.waitForSelector('.tab.active', { timeout: 15000 });
  } catch (e) {
    console.log('DEBUG url:', win.url());
    console.log('DEBUG content:', (await win.content()).slice(0, 400));
    console.log('DEBUG console/pageerror:', dbg);
    throw e;
  }
  await sleep(3800); // title budget elapses → page_visited flushes

  let evs = events(NAME);
  assert.ok(evs.some((e) => e.event === 'session_opened'), 'session_opened emitted');
  const visit = evs.find((e) => e.event === 'page_visited');
  assert.ok(visit, 'page_visited emitted for file:// fixture');
  assert.match(visit.url, /fixture\.html$/);
  assert.equal(visit.actor, 'operator');
  assert.equal(visit.title, 'Smoke fixture');
  console.log('  visit ok:', visit.url);

  // -- custody: click the download link inside the page view
  await app.evaluate(() => {
    const t = globalThis.__terrariumTabs.active();
    t.view.webContents.executeJavaScript('document.getElementById("dl").click()');
  });
  const dlPath = path.join(root, NAME, 'downloads', 'hello.txt');
  for (let i = 0; i < 40 && !fs.existsSync(dlPath); i++) await sleep(250);
  assert.ok(fs.existsSync(dlPath), 'custody capture wrote downloads/hello.txt');
  assert.equal(fs.readFileSync(dlPath, 'utf8'), 'hello-custody');
  await sleep(500);
  evs = events(NAME);
  const cap = evs.find((e) => e.event === 'download_captured');
  assert.ok(cap, 'download_captured emitted');
  assert.equal(cap.filename, 'hello.txt');
  assert.equal(cap.size, 13); // 'hello-custody'.length
  assert.match(cap.url, /^data:text\/plain/);
  assert.ok(cap.sha256, 'sha256 computed at capture (slice-2 candidate field)');
  console.log('  custody ok:', cap.filename, cap.size, 'bytes');

  // -- second tab, then graceful close.
  // NOTE: under an attached playwright debug client the electron process
  // can linger in teardown AFTER before-quit completes (manifest verified
  // to dehydrate while the pid lingers; a PW-free SIGTERM closes in ~1s —
  // test/cli-close.test.mjs covers the operator path). PW's close() drives
  // the same quit flow, so the save assertions below are equivalent.
  await app.evaluate(() => globalThis.__terrariumTabs.handle('new_tab', {}));
  // NB: PW's electronApplication.evaluate object-wraps a plain-string arg
  // (observed: u === [object Object]) — pass data via env, not evaluate args.
  await app.evaluate(() => globalThis.__terrariumTabs.handle('navigate', { input: 'file://' + process.env.TERRARIUM_FIXTURE + '#second' }));
  await sleep(1000);

  // -- Chromium-parity verbs: close → reopen-last-closed → jump
  const before = await app.evaluate(() => ({
    n: globalThis.__terrariumTabs.views.size,
  }));
  await app.evaluate(() => globalThis.__terrariumTabs.handle('close_tab', { id: globalThis.__terrariumTabs.activeId }));
  const afterClose = await app.evaluate(() => globalThis.__terrariumTabs.views.size);
  assert.equal(afterClose, before.n - 1, 'tab closed');
  await app.evaluate(() => globalThis.__terrariumTabs.handle('reopen_closed', {}));
  const rc = await app.evaluate(() => ({
    n: globalThis.__terrariumTabs.views.size,
    url: globalThis.__terrariumTabs.active().view.webContents.getURL(),
  }));
  assert.equal(rc.n, before.n, 'reopen-last-closed restored the tab count');
  assert.match(rc.url, /fixture\.html#second/, 'reopened tab restored its history URL');
  console.log('  reopen-closed ok:', rc.url);

  // Ctrl+1-equivalent: jump to the FIRST tab, Ctrl+9-equivalent: last
  await app.evaluate(() => globalThis.__terrariumTabs.handle('jump', { index: 1 }));
  const first = await app.evaluate(() => globalThis.__terrariumTabs.active().view.webContents.getURL());
  assert.ok(!first.includes('#second'), 'jump(1) landed on the first tab');
  await app.evaluate(() => globalThis.__terrariumTabs.handle('jump_last', {}));
  const last = await app.evaluate(() => globalThis.__terrariumTabs.active().view.webContents.getURL());
  assert.match(last, /#second/, 'jumpLast landed on the last tab');
  console.log('  jump ok');

  // -- zoom accelerators land on the page; Ctrl+S-equivalent saves to custody
  // NOTE: anchored on jump(1) — the long-loaded first tab. Restored tabs'
  // zoom commits can be reset by the restore's own reload mid-window
  // (restored-tab flakiness, see 3b queue / M5).
  await app.evaluate(() => globalThis.__terrariumTabs.handle('jump', { index: 1 }));
  await app.evaluate(() => globalThis.__terrariumTabs.zoomReset());
  await app.evaluate(() => globalThis.__terrariumTabs.zoomIn());
  await sleep(400); // zoom propagates to the renderer async — let it settle
  const zoom = await app.evaluate(() => globalThis.__terrariumTabs.active().view.webContents.getZoomLevel());
  assert.equal(zoom, 0.5, 'zoomIn raised the zoom level (got ' + zoom + ')');
  await app.evaluate(() => globalThis.__terrariumTabs.zoomReset());
  await sleep(400);
  const zoomReset = await app.evaluate(() => globalThis.__terrariumTabs.active().view.webContents.getZoomLevel());
  assert.equal(zoomReset, 0, 'zoomReset returned to actual size (got ' + zoomReset + ')');
  // Save-page custody (P1 orchestration — the instant path is gone; the
  // modal surface itself is pinned by the unit suites + live E2E in P5).
  // Explicit mode here: html+assets, the old instant save's shape.
  const savedRes = await app.evaluate(() => globalThis.__terrariumTabs.savePage({ mode: 'html+assets' }));
  assert.ok(savedRes && savedRes.ok, 'savePage orchestration resolved: ' + JSON.stringify(savedRes));
  let savedPath = null;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    try {
      const f = fs.readdirSync(path.join(root, NAME, 'downloads')).find((f) => f.endsWith('.html'));
      if (f) { savedPath = path.join(root, NAME, 'downloads', f); break; }
    } catch {}
  }
  assert.ok(savedPath, 'save-page wrote into the custody downloads dir');
  await sleep(700);
  const evs2 = events(NAME);
  const saved = evs2.filter((e) => e.event === 'download_captured'
    && e.capture === 'save_page' && e.mode === 'html+assets').pop();
  assert.ok(saved, 'save emitted download_captured with capture=save_page mode=html+assets');
  assert.ok(!('note' in saved), 'R4 retires the note key');
  assert.equal(saved.content_type, 'text/html');
  assert.ok(saved.sha256, 'saved page hashed at capture');
  console.log('  zoom + save-page custody ok:', saved.filename);

  // -- two-verb control fence (ported to use/release, issue #8): agent use
  // acquires the open tab → shield covers the page, input lands on the
  // shield, agent dispatch unaffected; operator use PREEMPTS instantly
  // (agent remembered for hand-back); agent use on an operator-held tab
  // QUEUES and the operator's release hands it over.
  const fence = await app.evaluate(() => {
    const tabs = globalThis.__terrariumTabs, bridge = globalThis.__terrariumBridge;
    const id = tabs.activeId;
    // agent-side acquire via the daemon path (broadcast:false = the daemon
    // already mirrored its arbiter); operator verbs ride operatorControl
    const r = bridge.applyControl(id, 'use', 'agent', 'smoke fence test', { broadcast: false });
    const shield = tabs.shield;
    const kids = globalThis.__terrariumWin.contentView.children;
    return {
      outcome: r.outcome,
      held: tabs.controlOf(id),
      hasShield: !!shield,
      topmost: kids.length > 1 && kids[kids.length - 1] === shield,
      pageFocused: tabs.active().view.webContents.isFocused(),
    };
  });
  assert.equal(fence.outcome, 'acquire', 'agent use acquired the open tab');
  assert.equal(fence.held, 'agent', 'agent holds the tab');
  assert.ok(fence.hasShield, 'shield view created on agent hold');
  assert.ok(fence.topmost, 'shield is the topmost view (pointer input lands there)');
  assert.equal(fence.pageFocused, false, 'page lost focus to the shield (physical keys land there)');
  await sleep(600); // held.html loads async
  const shieldUrl = await app.evaluate(() => globalThis.__terrariumTabs.shield.webContents.getURL());
  assert.match(shieldUrl, /held\.html/, 'shield shows the held banner');
  assert.match(shieldUrl, /reason=smoke%20fence%20test/, 'banner carries the use reason');
  // agent dispatch still lands in the page while fenced (per-webContents API)
  const fillRes = await app.evaluate(() =>
    globalThis.__terrariumTabs.fill(globalThis.__terrariumTabs.activeId, '#field', 'filled-under-fence'));
  assert.equal(fillRes.ok, true, 'fill works under the fence');
  const filled = await app.evaluate(() =>
    globalThis.__terrariumTabs.active().view.webContents.executeJavaScript('document.getElementById("field").value'));
  assert.equal(filled, 'filled-under-fence', 'fill reached the page under the fence');
  console.log('  fence ok: banner up, input fenced, dispatch unaffected');

  // operator use PREEMPTS instantly (two-verb hierarchy); the preempted
  // agent is remembered for hand-back
  await app.evaluate(() =>
    globalThis.__terrariumBridge.operatorControl(globalThis.__terrariumTabs.activeId, 'use', 'smoke done'));
  const afterPre = await app.evaluate(() => {
    const tabs = globalThis.__terrariumTabs;
    return {
      meta: tabs.controlMeta(tabs.activeId),
      inTree: globalThis.__terrariumWin.contentView.children.includes(tabs.shield),
      pageFocused: tabs.active().view.webContents.isFocused(),
    };
  });
  assert.equal(afterPre.meta.control, 'operator', 'operator use took the tab back');
  assert.equal(afterPre.meta.handback, true, 'preempted agent remembered for hand-back');
  assert.equal(afterPre.inTree, false, 'shield removed after the preempt');
  assert.equal(afterPre.pageFocused, true, 'page focus restored after the preempt');
  console.log('  preempt ok: operator use lifted the fence');

  // -- dispatch coverage slice (#10 archival): navigate / press_key /
  // set_files. Refused while operator-held (shell-side gate — defense in
  // depth; the gate inverts only there — open and agent-held tabs accept
  // light agent input):
  await assert.rejects(
    () => app.evaluate(() => globalThis.__terrariumBridge.route('navigate', { tab: globalThis.__terrariumTabs.activeId, url: 'file:///x' })),
    /held by the operator/, 'navigate refused while operator-held');
  await assert.rejects(
    () => app.evaluate(() => globalThis.__terrariumBridge.route('press_key', { tab: globalThis.__terrariumTabs.activeId, key: 'x' })),
    /held by the operator/, 'press_key refused while operator-held');
  await assert.rejects(
    () => app.evaluate(() => globalThis.__terrariumBridge.route('set_files', { tab: globalThis.__terrariumTabs.activeId, target: '#up', paths: ['/etc/hostname'] })),
    /held by the operator/, 'set_files refused while operator-held');
  console.log('  dispatch refusals ok (operator-held)');

  // agent use on the operator-held tab QUEUES; the operator's release
  // hands the tab over automatically (the queued reason rides along)
  const q = await app.evaluate(() =>
    globalThis.__terrariumBridge.applyControl(globalThis.__terrariumTabs.activeId, 'use', 'agent', 'smoke dispatch coverage', { broadcast: false }));
  assert.equal(q.outcome, 'queue', 'agent use queued against the operator-held tab');
  const queuedMeta = await app.evaluate(() => globalThis.__terrariumTabs.controlMeta(globalThis.__terrariumTabs.activeId));
  assert.equal(queuedMeta.control, 'operator', 'queueing took no control');
  assert.equal(queuedMeta.useQueued, true, 'ask recorded on the tab');
  const handover = await app.evaluate(() =>
    globalThis.__terrariumBridge.operatorControl(globalThis.__terrariumTabs.activeId, 'release'));
  assert.equal(handover.outcome, 'letgo', 'operator released');
  assert.equal(handover.control, 'agent', 'release handed the tab to the queued agent');
  console.log('  queue→handover ok: agent now holds the tab');
  const nav = await app.evaluate(() =>
    globalThis.__terrariumBridge.route('navigate', { tab: globalThis.__terrariumTabs.activeId, url: 'file://' + process.env.TERRARIUM_FIXTURE }));
  assert.equal(nav.ok, true, 'navigate ok');
  assert.match(nav.url, /fixture\.html$/, 'navigate landed on the requested URL');
  await sleep(700); // reload settles; refs die as documented
  console.log('  navigate ok (in-place):', nav.url);

  // stale-ref errors close the recovery loop (#5): a dead ref says SO
  // (with orientation), a dead selector says THAT — different recoveries
  const stale = await app.evaluate(() =>
    globalThis.__terrariumBridge.route('click', { tab: globalThis.__terrariumTabs.activeId, target: 'e1' }));
  assert.equal(stale.ok, false, 'dead ref refused');
  assert.match(stale.error, /stale ref e1/, 'named as a stale ref with the ref');
  assert.match(stale.error, /snapshot again/, 'recovery hint present');
  assert.equal(stale.staleRef, true, 'flagged staleRef');
  assert.match(stale.url, /fixture\.html$/, 'orientation: current url');
  const missSel = await app.evaluate(() =>
    globalThis.__terrariumBridge.route('click', { tab: globalThis.__terrariumTabs.activeId, target: '#definitely-not-there' }));
  assert.equal(missSel.ok, false, 'selector miss refused');
  assert.match(missSel.error, /no element matches selector/, 'selector miss distinguished from a stale ref');
  assert.equal(missSel.staleRef, undefined, 'selector miss is NOT flagged staleRef');
  await assert.rejects(
    () => app.evaluate(() => globalThis.__terrariumBridge.route('press_key', { tab: globalThis.__terrariumTabs.activeId, key: 'x', target: 'e1' })),
    /stale ref e1 .*fixture\.html/, 'thrown-path verbs carry orientation in the message');
  console.log('  stale-ref errors ok: distinction + orientation');

  // press_key: a REAL keystroke — value AND keydown both recorded.
  // Clear first with fill (also proves fill+press_key compose); the reload
  // above reset the field to its markup value.
  await app.evaluate(() =>
    globalThis.__terrariumBridge.route('fill', { tab: globalThis.__terrariumTabs.activeId, target: '#field', value: '' }));
  const keyRes = await app.evaluate(() =>
    globalThis.__terrariumBridge.route('press_key', { tab: globalThis.__terrariumTabs.activeId, key: 'x', target: '#field' }));
  assert.equal(keyRes.ok, true, 'press_key ok');
  assert.equal(keyRes.focused, true, 'press_key target focused');
  await sleep(300);
  const keyState = await app.evaluate(() =>
    globalThis.__terrariumTabs.active().view.webContents.executeJavaScript(
      '({ v: document.getElementById("field").value, keys: window.__keys })'));
  assert.equal(keyState.v, 'x', 'press_key typed into the focused field');
  // NOTE: printable chars ride Electron's `char` event — text lands (input
  // event fires) but no keydown is synthesized. Special keys below prove
  // the real-keydown path.
  // special key: Enter on the keyecho div (keyDown/keyUp → real keydown)
  await app.evaluate(() =>
    globalThis.__terrariumBridge.route('press_key', { tab: globalThis.__terrariumTabs.activeId, key: 'Enter', target: '#keyecho' }));
  await sleep(300);
  const echo = await app.evaluate(() =>
    globalThis.__terrariumTabs.active().view.webContents.executeJavaScript(
      '({ hit: window.__enterOnEcho, keys: window.__keys })'));
  assert.equal(echo.hit, true, 'Enter dispatched to the focused target');
  assert.ok(echo.keys.includes('Enter'), 'special keys fire a real keydown');
  console.log('  press_key ok: printable char + real Enter keydown');

  // set_files: CDP sets the files AND the change event fires (upload
  // handlers run — the handover killer)
  const sf = await app.evaluate(() =>
    globalThis.__terrariumBridge.route('set_files', {
      tab: globalThis.__terrariumTabs.activeId, target: '#up',
      paths: [process.env.TERRARIUM_UPLOAD || '/nonexistent-for-smoke'],
    }));
  assert.equal(sf.ok, true, 'set_files ok');
  assert.equal(sf.set, 1, 'file input took the file');
  assert.equal(sf.names[0], 'upload-me.txt', 'input.files reflects the set file');
  await sleep(300);
  const fileChange = await app.evaluate(() =>
    globalThis.__terrariumTabs.active().view.webContents.executeJavaScript('window.__fileChange'));
  assert.equal(fileChange, true, 'change event fired on the file input (upload handlers run)');
  console.log('  set_files ok:', sf.names.join(', '));

  // F5 canary: the framework-style #field ignores rogue .value writes and
  // a 100ms render loop pulls the DOM back — only the native-setter fill
  // survives it (this assertion FAILS against the pre-F5 fill).
  await sleep(400); // let the render loop run at least once
  await app.evaluate(() =>
    globalThis.__terrariumBridge.route('fill', { tab: globalThis.__terrariumTabs.activeId, target: '#field', value: 'native-setter-wins' }));
  await sleep(350); // a rogue write would be reverted by now
  const f5v = await app.evaluate(() =>
    globalThis.__terrariumTabs.active().view.webContents.executeJavaScript('document.getElementById("field").value'));
  assert.equal(f5v, 'native-setter-wins', 'fill survives the React-style revert loop (F5 fixed)');
  console.log('  fill native-setter ok: survives the framework revert loop');

  // F8: snapshot exposes selection state (chip + checkbox verifiable)
  await app.evaluate(() =>
    globalThis.__terrariumBridge.route('click', { tab: globalThis.__terrariumTabs.activeId, target: '#chip' }));
  await app.evaluate(() =>
    globalThis.__terrariumBridge.route('click', { tab: globalThis.__terrariumTabs.activeId, target: '#chk' }));
  const snap = await app.evaluate(() =>
    globalThis.__terrariumTabs.snapshot(globalThis.__terrariumTabs.activeId));
  const chip = snap.entries.find((e) => e.name === 'chip');
  const chk = snap.entries.find((e) => e.name === 'newsletter');
  assert.ok(chip, 'chip entry present in snapshot');
  assert.ok(chk, 'checkbox entry present in snapshot');
  assert.equal(chip.pressed, 'true', 'snapshot exposes aria-pressed after the click');
  assert.equal(chk.checked, true, 'snapshot exposes checked after the click');
  console.log('  snapshot selection state ok: pressed + checked verifiable');

  // agent close_tab (#1): the tidy-up half of new_tab — refused while the
  // operator holds (and on open tabs), fine on the agent's own held tab
  const ct = await app.evaluate(async () => {
    const b = globalThis.__terrariumBridge, tabs = globalThis.__terrariumTabs;
    const id = tabs.activeId; // agent-held here (post-handover)
    // a scratch tab (born agent-held) opens + closes cleanly
    const nt2 = await b.route('new_tab', { url: 'file:///nonexistent-close-me' });
    const before = tabs.views.size;
    const done = await b.route('close_tab', { tab: nt2.tab });
    // tabs.close activates the LAST-inserted tab (pre-existing parity nit;
    // close-activation policy = future pass) — put the operator's viewing
    // tab back so the close side effect doesn't move their view
    tabs.activate(id);
    // operator briefly holds the active tab → close refused → handback
    b.operatorControl(id, 'use', 'smoke close-refusal');
    let refusal = null;
    try { await b.route('close_tab', { tab: id }); } catch (e) { refusal = String(e.message || e); }
    b.operatorControl(id, 'release'); // handback → agent again
    return { before, done, refusal, after: tabs.views.size, stillActive: tabs.activeId === id };
  });
  assert.equal(ct.stillActive, true, 'activation restored after the scratch close');
  assert.equal(ct.done.ok, true, 'agent closed its own held tab');
  assert.equal(ct.after, ct.before - 1, 'scratch tab gone');
  assert.match(ct.refusal, /held by the operator/, 'close refused on operator-held');
  assert.match(ct.refusal, /agents close only agent-held/, 'refusal names the rule');
  console.log('  close_tab ok: own tab closed, operator-held refused');

  // agent releases the held tab before close (letgo → open) — the tab is
  // operator-less and agent-less for a clean manifest
  const letgo = await app.evaluate(() =>
    globalThis.__terrariumBridge.applyControl(globalThis.__terrariumTabs.activeId, 'release', 'agent', undefined, { broadcast: false }));
  assert.equal(letgo.outcome, 'letgo', 'agent released');
  assert.equal(letgo.control, 'open', 'tab back to open');
  console.log('  release ok: tab back to open');

  await app.close();
  console.log('  close ok: manifest dehydrated by before-quit');

  const manifest = JSON.parse(fs.readFileSync(path.join(root, NAME, 'session.json'), 'utf8'));
  assert.equal(manifest.state, 'dehydrated');
  assert.equal(manifest.pid, null);
  assert.ok(manifest.seq >= 4, 'seq persisted (' + manifest.seq + ')');
  assert.ok(Array.isArray(manifest.tabs) && manifest.tabs.length === 2, 'tabs serialized for restore');

  // -- reopen: the core promise — tabs come back
  const app2 = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root],
    cwd: shellDir,
  });
  const win2 = await chromeWindow(app2);
  await win2.waitForSelector('.tab.active', { timeout: 15000 });
  await sleep(1500);
  const reopened = await app2.evaluate(() => ({
    tabs: globalThis.__terrariumTabs.views.size,
    url: globalThis.__terrariumTabs.active().view.webContents.getURL(),
  }));
  assert.equal(reopened.tabs, 2, 'both tabs restored');
  assert.match(reopened.url, /fixture\.html/, 'active tab URL restored');
  console.log('  reopen ok:', reopened.tabs, 'tabs,', reopened.url);

  // -- second-instance forward (issue #13): spawning the same session again
  // forwards its argv to the RUNNING instance — a data: URL (the old
  // ^https?:// filter silently dropped it) must land as a new tab.
  const dataUrl = 'data:text/html,<h1>data-forward-ok</h1>';
  const electronBin = await app2.evaluate(() => process.execPath);
  spawnSync(electronBin, [shellDir, '--mg-session', NAME, '--mg-root', root, '--mg-url', dataUrl], { stdio: 'ignore', timeout: 20000 });
  let fwd = null;
  for (let i = 0; i < 20; i++) {
    await sleep(250);
    fwd = await app2.evaluate(() => {
      const tabs = globalThis.__terrariumTabs;
      const found = [...tabs.views.values()].find((t) => t.view.webContents.getURL().startsWith('data:'));
      return { n: tabs.views.size, url: found ? found.view.webContents.getURL() : null };
    });
    if (fwd.url) break;
  }
  assert.ok(fwd.url, 'data: forward opened a tab in the running instance');
  console.log('  second-instance forward ok:', fwd.n, 'tabs,', fwd.url.slice(0, 40));

  await app2.close();

  // -- cold-start data: URL (issue #13): the first-instance extractor is
  // scheme-shape now; the incoming URL opens last → it is the active tab.
  const app3 = await _electron.launch({
    args: ['.', '--mg-session', NAME, '--mg-root', root, '--mg-url', dataUrl],
    cwd: shellDir,
  });
  const win3 = await chromeWindow(app3);
  await win3.waitForSelector('.tab.active', { timeout: 15000 });
  await sleep(1000);
  const cold = await app3.evaluate(() => globalThis.__terrariumTabs.active().view.webContents.getURL());
  assert.match(cold, /^data:/, 'data: start URL opened on cold start');
  console.log('  cold-start data: ok:', cold.slice(0, 40));
  await app3.close();
  ok = true;
  console.log('SMOKE PASS');
} finally {
  if (!ok) {
    console.log('SMOKE FAILED — session root kept at ' + root);
    try { if (typeof app !== 'undefined' && app) await app.close(); } catch {}
    try { if (typeof app2 !== 'undefined' && app2) await app2.close(); } catch {}
    try { if (typeof app3 !== 'undefined' && app3) await app3.close(); } catch {}
  } else {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
}
