'use strict';
// Terrarium — the memogarden-sessions Electron session shell.
// Slice 1: the browser + custody + trajectory + fact-proposal output.
// No daemon, no Core: the memogarden items this session WOULD create are
// rendered by `terrarium items <name>` (src/items.cjs) for evaluation.
// One shell process per session; userData = <session>/profile (so the
// profile dir IS the dehydrated state, and single-flight is one pid check).
const fs = require('fs');
const os = require('os');
const path = require('path');
const surface = require('./adapter/surface.cjs');
const { EventLog, nowIso } = require('./events.cjs');
const custody = require('./custody.cjs');
const persist = require('./persist.cjs');
const { Tabs } = require('./tabs.cjs');
const { Bridge } = require('./bridge.cjs');

function flag(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

const sessionName = flag('--mg-session');
const root = flag('--mg-root');
// Chromium may reorder the spawned command line (switches first, positional
// values moved to the tail) before/around Node's argv capture — observed
// live 2026-11-28 (a klauncher link-click landed "New tab" instead of the
// URL). '--mg-url' adjacency is not trustworthy: extract by scheme shape.
const startUrl = (() => {
  const schemeArg = (a) => typeof a === 'string' && /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(a);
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
  const i = argv.indexOf('--mg-url');
  if (i >= 0 && argv[i + 1] && /^https?:\/\//.test(argv[i + 1])) return argv[i + 1];
  return argv.find((a) => /^https?:\/\//.test(a)) || null;
}
function reveal(win) {
  // Browser best practice for link activation: always REQUEST focus.
  // The compositor decides (KWin focus-stealing prevention + xdg-activation
  // tokens): honored → raise; denied → the window is marked
  // demands-attention and the taskbar flashes. Either way there is a
  // visible signal — never a silent background tab.
  try { win.show(); win.focus(); } catch {}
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

let saved = false;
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

  const win = surface.window.create({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    autoHideMenuBar: true,
    show: false,
    title: 'Terrarium (' + sessionName + ')',
    webPreferences: {
      preload: path.join(__dirname, 'chrome-preload.cjs'),
      sandbox: true,
      contextIsolation: true,
    },
  });

  const tabs = new Tabs({ win, surface, log, sessionName, machine: os.hostname() });
  globalThis.__terrariumTabs = tabs; // test hook (playwright _electron smoke)
  globalThis.__terrariumWin = win;   // second-instance focus target

  // Slice 3a control plane: the daemon connects here for dispatch + fact
  // emission (0600 unix socket, fs-perms auth — §4 spirit). Daemon-less
  // operation is unaffected: nobody connects, nothing changes.
  const bridge = new Bridge({
    socketPath: path.join(sessionDir, 'shell.sock'),
    tabs, log, sessionName, machine: os.hostname(),
  });
  bridge.start();
  globalThis.__terrariumBridge = bridge;

  custody.attach(
    surface.session.partition('persist:main'),
    path.join(sessionDir, 'downloads'),
    log,
    'operator'
  );

  // Extensions: best-effort load from the harvested dir. electron-chrome-
  // extensions polyfills land with the integration slice (M8 gate).
  const extDir = process.env.MEMOGARDEN_EXTENSIONS_DIR
    || path.join(surface.app.homePath(), '.local', 'share', 'memogarden', 'extensions');
  try {
    if (fs.existsSync(extDir)) {
      const ses = surface.session.partition('persist:main');
      for (const name of fs.readdirSync(extDir).sort()) {
        const p = path.join(extDir, name);
        if (fs.statSync(p).isDirectory()) {
          // session.loadExtension deprecated (E45) in favor of
          // session.extensions.loadExtension — feature-detect, both here only.
          const load = (ses.extensions && ses.extensions.loadExtension)
            ? (q) => ses.extensions.loadExtension(q)
            : (q) => ses.loadExtension(q);
          load(p)
            .then((x) => console.log('[ext] loaded ' + x.name))
            .catch((e) => console.error('[ext] ' + name + ': ' + e.message));
        }
      }
    }
  } catch {}

  // Restore the dehydrated tabs AND honor an incoming URL — a link click
  // must never be swallowed by the restore branch (found live 2026-11-28:
  // a non-empty manifest.tabs made `xdg-open <url>` restore instead of
  // navigate). Incoming URL opens last → it is the active tab.
  const url = startUrl || process.env.TERRARIUM_START_URL || null;
  if (Array.isArray(m.tabs) && m.tabs.length) {
    for (const t of m.tabs) tabs.create(null, t);
  }
  if (url) tabs.create(url);
  log.emit('session_opened', { pid: process.pid });

  win.once('ready-to-show', () => reveal(win));
  win.loadFile(path.join(__dirname, 'chrome', 'index.html'));
  // The initial tabs.push() may fire before the renderer finished loading
  // (send-before-subscribe race) — re-push once the chrome UI is live.
  win.webContents.on('did-finish-load', () => tabs.push());
  surface.ipc.handle('chrome:invoke', (_e, action, args) => {
    // Operator control verbs from the tab UI (grant ✓ / commandeer): the
    // shell applies them locally (state authority + single writer) and
    // broadcasts control_changed so the daemon's arbiter mirror syncs.
    if (action === 'grant_tab') {
      return bridge.operatorControl(args.id, 'grant', args.reason);
    }
    if (action === 'commandeer_tab') {
      return bridge.operatorControl(args.id, 'commandeer', args.reason || 'operator took back');
    }
    return tabs.handle(action, args || {});
  });

  // Accelerators — Chromium-standard keymap (menu auto-hidden on Linux;
  // accelerators still fire, and intercept before page input, exactly the
  // browser-layer precedence Chromium itself uses).
  const focusOmni = () => { try { win.webContents.send('chrome:focus-omni'); } catch {} };
  const gotoTab = (n) => tabs.jumpToIndex(n);
  surface.menu.set(surface.menu.build([
    {
      label: 'History',
      submenu: [
        { label: 'Back', accelerator: 'Alt+Left', click: () => tabs.back() },
        { label: 'Forward', accelerator: 'Alt+Right', click: () => tabs.forward() },
        { type: 'separator' },
        { label: 'Reload', accelerator: 'F5', click: () => tabs.reload() },
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => tabs.reload() },
        { label: 'Hard reload', accelerator: 'CmdOrCtrl+Shift+R', click: () => tabs.hardReload() },
        { label: 'Hard reload', accelerator: 'CmdOrCtrl+F5', click: () => tabs.hardReload() },
      ],
    },
    {
      label: 'Tabs',
      submenu: [
        { label: 'New tab', accelerator: 'CmdOrCtrl+T', click: () => tabs.create(null) },
        { label: 'Close tab', accelerator: 'CmdOrCtrl+W', click: () => tabs.closeActive() },
        { label: 'Reopen closed tab', accelerator: 'CmdOrCtrl+Shift+T', click: () => tabs.reopenLastClosed() },
        { type: 'separator' },
        { label: 'Next tab', accelerator: 'Control+Tab', click: () => tabs.cycle(1) },
        { label: 'Next tab', accelerator: 'Ctrl+PageDown', click: () => tabs.cycle(1) },
        { label: 'Previous tab', accelerator: 'Control+Shift+Tab', click: () => tabs.cycle(-1) },
        { label: 'Previous tab', accelerator: 'Ctrl+PageUp', click: () => tabs.cycle(-1) },
        { type: 'separator' },
        ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
          label: 'Go to tab ' + n, accelerator: 'CmdOrCtrl+' + n, click: () => gotoTab(n),
        })),
        { label: 'Go to last tab', accelerator: 'CmdOrCtrl+9', click: () => tabs.jumpLast() },
        { type: 'separator' },
        { label: 'Focus omnibox', accelerator: 'CmdOrCtrl+L', click: focusOmni },
        { label: 'Focus omnibox', accelerator: 'F6', click: focusOmni },
        { label: 'Focus omnibox', accelerator: 'Alt+D', click: focusOmni },
        { type: 'separator' },
        { label: 'Page DevTools', accelerator: 'F12', click: () => tabs.devTools() },
        { label: 'Page DevTools', accelerator: 'CmdOrCtrl+Shift+I', click: () => tabs.devTools() },
      ],
    },
  ]));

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
