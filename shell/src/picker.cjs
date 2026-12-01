'use strict';
// Scope picker — a standalone Electron entry (spawned by the CLI's
// `begin --pick-scope`, wired to the "Begin New Scoped Session" desktop
// action). Chrome's pick-a-profile dialog, translated: the operator picks
// a scope (configured card, free text, or no-scope); the choice is written
// atomically to --out and the process exits 0. Window closed or Esc
// without a choice → exit 1 (cancel). Electron is required ONLY through
// the seam (adapter/surface.cjs) — the seam test scans this file.
const fs = require('fs');
const path = require('path');

const surface = require('./adapter/surface.cjs');
const { loadScopes, MAX_SCOPE_LEN } = require('./scopes.cjs');
const { normalizeLabel } = require('./session-meta.cjs');

// --out <file> is the only required argument; --class=terrarium-picker is a
// Chromium switch the binary consumes itself (separate WM_CLASS from browser
// windows so KWin rules targeting `terrarium` — e.g. minimize-on-birth for
// background sessions — never hide standalone picker dialogs).
const argv = process.argv.slice(2);
const outIdx = argv.indexOf('--out');
const OUT = outIdx >= 0 ? argv[outIdx + 1] : null;
if (!OUT) {
  console.error('terrarium picker: --out <choice-file> is required');
  process.exit(2);
}

// Atomic choice write (the persist.cjs tmp+rename idiom, local to this
// entry because persist.cjs is manifest-shaped).
function writeChoice(obj) {
  const tmp = OUT + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, OUT);
}

let chosen = false;

function finish(code) {
  chosen = true; // a pending window-all-closed must not re-exit
  try { surface.app.exit(code); } catch { process.exit(code); }
}

surface.ipc.handle('picker:choose', (_e, payload) => {
  // Accept both { scope, label } (current) and bare string/null (legacy).
  const rawScope = (payload && typeof payload === 'object') ? payload.scope : payload;
  const rawLabel = (payload && typeof payload === 'object') ? payload.label : null;
  const s = typeof rawScope === 'string' ? rawScope.trim().slice(0, MAX_SCOPE_LEN) : null;
  const label = normalizeLabel(rawLabel);
  writeChoice({ scope: s || null, label });
  finish(0);
});

surface.ipc.handle('picker:cancel', () => finish(1));

surface.app.whenReady().then(() => {
  const iconCandidates = [
    path.join(__dirname, '..', 'packaging', 'icons', 'terrarium-256.png'),
    '/usr/share/icons/hicolor/256x256/apps/terrarium.png',
  ];
  const windowIcon = iconCandidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
  const win = surface.window.create({
    width: 420,
    height: 600,
    autoHideMenuBar: true,
    show: false,
    title: 'Terrarium — Begin New Session',
    icon: windowIcon,
    webPreferences: {
      preload: path.join(__dirname, 'chrome', 'picker-preload.cjs'),
      sandbox: true,
      contextIsolation: true,
    },
  });
  // Same icon-resolution comment as main.cjs: KDE SSD + alt-tab read the
  // window hint, not the desktop file — pass the switch too.
  const scopes = loadScopes();
  for (const w of scopes.warnings) console.error('[terrarium] scopes: ' + w);
  // loadFile's `query` object form (the held.html ?reason= idiom) — a raw
  // `search` string with a leading '?' breaks the file URL silently.
  win.loadFile(path.join(__dirname, 'chrome', 'picker.html'),
    { query: { scopes: JSON.stringify(scopes.scopes) } });
  // Loud failure: the CLI surfaces the picker's stderr on a bad exit — a
  // page that never loads would otherwise hide forever (show waits for
  // ready-to-show), which is exactly the silent failure this file exists
  // to avoid.
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('picker page failed to load: ' + code + ' ' + desc + ' ' + url);
    process.exit(2);
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { if (!chosen) process.exit(1); });
});

surface.app.on('window-all-closed', () => {
  // No choice on disk and every window gone = the operator cancelled.
  if (!chosen) process.exit(1);
});
