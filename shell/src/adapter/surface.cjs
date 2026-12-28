'use strict';
// THE SEAM (docs/architecture-electron-shell.html §6): the only main-process
// module that imports electron. Everything version-conditioned lives here;
// the rest of the codebase targets the vocabulary exported below. The
// renderer preload (chrome-preload.cjs) is exempt: in a renderer context,
// require('electron') IS the sanctioned API.

const path = require('path');
const electron = require('electron');
const { app, BrowserWindow, WebContentsView, session, ipcMain, Menu } = electron;
const { plainChromeUa } = require('../ua.cjs');

module.exports = {
  electron,

  app: {
    setUserData(p) { app.setPath('userData', p); },
    // Present as plain Chrome to UA-sniffing sites (why: ua.cjs). Sets
    // app.userAgentFallback — the default for every session unless one
    // explicitly setUserAgent()s. Call before any session exists.
    presentAsChrome() {
      app.userAgentFallback = plainChromeUa(app.userAgentFallback);
    },
    userDataPath() { return app.getPath('userData'); },
    homePath() { return app.getPath('home'); },
    whenReady() { return app.whenReady(); },
    quit() { app.quit(); },
    on(evt, fn) { app.on(evt, fn); },
    // Chromium AX-tree rendering for CDP Accessibility introspection
    // (M5 / integration slice); costs performance, so explicit.
    setAccessibility(on) { try { app.setAccessibilitySupportEnabled(on); } catch {} },
  },

  window: {
    create(opts) { return new BrowserWindow(opts); },
  },

  view: {
    create(partition, opts = {}) {
      const v = new WebContentsView({
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          partition,
          ...(opts.backgroundThrottling === false ? { backgroundThrottling: false } : {}),
          ...(opts.offscreen ? { offscreen: true } : {}),
          // issue #33: opener-born tabs get the facade preload; the birth
          // flag rides argv so the sandboxed preload needs no ipc probe
          ...(opts.preload ? { preload: opts.preload } : {}),
          ...(Array.isArray(opts.additionalArguments) && opts.additionalArguments.length
            ? { additionalArguments: opts.additionalArguments } : {}),
        },
      });
      if (opts.offscreen && typeof v.webContents.setFrameRate === 'function') {
        v.webContents.setFrameRate(30);
      }
      return v;
    },
    /**
     * Fencing shield over agent-held tabs (ISSUES.md #1): transparent view
     * stacked ABOVE the page — swallows pointer/scroll input, shows the
     * held banner, and holds focus so physical keystrokes land here (not
     * in the page). Transparent view background is the documented
     * requirement for views inside a BaseWindow (electron.d.ts).
     */
    createShield() {
      const v = new WebContentsView({
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          partition: 'shield', // local file only; isolated + non-persistent
        },
      });
      v.setBackgroundColor('#00000000'); // page stays visible under the veil
      return v;
    },
    /**
     * Download pane overlay (downloads slice): same recipe as the shield —
     * in-window WebContentsView above the page, isolated non-persistent
     * partition, transparent background — plus its own sandboxed preload
     * (ipcRenderer bridge for the pane renderer).
     */
    createPane(preloadPath) {
      const v = new WebContentsView({
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          partition: 'downloads-pane', // local file only; isolated
          preload: preloadPath,
        },
      });
      v.setBackgroundColor('#00000000');
      return v;
    },
    /**
     * Status bubble overlay (status-bubble slice, 2026-12-28): createPane
     * recipe — transparent in-window WebContentsView, isolated non-persistent
     * partition, its own sandboxed preload. The bubble must NEVER take input:
     * E45 has NO per-view ignore-mouse API (probed live 2026-12-28 —
     * webContents.setIgnoreMouseEvents is absent; BaseWindow-level is
     * window-wide and the deprecated BrowserView one is not this family), so
     * pass-through rides the relay preload + main-side sendInputEvent mirror
     * (statusbubble.cjs). Never focus() this view.
     */
    createBubble(preloadPath) {
      const v = new WebContentsView({
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          partition: 'status-bubble', // local file only; isolated
          preload: preloadPath,
        },
      });
      v.setBackgroundColor('#00000000');
      return v;
    },
  },

  session: {
    partition(name) { return session.fromPartition(name); },
    // The chrome UI window runs on the default session (no partition in its
    // webPreferences) while extensions live on a partition — callers pair
    // this with extensions.host({displaySession}) so the crx:// icon
    // protocol registers on the DISPLAYING session.
    default() { return session.defaultSession; },
  },

  extensions: {
    // The electron-chrome-extensions host (architecture §11, M8). Lazy
    // require: the library calls app.isReady() at import time, so it must
    // never load in unit tests (no Electron main there). Version-
    // conditioned behavior stays inside the library — the seam exposes
    // construction only; per-extension behavior gates ride the §12 bump
    // gates, not adapters.
    host(opts) {
      const { ElectronChromeExtensions } = require('electron-chrome-extensions');
      const host = new ElectronChromeExtensions({ session: opts.session, ...opts.impl });
      // crx:// extension-icon protocol (extension toolbar slice, M8): the
      // handler resolves the EXTENSIONS session from the request's
      // ?partition= param, so it must be registered on the session whose
      // renderer DISPLAYS the icons (opts.displaySession), not the session
      // hosting the extensions. Static method (index.js:2675); re-register
      // is idempotent (unhandle first upstream).
      if (opts.displaySession) ElectronChromeExtensions.handleCRXProtocol(opts.displaySession);
      // Register AFTER ElectronChromeExtensions's crx-mv2/mv3 preloads so it
      // runs strictly after chrome is patched and mirrors it onto Chromium's
      // native globalThis.browser namespace (Electron 42+ / Chromium 148+;
      // upstream samuelmaddock/electron-browser-shell#189, PR #190).
      const ses = opts.session;
      const browserNsPreload = path.join(__dirname, 'extension-browser-ns.preload.cjs');
      if (ses && 'registerPreloadScript' in ses) {
        ses.registerPreloadScript({
          id: 'terrarium-crx-browser-ns-frame',
          type: 'frame',
          filePath: browserNsPreload,
          matches: ['chrome-extension://*/*'],
        });
        ses.registerPreloadScript({
          id: 'terrarium-crx-browser-ns-sw',
          type: 'service-worker',
          filePath: browserNsPreload,
          matches: ['chrome-extension://*/*'],
        });
      } else if (ses && typeof ses.setPreloads === 'function' && typeof ses.getPreloads === 'function') {
        ses.setPreloads([...ses.getPreloads(), browserNsPreload]);
      }
      return host;
    },
  },

  ipc: {
    on(ch, fn) { ipcMain.on(ch, fn); },
    handle(ch, fn) { ipcMain.handle(ch, fn); },
  },

  menu: {
    build(template) { return Menu.buildFromTemplate(template); },
    set(menu) { Menu.setApplicationMenu(menu); },
    popup(menu, win, opts) {
      const o = { window: win };
      if (opts && Number.isFinite(opts.x)) o.x = Math.round(opts.x);
      if (opts && Number.isFinite(opts.y)) o.y = Math.round(opts.y);
      menu.popup(o);
    },
  },

  clipboard: {
    writeText(text) { electron.clipboard.writeText(String(text)); },
  },

  tray: {
    // Issue #3 Rank 1 (research 2026-12-01): background boots never map
    // the window — the Tray (SNI) icon IS the presence signal and the
    // one-click reveal (Plasma system tray). Linux SNI requires a context
    // menu set immediately after creation.
    create(opts) {
      const { Tray, nativeImage } = electron;
      const icon = opts.iconPath
        ? nativeImage.createFromPath(opts.iconPath)
        : nativeImage.createEmpty();
      const tray = new Tray(icon);
      if (opts.tooltip) tray.setToolTip(opts.tooltip);
      if (opts.menuTemplate) tray.setContextMenu(Menu.buildFromTemplate(opts.menuTemplate));
      if (opts.onClick) tray.on('click', opts.onClick);
      return tray;
    },
    destroy(tray) { try { tray.destroy(); } catch {} },
  },
};
