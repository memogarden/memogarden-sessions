// Extension toolbar unit tests (M8 slice 3 — plain node, no electron):
//   1. parseManifestCommands — suggested_key variants, missing-shortcut
//      skips, no-commands → []
//   2. commandMenuLabel — the '&' mnemonic guard (native menus treat it as
//      an alt-key marker; same rule session-meta.test.mjs pins)
//   3. drift guard — the vendored browser-action block in
//      chrome-preload.cjs still matches the installed library's IPC
//      surface + provenance version
//   4. seam scan — handleCRXProtocol registered via surface.cjs, no
//      registerSchemesAsPrivileged outside the library, no session.webRequest
//      listeners anywhere in src/*.cjs (E45 deadlock class)
import { test } from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { parseManifestCommands, commandMenuLabel } = require(path.join(shellDir, 'src', 'extension-commands.cjs'));
const Extensions = require(path.join(shellDir, 'src', 'extensions.cjs'));

test('parseManifestCommands reads suggested_key variants and skips shortcut-less entries', () => {
  const manifest = {
    commands: {
      _execute_action: { suggested_key: { default: 'Ctrl+Shift+X', mac: 'Command+Shift+X' }, description: 'Open the vault' },
      lock: { suggested_key: { default: 'Ctrl+Shift+L' } },
      global_ish: { suggested_key: { global: 'Alt+Shift+G' } }, // no .default — menu-only, skipped
      bare: { description: 'no shortcut at all' },
      empty_key: { suggested_key: {} },
    },
    // command name with no object at all — tolerate
  };
  const cmds = parseManifestCommands(manifest);
  assert.deepEqual(cmds, [
    { name: '_execute_action', shortcut: 'Ctrl+Shift+X', description: 'Open the vault' },
    { name: 'lock', shortcut: 'Ctrl+Shift+L', description: null },
  ]);
});

test('parseManifestCommands tolerates missing/shapeless manifests', () => {
  assert.deepEqual(parseManifestCommands(undefined), []);
  assert.deepEqual(parseManifestCommands({}), []);
  assert.deepEqual(parseManifestCommands({ commands: null }), []);
  assert.deepEqual(parseManifestCommands({ commands: 'nope' }), []);
  assert.deepEqual(parseManifestCommands({ commands: { a: null, b: 3 } }), []);
});

test('commandMenuLabel never yields an & (native-menu mnemonic guard)', () => {
  assert.equal(commandMenuLabel('action-popup', { name: '_execute_action', description: 'Open & unlock' }), 'action-popup: Open  unlock');
  assert.equal(commandMenuLabel('Tom & Jerry', { name: 'x' }), 'Tom  Jerry: x');
  assert.equal(commandMenuLabel('action-popup', null), 'action-popup: ');
  assert.ok(!commandMenuLabel('a&b', { name: 'c&d', description: 'e&f' }).includes('&'));
});

test('vendored browser-action block matches the installed library IPC surface + provenance', () => {
  const preloadSrc = fs.readFileSync(path.join(shellDir, 'src', 'chrome-preload.cjs'), 'utf8');
  // Provenance header: exact version so a bump without re-vendoring fails here.
  assert.match(preloadSrc, /---- VENDORED: electron-chrome-extensions@4\.10\.0 dist\/cjs\/browser-action\.js \(MIT\) ----/);
  // The library's renderer<->host contract (browser-action.js): the drift
  // this guard pins — every channel the vendored component must keep.
  for (const surface of [
    'crx-msg-remote',
    'browserAction.getState',
    'browserAction.activate',
    'browserAction.update',
    'crx://extension-icon/',
    'injectBrowserAction',
    'browser-action-list',
  ]) {
    assert.ok(preloadSrc.includes(surface), 'vendored block lost IPC surface: ' + surface);
  }
  // And the installed library still carries the same contract (if the BUMP
  // renamed channels, the vendored copy above needs a re-vendor, not a fix).
  const libSrc = fs.readFileSync(
    path.join(shellDir, 'node_modules', 'electron-chrome-extensions', 'dist', 'cjs', 'browser-action.js'), 'utf8');
  for (const surface of ['crx-msg-remote', 'browserAction.getState', 'browserAction.activate', 'browserAction.update', 'crx://extension-icon/']) {
    assert.ok(libSrc.includes(surface), 'upstream browser-action.js drifted from pinned surface: ' + surface);
  }
});

