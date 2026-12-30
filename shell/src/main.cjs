'use strict';
// Terrarium — the memogarden-sessions Electron session shell.
// Slice 1: the browser + custody + trajectory + fact-proposal output.
// No daemon, no Core: the memogarden items this session WOULD create are
// rendered by `terrarium items <name>` (src/items.cjs) for evaluation.
// One shell process per session; userData = <session>/profile (so the
// profile dir IS the dehydrated state, and single-flight is one pid check).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const surface = require('./adapter/surface.cjs');
const { EventLog, nowIso } = require('./events.cjs');
const custody = require('./custody.cjs');
const persist = require('./persist.cjs');
const { createTracker } = require('./downloads.cjs');
const { DownloadPane } = require('./pane.cjs');
const { SaveModal } = require('./savemodal.cjs');
const {
  CertGate,
  hasGrant: hasCertGrant,
  dropWebContents: dropCertGrants,
  hostPortFor,
} = require('./certgate.cjs');
const { AuthPane } = require('./authpane.cjs');
const { StatusBubble } = require('./statusbubble.cjs');
const planner = require('./save-planner.cjs');
const { Tabs } = require('./tabs.cjs');
const Extensions = require('./extensions.cjs');
const { FindController } = require('./find.cjs');
const { Bridge } = require('./bridge.cjs');
const { notify } = require('./notify.cjs');
const keymap = require('./keymap.cjs');
const { URL_SHAPE } = require('./urlnorm.cjs');
const {
  normalizeLabel, formatWindowTitle, buildSessionMenuSpec,
} = require('./session-meta.cjs');

