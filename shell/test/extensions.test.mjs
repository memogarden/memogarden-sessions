// Extension hosting unit tests:
//   1. extension-browser-ns.preload.cjs — mirrors patched chrome onto
//      Chromium's native globalThis.browser namespace in chrome-extension://
//      contexts only (samuelmaddock/electron-browser-shell#189, PR #190).
//   2. Extensions tab-lifecycle forwarding (addTab/selectTab/removeTab) and
//      re-entrancy guards against ElectronChromeExtensions impl callbacks.
import { test } from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { syncBrowserNamespace } = require(path.join(shellDir, 'src', 'adapter', 'extension-browser-ns.preload.cjs'));
const Extensions = require(path.join(shellDir, 'src', 'extensions.cjs'));

test('syncBrowserNamespace aliases native globalThis.browser to patched chrome in extension contexts', () => {
  const chrome = Object.freeze({
    runtime: { id: 'ext1' },
    windows: { WINDOW_ID_NONE: -1, WINDOW_ID_CURRENT: -2 },
    webNavigation: { onCommitted: {} },
  });
  const nativeBrowser = { runtime: { id: 'ext1' } };
  const g = {
    location: { href: 'chrome-extension://abcdef/background/background.js' },
    chrome,
    browser: nativeBrowser,
  };

  assert.equal(syncBrowserNamespace(g), true);
  assert.equal(g.browser, chrome);
  assert.equal(g.browser.windows.WINDOW_ID_NONE, -1);
  // Idempotent on second call (also covers upstream PR #190 already aliasing).
  assert.equal(syncBrowserNamespace(g), false);
});

test('syncBrowserNamespace ignores non-extension contexts (web pages & web SWs)', () => {
  const chrome = { windows: { WINDOW_ID_NONE: -1 } };
  const browser = { custom: true };
  for (const href of ['https://example.com/', 'http://127.0.0.1/sw.js', 'file:///tmp/x.html', '']) {
    const g = { location: { href }, chrome, browser };
    assert.equal(syncBrowserNamespace(g), false, 'ignored for ' + href);
    assert.equal(g.browser, browser);
  }
});

test('syncBrowserNamespace is a no-op when native browser or chrome is absent', () => {
  const gNoBrowser = {
    location: { href: 'chrome-extension://abcdef/background.js' },
    chrome: { windows: { WINDOW_ID_NONE: -1 } },
  };
  assert.equal(syncBrowserNamespace(gNoBrowser), false);
  assert.equal('browser' in gNoBrowser, false);

  const gNoChrome = {
    location: { href: 'chrome-extension://abcdef/background.js' },
    browser: { runtime: {} },
  };
  assert.equal(syncBrowserNamespace(gNoChrome), false);
});

test('syncBrowserNamespace falls back to copying own keys when globalThis.browser is non-configurable', () => {
  const chrome = Object.freeze({
    runtime: { id: 'ext1', shimmed: true },
    windows: { WINDOW_ID_NONE: -1 },
  });
  const lockedBrowser = { runtime: { id: 'ext1', shimmed: false } };
  const g = {
    location: { href: 'chrome-extension://abcdef/popup/index.html' },
    chrome,
  };
  Object.defineProperty(g, 'browser', {
    value: lockedBrowser,
    enumerable: true,
    configurable: false,
    writable: false,
  });

  assert.equal(syncBrowserNamespace(g), true);
  assert.equal(g.browser, lockedBrowser);
  assert.equal(g.browser.windows.WINDOW_ID_NONE, -1);
  assert.equal(g.browser.runtime, chrome.runtime);
});

test('Extensions forwards addTab/selectTab/removeTab safely and blocks host re-entrancy', async () => {
  const hostCalls = [];
  let capturedImpl = null;
  const mockHost = {
    addTab(wc, win) {
      hostCalls.push(['addTab', wc.id, win.id]);
      // Real ElectronChromeExtensions calls impl.selectTab on first tab added.
      capturedImpl.selectTab(wc);
    },
    selectTab(wc) {
      hostCalls.push(['selectTab', wc.id]);
      capturedImpl.selectTab(wc);
    },
    removeTab(wc) {
      hostCalls.push(['removeTab', wc.id]);
      // Real ElectronChromeExtensions calls impl.removeTab inside store.removeTab.
      capturedImpl.removeTab(wc);
    },
  };

  const tabEvents = [];
  const wc1 = { id: 101 };
  const wc2 = { id: 102 };
  const win = { id: 1 };
  const tabs = {
    views: new Map([[1, { id: 1, view: { webContents: wc1 } }]]),
    active() { return this.views.get(1); },
    idOfWc(wc) {
      for (const [id, t] of this.views) if (t.view.webContents === wc) return id;
      return null;
    },
    activate(id) { tabEvents.push(['activate', id]); },
    close(id) { tabEvents.push(['close', id]); },
    create() { return 2; },
  };

  const surface = {
    // session.default() is part of the seam since the toolbar slice (the
    // crx:// icon protocol registers on the DISPLAY session).
    session: { partition: () => ({}), default: () => ({}) },
    app: { homePath: () => '/nonexistent-dir-for-unit-test' },
    extensions: {
      host({ impl }) {
        capturedImpl = impl;
        return mockHost;
      },
    },
  };
  const log = { emit() {} };

  const ext = new Extensions({ surface, win, log });
  ext.wireTabs(tabs);

  // Safe no-ops before init() builds host.
  ext.addTab(wc1, win);
  ext.selectTab(wc1);
  ext.removeTab(wc1);
  assert.deepEqual(hostCalls, []);

  // init() builds host and seeds existing tab 1 without re-entering tabs.activate.
  const prevEnv = process.env.MEMOGARDEN_EXTENSIONS_DIR;
  process.env.MEMOGARDEN_EXTENSIONS_DIR = '/nonexistent-dir-for-unit-test';
  try {
    await ext.init();
  } finally {
    if (prevEnv === undefined) delete process.env.MEMOGARDEN_EXTENSIONS_DIR;
    else process.env.MEMOGARDEN_EXTENSIONS_DIR = prevEnv;
  }
  assert.deepEqual(hostCalls, [['addTab', 101, 1], ['selectTab', 101]]);
  assert.deepEqual(tabEvents, []);

  // Shell-originated addTab/selectTab/removeTab forward to host without looping back.
  tabs.views.set(2, { id: 2, view: { webContents: wc2 } });
  ext.addTab(wc2, win);
  ext.selectTab(wc2);
  ext.removeTab(wc2);
  assert.deepEqual(tabEvents, []);

  // Extension-originated callbacks (outside _syncing) DO reach tabs.activate / tabs.close.
  capturedImpl.selectTab(wc1);
  capturedImpl.removeTab(wc1);
  assert.deepEqual(tabEvents, [['activate', 1], ['close', 1]]);
});

test('tabs.cjs never attaches session.webRequest (deadlocks E45 with webRequest/DNR extensions)', () => {
  const fs = require('node:fs');
  const tabsSrc = fs.readFileSync(path.join(shellDir, 'src', 'tabs.cjs'), 'utf8');
  assert.doesNotMatch(
    tabsSrc,
    /\.webRequest\.on(BeforeRequest|BeforeSendHeaders|SendHeaders|HeadersReceived|ResponseStarted|BeforeRedirect|Completed|ErrorOccurred)\s*\(/,
    'session.webRequest listeners deadlock Chromium WebRequestProxyingURLLoaderFactory when an extension declares webRequest/DNR (use WebFrameMain instead)'
  );
});
