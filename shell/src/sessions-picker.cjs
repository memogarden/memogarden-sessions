'use strict';
// Standalone Session Manager window (spawned by `terrarium sessions` /
// `terrarium pick`, the taskbar "Load Session" desktop action, Ctrl+Shift+O,
// and the Session Pill menu). Launched with --class=terrarium-picker so KWin
// rules targeting `terrarium` never hide it. Electron is required ONLY
// through the seam (adapter/surface.cjs) — seam.test.mjs scans this file.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const surface = require('./adapter/surface.cjs');
const { readManifest, writeManifest, pidReallyAlive } = require('./persist.cjs');
const { normalizeLabel } = require('./session-meta.cjs');
const { listSessions } = require('./sessions-catalog.cjs');

const argv = process.argv.slice(2);
const rootIdx = argv.indexOf('--root');
const ROOT = (rootIdx >= 0 && argv[rootIdx + 1])
  || process.env.MEMOGARDEN_SESSIONS_ROOT
  || path.join(os.homedir(), '.local', 'share', 'memogarden', 'sessions');
const CLI = path.join(__dirname, '..', 'bin', 'terrarium.js');
const SHELL_DIR = path.join(__dirname, '..');

function validName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9._-]+$/.test(name);
}

function finish(code) {
  try { surface.app.exit(code); } catch { process.exit(code); }
}

function spawnCliDetached(cliArgs) {
  const child = spawn(process.execPath, [CLI, ...cliArgs, '--root', ROOT], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    cwd: SHELL_DIR,
  });
  child.unref();
}

function runCliAsync(cliArgs) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...cliArgs, '--root', ROOT], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      cwd: SHELL_DIR,
      encoding: 'utf8',
      timeout: 20000,
    }, (err, stdout, stderr) => {
      if (!err) return resolve({ ok: true, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() });
      const msg = (stderr || err.message || 'command failed').trim().replace(/^terrarium:\s*/i, '');
      resolve({ ok: false, error: msg, stdout: (stdout || '').trim() });
    });
  });
}

surface.ipc.handle('mgr:list', () => ({
  root: ROOT,
  sessions: listSessions(ROOT),
}));

surface.ipc.handle('mgr:open', (_e, args) => {
  const name = args && args.name;
  if (!validName(name)) return { ok: false, error: 'invalid session name' };
  spawnCliDetached(['open', name]);
  finish(0);
  return { ok: true };
});

surface.ipc.handle('mgr:new', (_e, args) => {
  const scoped = !!(args && args.scoped);
  spawnCliDetached(scoped ? ['begin', '--pick-scope'] : ['begin']);
  finish(0);
  return { ok: true };
});

surface.ipc.handle('mgr:rename', (_e, args) => {
  const name = args && args.name;
  if (!validName(name)) return { ok: false, error: 'invalid session name' };
  const dir = path.join(ROOT, name);
  const m = readManifest(dir);
  if (!m) return { ok: false, error: 'session not found' };
  if (m.state === 'open' && pidReallyAlive(m.pid)) {
    return {
      ok: false,
      error: 'Session is open — rename from its Session Pill or close it first',
      sessions: listSessions(ROOT),
    };
  }
  m.label = normalizeLabel(args.label);
  writeManifest(dir, m);
  return { ok: true, label: m.label, sessions: listSessions(ROOT) };
});

surface.ipc.handle('mgr:toggle_keep', (_e, args) => {
  const name = args && args.name;
  if (!validName(name)) return { ok: false, error: 'invalid session name' };
  const dir = path.join(ROOT, name);
  const m = readManifest(dir);
  if (!m) return { ok: false, error: 'session not found' };
  if (m.state === 'open' && pidReallyAlive(m.pid)) {
    return {
      ok: false,
      error: 'Session is open — toggle Keep from its Session Pill or close it first',
      sessions: listSessions(ROOT),
    };
  }
  m.keep = m.keep ? null : true;
  writeManifest(dir, m);
  return { ok: true, keep: !!m.keep, sessions: listSessions(ROOT) };
});

surface.ipc.handle('mgr:close', async (_e, args) => {
  const name = args && args.name;
  if (!validName(name)) return { ok: false, error: 'invalid session name' };
  const res = await runCliAsync(['close', name]);
  return {
    ok: res.ok,
    error: res.ok ? null : res.error,
    sessions: listSessions(ROOT),
  };
});

surface.ipc.handle('mgr:cull', async (_e, args) => {
  const name = args && args.name;
  if (!validName(name)) return { ok: false, error: 'invalid session name' };
  const cliArgs = ['cull', name, '--yes'];
  if (args && args.force) cliArgs.push('--force');
  const res = await runCliAsync(cliArgs);
  return {
    ok: res.ok,
    error: res.ok ? null : res.error,
    canForce: !res.ok && /--force/.test(res.error || ''),
    sessions: listSessions(ROOT),
  };
});

surface.ipc.handle('mgr:cancel', () => finish(0));

surface.app.whenReady().then(() => {
  const iconCandidates = [
    path.join(__dirname, '..', 'packaging', 'icons', 'terrarium-256.png'),
    '/usr/share/icons/hicolor/256x256/apps/terrarium.png',
  ];
  const windowIcon = iconCandidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
  const win = surface.window.create({
    width: 580,
    height: 640,
    minWidth: 440,
    minHeight: 420,
    autoHideMenuBar: true,
    show: false,
    title: 'Terrarium — Sessions',
    icon: windowIcon,
    webPreferences: {
      preload: path.join(__dirname, 'chrome', 'sessions-picker-preload.cjs'),
      sandbox: true,
      contextIsolation: true,
    },
  });
  win.loadFile(path.join(__dirname, 'chrome', 'sessions-picker.html'));
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('sessions manager failed to load: ' + code + ' ' + desc + ' ' + url);
    process.exit(2);
  });
  win.once('ready-to-show', () => win.show());
});

surface.app.on('window-all-closed', () => finish(0));