test('surface.cjs registers handleCRXProtocol and never touches privileged-scheme registration', () => {
  const src = fs.readFileSync(path.join(shellDir, 'src', 'adapter', 'surface.cjs'), 'utf8');
  assert.match(src, /handleCRXProtocol\(/, 'the seam must register the crx:// icon protocol on the display session');
  assert.doesNotMatch(src, /registerSchemesAsPrivileged/,
    'crx must stay UNPRIVILEGED: we lazy-require post-ready, so the library never registers it — adding it now would be too late AND deadlock-prone scaffolding for nothing (icons load via <img> probe without privileges)');
});

test('dispatchCommand routes _execute_action to activateClick and named commands to the router', async () => {
  const events = [];
  const log = { emit: (name, data) => events.push([name, data]) };
  const calls = { activateClick: [], sendEvent: [] };
  const surface = {
    session: {
      partition: () => ({
        extensions: { getExtension: (id) => (id === 'ext1' ? { manifest: { commands: {
          _execute_action: { suggested_key: { default: 'Ctrl+Shift+X' } },
          lock: { suggested_key: { default: 'Ctrl+Shift+L' }, description: 'Lock & vault' },
        } } } : null) },
      }),
      default: () => ({}),
    },
    app: { homePath: () => '/nonexistent-dir-for-unit-test' },
    extensions: { host: () => ({
      api: { browserAction: { activateClick: (d) => calls.activateClick.push(d) } },
      ctx: { router: { sendEvent: (...a) => calls.sendEvent.push(a) } },
      on: () => {},
    }) },
  };
  const ext = new Extensions({ surface, win: {}, log });
  ext.wireTabs({ views: new Map([[1, { id: 1, view: { webContents: { id: 42 } } }]]), active: () => null });
  const prevEnv = process.env.MEMOGARDEN_EXTENSIONS_DIR;
  process.env.MEMOGARDEN_EXTENSIONS_DIR = '/nonexistent-dir-for-unit-test';
  try {
    await ext.init(); // empty load loop; onLoaded fires safely (unset)
  } finally {
    if (prevEnv === undefined) delete process.env.MEMOGARDEN_EXTENSIONS_DIR;
    else process.env.MEMOGARDEN_EXTENSIONS_DIR = prevEnv;
  }

  // menu items from the loaded list (this.loaded is empty here — exercise
  // commandMenuItems via a fake loaded entry instead)
  ext.loaded.push({ name: 'action-popup', version: '1.0', id: 'ext1' });
  const items = ext.commandMenuItems();
  assert.deepEqual(items.map((i) => [i.extensionId, i.name, i.accelerator]), [
    ['ext1', '_execute_action', 'Ctrl+Shift+X'],
    ['ext1', 'lock', 'Ctrl+Shift+L'],
  ]);
  assert.ok(items.every((i) => !i.label.includes('&')), 'labels are &-free');

  // _execute_action → activateClick with the ACTIVE tab's webContents id
  ext.tabs.active = () => ext.tabs.views.get(1);
  await ext.dispatchCommand('ext1', '_execute_action', null); // win=null → this.win fallback
  assert.equal(calls.activateClick.length, 1);
  assert.equal(calls.activateClick[0].extensionId, 'ext1');
  assert.equal(calls.activateClick[0].tabId, 42, 'tabId is the webContents id (store id space)');
  assert.deepEqual(calls.activateClick[0].anchorRect, { x: 960, y: 0, width: 28, height: 28 }, 'fallback anchor when no chrome UI is present');

  // named command → router.sendEvent (the library never fires onCommand itself)
  await ext.dispatchCommand('ext1', 'lock', null);
  assert.deepEqual(calls.sendEvent, [['ext1', 'commands.onCommand', 'lock']]);

  // activateClick throwing ("Unable to get active tab") degrades to the event lane
  surface.extensions.host = () => ({
    api: { browserAction: { activateClick: () => { throw new Error('Unable to get active tab'); } } },
    ctx: { router: { sendEvent: () => {} } },
    on: () => {},
  });
  const ext2 = new Extensions({ surface, win: {}, log });
  process.env.MEMOGARDEN_EXTENSIONS_DIR = '/nonexistent-dir-for-unit-test';
  await ext2.init();
  await ext2.dispatchCommand('extX', '_execute_action', null);
  const failed = events.filter(([n]) => n === 'extension_command_failed');
  assert.equal(failed.length, 1);
  assert.match(failed[0][1].error, /Unable to get active tab/);
});

test('no src/*.cjs module adds session.webRequest listeners (E45 deadlock class)', () => {
  const srcDir = path.join(shellDir, 'src');
  const files = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (f.name.endsWith('.cjs')) files.push(p);
    }
  };
  walk(srcDir);
  assert.ok(files.length > 0, 'found src modules to scan');
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(
      src,
      /\.webRequest\.on(BeforeRequest|BeforeSendHeaders|SendHeaders|HeadersReceived|ResponseStarted|BeforeRedirect|Completed|ErrorOccurred)\s*\(/,
      path.relative(shellDir, f) + ' adds a session.webRequest listener — deadlocks Chromium WebRequestProxyingURLLoaderFactory when an extension declares webRequest/DNR (use WebFrameMain instead)'
    );
  }
});