function flag(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

const sessionName = flag('--mg-session');
const root = flag('--mg-root');
// Issue #3: agent-driven opens (a scheduled ingestion unparking the
// session) must not steal the operator's focus. The CLI passes
// --mg-background on open/rehydrate; the boot reveal shows the window
// WITHOUT taking keyboard/cursor focus (showInactive — presence stays
// signaled, the compositor may still mark it demands-attention). Only
// focus theft is banned (operator refinement 2026-11-30).
const backgroundOpen = process.argv.includes('--mg-background');
// Chromium may reorder the spawned command line (switches first, positional
// values moved to the tail) before/around Node's argv capture — observed
// live 2026-11-28 (a klauncher link-click landed "New tab" instead of the
// URL). '--mg-url' adjacency is not trustworthy: extract by scheme shape.
const startUrl = (() => {
  // the shape scan sees every argv element, including the --mg-session /
  // --mg-root VALUES — never mistake those for the URL (a colon-bearing
  // session name like "backup:2026-11-30" would)
  const schemeArg = (a) => typeof a === 'string' && URL_SHAPE.test(a)
    && a !== sessionName && a !== root;
  const v = flag('--mg-url');
  if (v && schemeArg(v)) return v;
  return process.argv.find(schemeArg) || null;
})();
if (!sessionName || !root) {
  console.error('terrarium shell: --mg-session and --mg-root are required');
  process.exit(2);
}
const sessionDir = path.join(root, sessionName);

surface.app.setUserData(path.join(sessionDir, 'profile'));
// UA-sniffing sites (WhatsApp Web's "Chrome 100+" gate, live 2026-11-30)
// reject the Electron UA tokens — present as plain Chrome instead.
surface.app.presentAsChrome();

// Browser behavior: links arriving via xdg-open while this session is
// already open forward to the RUNNING instance as a new tab (per-session
// lock — the lock file lives in this session's userData, so different
// sessions still coexist as separate processes). The CLI spawns a second
// instance for every `open`; only the first acquires the lock.
const gotLock = surface.electron.app.requestSingleInstanceLock();
if (!gotLock) {
  console.error('[terrarium] session ' + sessionName + ' already open — forwarded to the running window');
  process.exit(0);
}
// Chromium sanitizes forwarded command lines (switches first, positional
// values moved to the tail) — '--mg-url' and its value are NOT guaranteed
// adjacent in second-instance argv. Extract by URL shape, adjacency first.
function extractForwardedUrl(argv) {
  // scheme-shape test (issue #13): file:// and data: forwards were silently
  // dropped by the old ^https?:// filter — the plumbing below (toURL /
  // loadURL) already accepts them.
  const i = argv.indexOf('--mg-url');
  if (i >= 0 && argv[i + 1] && URL_SHAPE.test(argv[i + 1])) return argv[i + 1];
  return argv.find((a) => typeof a === 'string' && URL_SHAPE.test(a) && a !== sessionName) || null;
}
function reveal(win, focus = true) {
  // Browser best practice for link activation: always REQUEST focus.
  // The compositor decides (KWin focus-stealing prevention + xdg-activation
  // tokens): honored → raise; denied → the window is marked
  // demands-attention and the taskbar flashes. Either way there is a
  // visible signal — never a silent background tab.
  // Issue #3 v3 (research 2026-12-01, two failed live checks): both
  // showInactive() and minimize() map the window on Linux — showInactive
  // raises to the top of the stacking order (electron#7259/#32373/#48436),
  // and Wayland's xdg_toplevel has no start-minimized state so minimize()
  // on a never-shown window maps it first. The only guaranteed-never-
  // overlay path is to NEVER MAP: --mg-background boots leave the window
  // unmapped (show: false, JS runs normally with backgroundThrottling
  // off); the Tray icon (attached below) is the presence signal and the
  // one-click reveal. Operator-initiated second-instance forwards keep
  // reveal() focused (the handler below).
  try {
    if (focus) {
      if (globalThis.__terrariumTabs) globalThis.__terrariumTabs.promoteOnscreen();
      win.show();
      win.focus();
    }
  } catch {}
}

surface.electron.app.on('second-instance', (_e, argv) => {
  const url = extractForwardedUrl(argv);
  if (url && globalThis.__terrariumTabs) {
    globalThis.__terrariumTabs.create(url);
    if (globalThis.__terrariumWin) reveal(globalThis.__terrariumWin);
  } else if (globalThis.__terrariumWin) {
    reveal(globalThis.__terrariumWin);
  }
});

// Cert-gate grants (cert-gate slice): CertGate.proceed is the ONLY path that
// mints a grant (wcId + host:port, in-memory); this handler honors it for the
// retry AND for same-host:port subresource loads (the Netgear page pulls
// css/js from the router). Everything else keeps Electron's default
// rejection — callback(false) is today's no-listener behavior, explicit.
// The gate overlay itself shows from tabs' did-fail-load wiring (tabs.cjs).
surface.app.on('certificate-error', (event, wc, url, _error, _certificate, callback) => {
  if (wc && hasCertGrant(wc.id, hostPortFor(url))) {
    event.preventDefault();
    callback(true);
  } else {
    callback(false);
  }
});

let saved = false;
// Paint holding (issue #28 follow-up, found live 2026-12-01): Chromium
// suppresses input during navigations ("pre-commit input") until the
// navigation commits a frame — and a NEVER-MAPPED window (--mg-background,
// #27 v3) produces no compositor frame, so network navigations stay
// pre-commit FOREVER and ALL input to those tabs silently drops (keys and
// pointer, sendInputEvent and CDP Input alike; the tab otherwise works:
// JS runs, screenshots render). This is the same paint-holding mechanism
// electron#35155 traced to Chromium CL 3212624, whose standard automation
// workaround — adopted by WebDriver and Playwright — is this switch.
// file:// navigations don't engage paint holding, which is why local
// probes delivered while http tabs dropped, and mapping the window
// releases the hold (the mapped-window matrix delivered).
surface.electron.app.commandLine.appendSwitch('allow-pre-commit-input');
surface.app.whenReady().then(() => main()).catch((e) => { console.error(e); process.exit(1); });

async function main() {
  let m = persist.readManifest(sessionDir);
  if (!m) {
    console.error('terrarium shell: no manifest at ' + sessionDir
      + ' — run `terrarium create ' + sessionName + '`');
    surface.electron.app.exit(1); // nothing to save — hard exit skips before-quit
    return;
  }
  if (m.state === 'open' && persist.pidReallyAlive(m.pid) && m.pid !== process.pid) {
    console.error('terrarium shell: session ' + sessionName + ' already open (pid ' + m.pid + ')');
    surface.electron.app.exit(1);
    return;
  }

  surface.app.setAccessibility(true); // AX tree for the snapshot verb (integration slice)

  m.pid = process.pid;
  m.state = 'open';
  m.last_opened_at = nowIso();
  persist.writeManifest(sessionDir, m);

  // One-line argv trace per boot (2026-11-28 argv-reorder diagnosis; keep —
  // it is cheap and makes future launch-path bugs self-documenting).
  try {
    fs.appendFileSync(path.join(sessionDir, 'shell-argv.log'),
      new Date().toISOString() + ' ' + JSON.stringify(process.argv) + '\n');
  } catch {}

  const log = new EventLog(sessionDir, m.seq || 0, sessionName, os.hostname());
  log.onEmit = (seq) => {
    const cur = persist.readManifest(sessionDir);
    if (cur) { cur.seq = seq; persist.writeManifest(sessionDir, cur); }
  };

  // Window icon (KDE SSD title bar + alt-tab read the window hint, NOT the
  // desktop file — Electron's default icon shows without this). Bundled PNG
  // preferred; hicolor fallback.
  const iconCandidates = [
    path.join(__dirname, '..', 'packaging', 'icons', 'terrarium-256.png'),
    '/usr/share/icons/hicolor/256x256/apps/terrarium.png',
  ];
  const windowIcon = iconCandidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } });

  const sessionMeta = {
    label: normalizeLabel(m.label),
    scope: (typeof m.scope === 'string' && m.scope.trim()) ? m.scope.trim() : null,
    keep: !!m.keep,
  };

  const win = surface.window.create({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    autoHideMenuBar: true,
    show: false,
    icon: windowIcon,
    title: formatWindowTitle(null, { session: sessionName, ...sessionMeta }),
    webPreferences: {
      preload: path.join(__dirname, 'chrome-preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      // Issue #3: background boots minimize the window — keep SPA timers
      // (websocket heartbeats, lazy-load scroll handlers) running at full
      // rate so agent-driven ingestion sees a live DOM while minimized.
      backgroundThrottling: !backgroundOpen,
    },
  });

  // Accelerators from the USER KEYMAP (~/.config/terrarium/keymap.json —
  // rebind = edit file + restart the session shell, no rebuild; keymap.cjs
  // owns defaults/merge). Hidden menu on Linux. On real input accelerators
  // fire from the renderer-UNHANDLED callback — they do NOT intercept
  // before page input; a page-level keydown preventDefault guard eats them
  // (the held.html shield guard did exactly that on fenced tabs, issue
  // #38). The shield glue therefore dispatches allow-class keys into
  // RUNNERS itself (shieldDispatch seam below). SINGLE LOAD: the same
  // effective map feeds the fencing shield's held-tab gate through the
  // Tabs construction seam below (held-hotkeys slice) — no second
  // loadKeymap call anywhere.
  const km = keymap.loadKeymap(process.env.TERRARIUM_KEYMAP);
  for (const w of km.warnings) console.error('[terrarium] keymap: ' + w);

  const extensions = new Extensions({ surface, win, log });
  const tabs = new Tabs({
    win, surface, log, sessionName, sessionMeta, machine: os.hostname(),
    downloadsDir: path.join(sessionDir, 'downloads'),
    screenshotsDir: path.join(sessionDir, 'screenshots'), // screenshot verb (#18) default target
    ext: extensions, // tab tracking → chrome.tabs events see our tabs
    backgroundOpen,
    keymapMap: km.map, // shield gate resolves against the SAME load (held-hotkeys slice)
  });
  extensions.wireTabs(tabs);
  // best-effort loads (§11 M8 — see extensions.cjs). The catch is
  // LOAD-BEARING: a failed host init (packaging gap: the shim module
  // missing from node_modules) used to die as a silent unhandled
  // rejection — extension hosting off with zero signal (found live on
  // the 0.1.0-16 install).
  extensions.init().catch((e) => {
    console.error('[ext] host init failed: ' + (e && e.message || e));
    try { log.emit('extension_host_failed', { error: String(e && e.message || e).slice(0, 200) }); } catch {}
  });
  globalThis.__terrariumTabs = tabs; // test hook (playwright _electron smoke)
  globalThis.__terrariumWin = win;   // second-instance focus target
  globalThis.__terrariumExtensions = extensions; // test hook (extension smoke)

  // Find in page (Ctrl+F, the README-promised slice): Chromium-style
  // search over the ACTIVE tab. The bar lives in the chrome UI's toolbar
  // row (76px-chrome constraint — same swap-into-the-omnibox-slot pattern
  // as grab-note/rename); this controller owns the search state machine.
  const find = new FindController({ tabs, win });
  globalThis.__terrariumFind = find; // test hook (playwright find smoke)

  // Slice 3a control plane: the daemon connects here for dispatch + fact
  // emission (0600 unix socket, fs-perms auth — §4 spirit). Daemon-less
  // operation is unaffected: nobody connects, nothing changes.
  const bridge = new Bridge({
    socketPath: path.join(sessionDir, 'shell.sock'),
    tabs, log, sessionName, machine: os.hostname(),
    notify,
  });
  bridge.start();
  globalThis.__terrariumBridge = bridge;
  // Tab closures reach the daemon as tab_closed events: its arbiter drops
  // the mirror entry and a queued agent use resolves ("tab closed before
  // the handover") instead of hanging until bridge loss. The daemon's
  // handler existed since slice 3a — this is its missing emitter (#1).
  tabs.onTabClosed = (id) => {
    bridge.broadcast({ type: 'event', event: 'tab_closed', tab: id });
    find.onTabClosed(id); // the find target died — forget it (next activation retargets)
  };

  // Find in page (Ctrl+F): hooks feed the controller the tab-model events
  // it needs; the bar itself lives in the chrome UI's find row (renderer).
  tabs.onFoundInPage = (tabId, result) => find.onFound(tabId, result);
  tabs.onTabActivated = (id) => find.onTabActivated(id);
  tabs.onPageLoaded = (tabId) => find.onPageLoaded(tabId);

  // Opener facade relays (issue #33): window-open-born tabs postMessage /
  // focus / navigate / close their opener through the facade preload. The
  // sender's webContents is the identity — tabs.handleOpenerRelay refuses
  // anything that isn't an opener-born tab, so only those pages reach this.
  surface.ipc.on('chrome:opener-relay', (e, env) => {
    try { tabs.handleOpenerRelay(e.sender, env); } catch {}
  });

  // Opener-side window.open facade (issue #39): the shim on ANY tab returns
  // a synchronous facade and posts its token envelope here — wired exactly
  // like chrome:opener-relay above (sender webContents = the identity).
  // tabs.handleOpenerOpen token-matches the envelope to the window-open
  // birth record and links token → child tab for the child-state pushes.
  surface.ipc.on('chrome:opener-open', (e, env) => {
    try { tabs.handleOpenerOpen(e.sender, env); } catch {}
  });

  custody.attach(
    surface.session.partition('persist:main'),
    path.join(sessionDir, 'downloads'),
    log,
    // capture-time attribution: an agent-held tab downloading is an
    // agent download; open/operator tabs are the operator's. Resolved by
    // scanning tabs.views for the downloading webContents — the old
    // tabs.wcToTab map was removed by the WebFrameMain refactor (f9852cf)
    // and this resolver silently degraded to operator/null on EVERY
    // download since (issue #31, found live 2026-12-02).
    (wc) => {
      try {
        let t = null;
        for (const tab of tabs.views.values()) {
          if (tab.view && tab.view.webContents.id === wc.id) { t = tab; break; }
        }
        return {
          actor: t && tabs.controlOf(t.id) === 'agent' ? 'agent' : 'operator',
          tab: t ? t.id : null,
        };
      } catch { return { actor: 'operator', tab: null }; }
    },
    // mirror capture completion to the daemon → near-instant drain trigger
    (frame) => bridge.broadcast(frame),
    // feed the download pane's tracker (UI only — events contract unchanged);
    // a download STARTING auto-opens the pane (UX ruling 2026-12-02)
    {
      onStart: (e) => {
        tracker.begin(e);
        pane.autoOpen();
      },
      onProgress: (e) => tracker.progress(e),
      onDone: (e) => tracker.done(e),
      onFailed: (e) => tracker.failed(e),
    },
    // F2 (Chrome parity, ruled 2026-12-11): window.open-born tabs whose
    // first navigation converts to a download auto-close — Chrome tears
    // the transient tab down when the download detaches; the deny-and-
    // tabify path made it a persistent strip tab (63 empty tabs in the
    // HRP payroll batch, operator UX review). The guard lives in Tabs
    // (isTransientDownloadTab — opener-born + zero committed document);
    // custody asks and closes through these injected callbacks, same
    // seam direction as resolveCtx.
    {
      eligible: (tabId) => {
        const t = tabId != null ? tabs.views.get(tabId) : null;
        return Tabs.isTransientDownloadTab(t);
      },
      close: (tabId) => { try { tabs.close(tabId); } catch {} },
    }
  );

  // Download pane (downloads slice): shell-side visibility for captures —
  // in-flight progress, captured→scope states, same-session re-download
  // marking. Cross-session sha256 lookup lands later (API endpoint + key
  // lane). Badge rides chrome:downloads; pane is a shield-family overlay.
  const tracker = createTracker({
    sessionDir,
    scopeRef: sessionMeta.scope,
    onChanged: () => pushDownloads(),
  });
  const pane = new DownloadPane({ surface, win, log });
  // Save-page pane parity + drain trigger (P1): every save capture feeds
  // the tracker (instant rows — no begin/progress; dup marking rides the
  // tracker's capturedShas automatically) and mirrors the custody.cjs
  // broadcast frame so the near-instant drain trigger fires for saves too
  // (bridge_daemon handles download_captured unchanged). The save path has
  // NO pane auto-open (provisional ruling 2026-12-17): auto-open stays
  // will-download-only (custody onStart above); the save modal itself is
  // the operator's feedback surface.
  tabs.onSaveCaptured = (e) => {
    tracker.done(e);
    bridge.broadcast({ type: 'event', event: 'download_captured' });
  };
  // Save modal (save-page slice): same overlay family, created alongside
  // the pane; syncBounds rides the same onLayout hook (window geometry
  // changes re-center the dialog; the close contract handles dismissal).
  const saveModal = new SaveModal({ surface, win, log });
  // Test hook (playwright save-page smoke) — the ≡ menu item / Ctrl+S open
  // the modal from closures OS input can't reach, so the smoke drives
  // show()/hide() here and the real confirm IPC over the chrome page (the
  // way the find smoke drives the RUNNERS body). MUST sit after creation —
  // a TDZ reference here half-boots the shell (cli-close "seq persisted"
  // regression, found live in P5.3).
  globalThis.__terrariumSaveModal = saveModal;
  // Cert gate + auth pane (cert-gate slice): same overlay family, created
  // alongside the save modal; syncBounds rides the same onLayout hook and
  // the close contract rides the same resize/tab-switch wiring. The gate
  // shows from tabs' did-fail-load → onCertGate; the auth pane shows from
  // the app-level login handler below.
  const certGate = new CertGate({ surface, win, log, tabs });
  globalThis.__terrariumCertGate = certGate; // test hook (cert-gate smoke)
  const authPane = new AuthPane({ surface, win, log, tabs });
  globalThis.__terrariumAuthPane = authPane; // test hook (cert-gate smoke, auth legs)
  // Status bubble (status-bubble slice): Chrome-style link-target preview at
  // the bottom-left of the page area. Source = tabs' update-target-url (a
  // MAIN-PROCESS event — probed live on E45, zero page-surface cost, the
  // opener-facade preload slot stays untouched); pass-through = the relay
  // preload + sendInputEvent mirror (statusbubble.cjs header carries the
  // probe record). Gates: ACTIVE tab only; hidden on pointer-left /
  // navigation / tab-switch / window blur / agent-held (the shield owns that
  // surface). No custody/trajectory events — Chrome logs nothing for hover;
  // only status_bubble_error reaches the log (family failure hygiene).
  const statusBubble = new StatusBubble({
    surface, win, log, tabs,
    isHeldActive: () => {
      const t = tabs.active();
      return !!(t && tabs.controlOf(t.id) === 'agent');
    },
    isOverlayOpen: () => pane.visible || saveModal.visible || certGate.visible || authPane.visible,
  });
  globalThis.__terrariumStatusBubble = statusBubble; // test hook (playwright smoke)
  tabs.onTargetUrl = (tabId, url) => { if (tabId === tabs.activeId) statusBubble.targetUrl(tabId, url); };
  tabs.onNavStart = (tabId) => statusBubble.navStarted(tabId);
  tabs.onHeldChanged = (held) => statusBubble.heldChanged(held);
  win.on('blur', () => statusBubble.hide({ reason: 'blur' }));
  tabs.onLayout = () => { pane.syncBounds(); saveModal.syncBounds(); certGate.syncBounds(); authPane.syncBounds(); statusBubble.syncBounds(); };
  // Save-modal close contract (R2): window-resize and tab switch close it,
  // the way the ext popup overlay closes on resize (tabs.cjs hook) and tab
  // switch (selectTab). hide() is idempotent, so unconditional wiring is fine.
  tabs.onWindowResize = () => {
    saveModal.hide({ reason: 'resize' });
    certGate.hide({ reason: 'resize' });
    authPane.hide({ reason: 'resize' }); // its hide also cancels the unanswered login callback
  };
  const findOnTabActivated = tabs.onTabActivated; // find's retarget+re-run, wired at boot
  tabs.onTabActivated = (id) => {
    saveModal.hide({ reason: 'tab-switch' });
    certGate.hide({ reason: 'tab-switch' });
    authPane.hide({ reason: 'tab-switch' });
    statusBubble.hide({ reason: 'tab-switch' }); // Chrome parity: the bubble never survives a switch
    if (findOnTabActivated) findOnTabActivated(id);
  };
  // Cert-gate handoff (tabs did-fail-load wiring): main-frame TLS failure on
  // the ACTIVE tab → the gate over that tab, carrying the certificate-error
  // stash (tabs trusts it only when its host:port matches — certgate.certFor).
  tabs.onCertGate = (t, code, desc, url) => {
    certGate.showFor({ tabId: t.id, wc: t.view.webContents, url, code, desc, certError: t.certError });
  };
  // Grant hygiene: a disposed webContents (tab close + promoteOnscreen
  // recreate) drops its cert grants.
  tabs.onWcDisposed = (wcId) => { try { dropCertGrants(wcId); } catch {} };
  // Basic-auth pane (cert-gate slice, second wall): Electron's default
  // cancels ALL authentications — the router's `WWW-Authenticate: Basic
  // realm="NETGEAR Orbi"` challenge died there even after a cert Proceed.
  // Dispatch is pinned in authpane.cjs's header (utility/proxy → cancel,
  // active-tab server challenges → pane); the login callback rides ONLY on
  // the pane's pending record — credentials never reach events or logs.
  surface.app.on('login', (event, wc, _details, authInfo, callback) => {
    if (!AuthPane.shouldPane(wc, authInfo)) { callback(); return; }
    const tabId = tabs.idOfWc(wc);
    if (tabId == null || tabId !== tabs.activeId) { callback(); return; } // background tab: cancel (operator-only pane v1)
    event.preventDefault();
    authPane.showFor({ wcId: wc.id, tabId, authInfo, callback });
  });
  let dlPushTimer = null;
  function pushDownloads() {
    if (dlPushTimer) return; // coalesce progress bursts (~5 Hz ticks)
    dlPushTimer = setTimeout(async () => {
      dlPushTimer = null;
      const snap = tracker.snapshot();
      try { win.webContents.send('chrome:downloads', snap); } catch {}
      pane.push(snap);
      // dev/verify: post-download captures — pane rows + toolbar badge on
      // disk for headless inspection (TERRARIUM_PANE_DEBUG=1 only; decoupled
      // from AUTO_OPEN so the auto-close rule can be observed cleanly)
      if (process.env.TERRARIUM_PANE_DEBUG === '1' && pane.view && pane.visible) {
        try {
          const p = await pane.view.webContents.capturePage();
          fs.writeFileSync(path.join(sessionDir, 'pane-debug.png'), p.toPNG());
          const c = await win.webContents.capturePage();
          fs.writeFileSync(path.join(sessionDir, 'chrome-debug.png'), c.toPNG());
          const dom = await win.webContents.executeJavaScript(
            '(document.getElementById("downloads")||{}).className + "|" + ((document.getElementById("dl-badge")||{}).textContent || "")', true);
          // strip DOM truth (the capturePage frame can lag the renderer on
          // minimized windows — computed width is the honest signal)
          let stripDom = null;
          try {
            stripDom = await pane.view.webContents.executeJavaScript(
              '(() => { const b = document.getElementById("dlbar"); const f = b.firstElementChild;'
              + ' return b.hidden + "|" + f.style.width + "|" + getComputedStyle(f).width; })()', true);
          } catch {}
          log.emit('pane_debug', { badgeDom: String(dom), stripDom: String(stripDom) });
        } catch (e) { log.emit('pane_error', { where: 'capture', message: String(e) }); }
      }
    }, 120);
  }
  pushDownloads();
  // Renderer errors are facts too: the chrome UI and the pane renderer die
  // silently otherwise (found live 2026-12-02 — the lookover operator saw
  // a dead ⤓ button; without this the cause is unobservable).
  try {
    win.webContents.on('console-message', (_e, level, message, line, source) => {
      if (level >= 3) { // error
        try { log.emit('renderer_console', { surface: 'chrome', message: String(message).slice(0, 300), source: String(source).slice(0, 120), line }); } catch {}
      }
    });
  } catch {}
  // dev/verify hook: open the pane at boot (TERRARIUM_PANE_AUTO_OPEN=1)
  // and dump offscreen captures + a preload-API probe into the session dir,
  // so pane rendering is verifiable without a human at the window.
  if (process.env.TERRARIUM_PANE_AUTO_OPEN === '1') {
    setTimeout(async () => {
      pane.show();
      try {
        setTimeout(async () => {
          try {
            const img = await pane.view.webContents.capturePage();
            fs.writeFileSync(path.join(sessionDir, 'pane-debug.png'), img.toPNG());
          } catch (e) { log.emit('pane_error', { where: 'capture', message: String(e) }); }
          try {
            const c = await win.webContents.capturePage();
            fs.writeFileSync(path.join(sessionDir, 'chrome-debug.png'), c.toPNG());
          } catch (e) { log.emit('pane_error', { where: 'chrome-capture', message: String(e) }); }
          // mid-countdown capture: the strip depletes over ~3s; grab it
          // halfway so headless verification sees the bar mid-depletion
          setTimeout(async () => {
            try {
              if (pane.visible && pane.view) {
                const m = await pane.view.webContents.capturePage();
                fs.writeFileSync(path.join(sessionDir, 'pane-debug2.png'), m.toPNG());
              }
            } catch (e) { log.emit('pane_error', { where: 'capture2', message: String(e) }); }
          }, 1500);
          try {
            const api = await win.webContents.executeJavaScript(
              'typeof window.terrarium !== "undefined" ? typeof window.terrarium.downloads : "no-terrarium"', true);
            log.emit('pane_debug', { downloadsApi: String(api) });
          } catch (e) { log.emit('pane_error', { where: 'probe', message: String(e) }); }
        }, 800);
      } catch (e) { log.emit('pane_error', { where: 'autoopen', message: String(e) }); }
    }, 1200);
  }

  // Issue #3 Rank 1 (research 2026-12-01): background boots never map the
  // window — the Tray (SNI) icon IS the presence signal and the one-click
  // reveal (Plasma system tray). Linux SNI requires a context menu set
  // immediately after creation. A hidden window has no taskbar entry, so
  // the tray is the ONLY presence signal for an unmapped session.
  let bgTray = null;
  if (backgroundOpen) {
    const trayIcon = path.join(__dirname, '..', 'packaging', 'icons', 'terrarium-256.png');
    const displayIdent = sessionMeta.label || sessionName;
    try {
      bgTray = surface.tray.create({
        iconPath: fs.existsSync(trayIcon) ? trayIcon : undefined,
        tooltip: 'Terrarium session ' + displayIdent + ' (background)',
        menuTemplate: [
          { label: 'Show ' + displayIdent, click: () => reveal(globalThis.__terrariumWin) },
          { type: 'separator' },
          { label: 'Quit shell', click: () => surface.app.quit() },
        ],
        onClick: () => reveal(globalThis.__terrariumWin),
      });
      log.emit('tray_attached', { background: true });
    } catch (e) { console.error('[tray] ' + e.message); }
  }

  // Restore the dehydrated tabs AND honor an incoming URL — a link click
  // must never be swallowed by the restore branch (found live 2026-11-28:
  // a non-empty manifest.tabs made `xdg-open <url>` restore instead of
  // navigate). Incoming URL opens last → it is the active tab.
  const url = startUrl || process.env.TERRARIUM_START_URL || null;
  if (Array.isArray(m.tabs) && m.tabs.length) {
    for (const t of m.tabs) tabs.create(null, t);
  }
  if (url) tabs.create(url);
  // A fresh session (no dehydrated tabs, no incoming URL) must not open an
  // empty window — begin's whole point is a ready-to-use browser (found
  // live 2026-11-29: begin → tabs [] — the operator gets a blank strip).
  if (!tabs.views.size) tabs.create(null);
  log.emit('session_opened', { pid: process.pid });

  win.once('ready-to-show', () => reveal(win, !backgroundOpen));
  win.loadFile(path.join(__dirname, 'chrome', 'index.html'));
  // The initial tabs.push() may fire before the renderer finished loading
  // (send-before-subscribe race) — re-push once the chrome UI is live.
  win.webContents.on('did-finish-load', () => tabs.push());
  // Omnibox / chrome-UI focus handoff: the RENDERER's omni.focus() only
  // matters if the chrome webContents holds VIEW focus — after opening a
  // tab, focus sits in the page's WebContentsView and the hotkey looked
  // dead (in-document focus moved, keystrokes kept flowing to the page;
  // operator report 2026-11-30). Focus the chrome view from MAIN first,
  // then hand off in-document. Grab-note reuses it for the same reason.
  const focusChromeView = () => { try { win.webContents.focus(); } catch {} };
  const focusOmni = () => { focusChromeView(); try { win.webContents.send('chrome:focus-omni'); } catch {} };

  // Single-writer live manifest metadata update (label / keep). Reads the
  // latest manifest on disk so concurrent seq updates are preserved.
  const updateManifestMeta = (patch) => {
    const cur = persist.readManifest(sessionDir) || m;
    if ('label' in patch) {
      const next = normalizeLabel(patch.label);
      cur.label = next;
      sessionMeta.label = next;
    }
    if ('keep' in patch) {
      const nextKeep = !!patch.keep;
      cur.keep = nextKeep ? true : null;
      sessionMeta.keep = nextKeep;
    }
    persist.writeManifest(sessionDir, cur);
    tabs.setSessionMeta(sessionMeta);
    if (bgTray) {
      const displayIdent = sessionMeta.label || sessionName;
      try { bgTray.setToolTip('Terrarium session ' + displayIdent + ' (background)'); } catch {}
    }
    return { ...sessionMeta };
  };

  // Single-sourced detached CLI launch for session creation from inside the
  // shell (Ctrl+N, Session Pill menu). Passes --root so non-default roots
  // (e.g. scratch/test runs) stay isolated.
  const spawnCliDetached = (cliArgs, via) => {
    try {
      const cli = path.join(__dirname, '..', 'bin', 'terrarium.js');
      spawn(process.execPath, [cli, ...cliArgs, '--root', root], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        cwd: path.join(__dirname, '..'),
      }).unref();
      log.emit('session_spawn_requested', { actor: 'operator', via });
    } catch (e) {
      console.error('[terrarium] cli spawn failed:', e && e.message);
    }
  };

  const openRenamePrompt = () => {
    // Defer slightly past native Menu.popup dismissal so Wayland/KWin
    // returns window focus before the chrome view claims keyboard input.
    setTimeout(() => {
      focusChromeView();
      try { win.webContents.send('chrome:rename-session', { label: sessionMeta.label || '' }); } catch {}
    }, 30);
  };

  // Save-page slice: the modal is the single save surface — Ctrl+S (RUNNERS)
  // and the ≡ menu item both land here. Prefill comes from the planner
  // (title-or-host + timestamp sanitize, default mode mhtml — the
  // default-selected radio).
  const activeTabCtx = () => {
    const t = tabs.active();
    let url = null;
    if (t) { try { url = t.view.webContents.getURL(); } catch {} }
    return { title: t ? t.title : null, url };
  };
  const openSaveModal = () => {
    const ctx = activeTabCtx();
    saveModal.show({ name: planner.planName(ctx.title, ctx.url, 'mhtml') });
  };

  surface.ipc.handle('chrome:invoke', (_e, action, args) => {
    if (action === 'open_session_menu') {
      const spec = buildSessionMenuSpec(
        { session: sessionName, ...sessionMeta },
        tabs.views.size
      );
      const handlers = {
        rename_session: () => openRenamePrompt(),
        toggle_keep: () => {
          const updated = updateManifestMeta({ keep: !sessionMeta.keep });
          log.emit('session_keep_changed', { keep: updated.keep, actor: 'operator' });
        },
        copy_id: () => { try { surface.clipboard.writeText(sessionName); } catch {} },
        load_session: () => spawnCliDetached(['sessions'], 'session_menu'),
        new_session: () => spawnCliDetached(['begin'], 'session_menu'),
        new_scoped_session: () => spawnCliDetached(['begin', '--pick-scope'], 'session_menu'),
        dehydrate: () => surface.app.quit(),
      };
      const template = spec.map((item) => {
        if (item.type === 'separator' || item.enabled === false) return item;
        const click = handlers[item.id];
        return click ? { ...item, click } : item;
      });
      surface.menu.popup(surface.menu.build(template), win, args);
      return { ok: true };
    }
    if (action === 'open_page_menu') {
      // ≡ page menu (save-page slice): session-pill-menu shape — pure spec
      // (keymap.buildPageMenuSpec) + handlers bound by id, anchored popup at
      // the ≡ button (args carries the rect from the renderer). One item
      // ships today; the spec list admits future page actions.
      const spec = keymap.buildPageMenuSpec(km.map.save_page);
      const handlers = { save_page: () => openSaveModal() };
      const template = spec.map((item) => {
        if (item.type === 'separator' || item.enabled === false) return item;
        const click = handlers[item.id];
        return click ? { ...item, click } : item;
      });
      surface.menu.popup(surface.menu.build(template), win, args);
      return { ok: true };
    }
    if (action === 'save_modal_confirm') {
      // Modal Save (R2 returns {name, mode}): the renderer sends raw radio
      // state; mode is computed from the pinned decision table. A cleared
      // name field replans from the active tab. P1: tabs.savePage is the
      // three-mode custody orchestration (async — see tabs.cjs). A
      // rejection is the operator's error surface here (save_modal_error —
      // UI failures are facts; the modal shows the state via the diag
      // event); the save_page_failed log event rides tabs.savePage itself.
      const a = args || {};
      const mode = SaveModal.modeFor({ bundle: !!a.bundle, assets: !!a.assets });
      saveModal.hide({ reason: 'save' });
      const typed = typeof a.name === 'string' ? a.name.trim() : '';
      const ctx = activeTabCtx();
      const name = typed ? planner.ensureExt(typed, mode)
        : planner.planName(ctx.title, ctx.url, mode);
      tabs.savePage({ name, mode }).catch((e) => {
        try {
          log.emit('save_modal_error', { where: 'confirm', message: String((e && e.message) || e).slice(0, 200) });
        } catch {}
      });
      return { ok: true };
    }
    if (action === 'save_modal_cancel') {
      saveModal.hide({ reason: 'cancel' });
      return { ok: true };
    }
    // Cert gate buttons (cert-gate slice): same seam family as
    // save_modal_confirm/cancel — certgate-preload.cjs invokes, the gate
    // class decides. Proceed is THE only grant path (grant → hide →
    // loadURL, CertGate.proceed); Go back closes without a grant.
    if (action === 'cert_gate_proceed') {
      certGate.proceed();
      return { ok: true };
    }
    if (action === 'cert_gate_dismiss') {
      certGate.dismiss();
      return { ok: true };
    }
    // Auth pane buttons (second wall): the typed credentials ride the args
    // (the input path — exactly what the pane's form submits) straight into
    // the held login callback; they never reach events or logs.
    if (action === 'auth_pane_signin') {
      const a = args || {};
      authPane.signin(a.username, a.password);
      return { ok: true };
    }
    if (action === 'auth_pane_cancel') {
      authPane.cancel();
      return { ok: true };
    }
    if (action === 'rename_session') {
      const updated = updateManifestMeta({ label: args && args.label });
      log.emit('session_labeled', { label: updated.label, actor: 'operator' });
      return { ok: true, label: updated.label };
    }
    // Download pane (downloads slice): toolbar toggle + pane's close button.
    if (action === 'toggle_downloads') {
      pane.toggle();
      if (pane.visible) pane.push(tracker.snapshot());
      return { ok: true, visible: pane.visible };
    }
    if (action === 'hide_downloads') {
      pane.hide();
      return { ok: true };
    }
    if (action === 'toggle_keep') {
      const next = (args && typeof args.keep === 'boolean') ? args.keep : !sessionMeta.keep;
      const updated = updateManifestMeta({ keep: next });
      log.emit('session_keep_changed', { keep: updated.keep, actor: 'operator' });
      return { ok: true, keep: updated.keep };
    }
    // Operator control verbs from the tab UI (use 📌/⬅ · release): the
    // shell applies them locally (state authority + single writer) and
    // broadcasts control_changed so the daemon's arbiter mirror syncs.
    // use_tab takes effect IMMEDIATELY; the grab note is typed afterwards
    // (use_note) and lands in the custody log + the agent's tabs view.
    if (action === 'use_tab') {
      const res = bridge.operatorControl(args.id, 'use', undefined);
      // The take-over settles FIRST (setControl → syncShield restores page
      // focus when a fence lifts) — opening the note prompt from the
      // renderer's click handler races that focus handoff and the field
      // blurs itself closed in the same frame (found live 2026-11-30 via
      // the operator's screencast: the prompt flashed and vanished). The
      // main process opens it only after the flip, so nothing steals
      // focus back from it.
      // The note prompt only has a recipient when the take-over PREEMPTED
      // an agent — acquiring an open tab has nobody to address, so no
      // "reason → agent" field (operator report 2026-11-30: it appeared
      // even on plain open-tab use).
      if (res.outcome === 'preempt') {
        try { focusChromeView(); win.webContents.send('chrome:grab-note', args.id); } catch {}
      }
      return res;
    }
    if (action === 'release_tab') {
      return bridge.operatorControl(args.id, 'release', undefined);
    }
    if (action === 'use_note') {
      return bridge.noteReason(args.id, String(args.reason || '').trim());
    }
    // Strip drag (tab-reorder slice): the renderer sends the dragged tab's
    // id + the slot index it should land on; main-side clamps and applies to
    // the views Map, then push() re-renders the strip (the renderer drag is
    // designed to survive pushes). Operator chrome — NEVER gated on control
    // state: the strip is unfenced, and moving a held tab in the strip is
    // the operator's sovereignty (content input stays fenced independently).
    if (action === 'reorder_tab') {
      tabs.moveTabTo(args && args.id, args && args.index);
      return { ok: true };
    }
    // Find-in-page actions (chrome renderer find row): query / next /
    // prev / close. Routed before the tabs.handle fallthrough.
    if (action === 'find_query' || action === 'find_next' || action === 'find_close') {
      return find.handle(action, args || {});
    }
    if (action === 'new_tab' && !(args && args.url)) {
      // Operator-initiated BLANK new tab (+ button / ipc path): focus the
      // omnibox with everything selected, Chromium-style — typing replaces
      // the stale URL (URL-carrying opens and agent new_tab never steal
      // focus; they don't ride this ipc action).
      const r = tabs.handle(action, args || {});
      focusOmni();
      return r;
    }
    // Omnibox gate (held-hotkeys slice, flagged for operator lookover):
    // the omnibox targets the ACTIVE tab, and the strip/toolbar is NOT
    // fenced — without this the operator could focus the omnibox with the
    // mouse on an agent-held tab and steer the agent's tab, incoherent
    // with focus_omnibox being blocked on the same state. Refused at the
    // OPERATOR-initiated seam (chrome:invoke), not inside tabs.navigate:
    // the agent's own bridge navigate keeps its own gate and may still
    // steer its held tab.
    if (action === 'navigate') {
      const t = tabs.active();
      if (t && tabs.controlOf(t.id) === 'agent') {
        tabs.pushHotkeyBlocked({ action: 'navigate', label: 'Navigation', binding: null });
        return { ok: false, blocked: 'agent-held' };
      }
    }
    return tabs.handle(action, args || {});
  });

  // RUNNERS: action → main-process handler for the hidden command menu,
  // built from the USER KEYMAP loaded at boot. (Accelerators do NOT
  // intercept before page input — they fire from the renderer-UNHANDLED
  // callback; see the shieldDispatch seam below.)
  const RUNNERS = {
    back: () => tabs.back(),
    forward: () => tabs.forward(),
    reload: () => tabs.reload(),
    hard_reload: () => tabs.hardReload(),
    new_tab: () => {
      // Ctrl+T: blank tab + Chromium-style omnibox focus (see the ipc
      // new_tab branch for the rationale)
      tabs.create(null);
      focusOmni();
    },
    // Chrome's Ctrl+N = new window; session-per-task translates that to a
    // whole NEW SESSION. Spawns the CLI's begin (auto-name + manifest +
    // open) as a detached process — the same code path as the desktop
    // action, so naming/stamping stays single-sourced. ELECTRON_RUN_AS_NODE
    // runs the electron binary as plain node for the CLI script.
    new_session: () => spawnCliDetached(['begin'], 'ctrl_n'),
    switch_session: () => spawnCliDetached(['sessions'], 'ctrl_shift_o'),
    close_tab: () => tabs.closeActive(),
    reopen_closed: () => tabs.reopenLastClosed(),
    next_tab: () => tabs.cycle(1),
    prev_tab: () => tabs.cycle(-1),
    // Tab reorder (tab-reorder slice): strip management, view-level —
    // Map-reorder only (tabs.cjs seam), active id untouched.
    move_tab_left: () => tabs.moveActive(-1),
    move_tab_right: () => tabs.moveActive(+1),
    focus_omnibox: () => focusOmni(),
    find: () => {
      // Ctrl+F: the chrome view must hold VIEW focus for the find input to
      // take keystrokes (same handoff as focusOmni — after page activity
      // focus sits in the page's WebContentsView and the hotkey field
      // would look dead), then the renderer opens the row.
      focusChromeView();
      find.open();
    },
    devtools: () => tabs.devTools(),
    devtools_console: () => tabs.devTools(), // detached — console reachable from there
    inspect_element: () => tabs.inspectElement(),
    last_tab: () => tabs.jumpLast(),
    zoom_in: () => tabs.zoomIn(),
    zoom_out: () => tabs.zoomOut(),
    zoom_reset: () => tabs.zoomReset(),
    fullscreen: () => { try { win.setFullScreen(!win.isFullScreen()); } catch {} },
    print: () => tabs.print(),
    // Save-page slice: Ctrl+S opens the save modal (R1) — the instant-save
    // path is gone; only the modal's Save reaches tabs.savePage (P0
    // scaffold, replaced by the P1 orchestration).
    save_page: () => openSaveModal(),
  };
  for (let i = 1; i <= 8; i++) RUNNERS['tab_' + i] = () => tabs.jumpToIndex(i);

  // Shield dispatch seam (issue #38 fix, Option A — operator-ruled
  // 2026-12-30): the shield glue preventDefaults allow-class keyDowns and
  // invokes the action's runner HERE — the same handler the hidden menu's
  // click would run. Before this seam the glue could only "pass" the key
  // toward the accelerator path, which held.html's DOM guard eats (Linux
  // accelerators fire from the renderer-unhandled callback), so every
  // allow hotkey was silently dead on a fenced tab. Defensive lookup: an
  // action with no runner stays a consumed dead key, never a wrong
  // handler. This also closes the shield-mount race by construction:
  // dispatch works from shield-mount time, before held.html loads.
  tabs.shieldDispatch = (action) => {
    const run = RUNNERS[action];
    if (run) run();
  };

  // Hidden menu build: keymap actions + manifest-declared extension
  // commands (extension toolbar slice, M8 — suggested_key only, no
  // rebinding UI). Rebuilt once when extension loads settle (init()'s load
  // loop is async; onLoaded fires after it), so commands appearing mid-boot
  // still land. id-less extension items rebuild cleanly by full replace.
  const rebuildCommandMenu = () => {
    const submenu = [];
    for (const item of keymap.buildMenuSpec(km.map)) {
      if (item.type === 'separator') { submenu.push({ type: 'separator' }); continue; }
      const run = RUNNERS[item.action];
      if (!run) continue; // defensive: spec references an action with no runner
      submenu.push({ label: item.label, accelerator: item.accelerators[0], id: item.id, click: run });
    }
    for (const item of extensions.commandMenuItems()) {
      submenu.push({
        label: item.label,
        accelerator: item.accelerator,
        click: () => { extensions.dispatchCommand(item.extensionId, item.name, win); },
      });
    }
    surface.menu.set(surface.menu.build([{ label: 'Commands', submenu }]));
  };
  rebuildCommandMenu();
  extensions.onLoaded = rebuildCommandMenu;

  const saveAndQuit = () => {
    if (saved) return;
    saved = true;
    console.error('[terrarium] closing — saving manifest');
    try {
      tabs.flushAll();
      const cur = persist.readManifest(sessionDir) || m;
      cur.tabs = tabs.serialize();
      cur.state = 'dehydrated';
      cur.pid = null;
      cur.seq = log.seq;
      cur.last_closed_at = nowIso();
      persist.writeManifest(sessionDir, cur);
    } catch (e) {
      console.error('[terrarium] manifest save failed:', e && e.message);
    }
    try {
      persist.purgeCaches(surface.app.userDataPath());
    } catch (e) {
      console.error('[terrarium] cache purge failed:', e && e.message);
    }
    log.close();
    // Everything is persisted (manifest, events, custody) — teardown
    // ceremony cannot affect state safety, so quit deterministically.
    // (Chromium close/restore classification is not a thing here: we own
    // the session model, RFC-013 §10.) A hang after save was observed
    // under attached debug clients; exit(0) removes the whole class.
    surface.electron.app.exit(0);
  };

  surface.app.on('before-quit', saveAndQuit);
  surface.app.on('window-all-closed', () => surface.app.quit());
  process.on('SIGTERM', () => surface.app.quit());
  process.on('SIGINT', () => surface.app.quit());
}
