'use strict';
// Extension hosting (architecture §11, the M8 slice): the loadExtension
// loop + electron-chrome-extensions wiring. All Electron access rides the
// seam (surface.cjs is the only electron-requiring module — seam-test
// enforced; the library itself needs electron internally, which is fine:
// it IS the sanctioned abstraction the seam fronts).
//
// Loading contract (unchanged from the pre-shim loop): unpacked dirs only,
// re-loaded every boot (session.loadExtension is not persisted), best-
// effort per extension — one bad CRX never blocks the rest. Loads emit
// extension_loaded / extension_load_failed events (SessionEvent lane) so
// extension presence becomes trajectory.
const fs = require('fs');
const path = require('path');
const { parseManifestCommands, commandMenuLabel } = require('./extension-commands.cjs');

class Extensions {
  constructor({ surface, win, log }) {
    this.surface = surface;
    this.win = win;
    this.log = log;
    this.host = null; // ElectronChromeExtensions (built in init)
    this.ses = null; // the extensions session (set in init; commandsFor reads its registry)
    this.tabs = null; // wired by wireTabs() before init()
    this.loaded = []; // [{name, version, id}] — smoke/test surface
    this.onLoaded = null; // optional callback once the load loop settles (main.cjs menu rebuild)
    this._syncing = new WeakSet(); // re-entrancy guard for host <-> tabs callbacks
  }

  /** impl hooks (ChromeExtensionImpl) need the tab model; main.cjs calls
   *  this BEFORE init() so the host construction sees them. */
  wireTabs(tabs) { this.tabs = tabs; }

  /** Forward tab lifecycle into ElectronChromeExtensions so chrome.tabs and
   *  chrome.windows (getCurrent/getAll) see the shell's window and tabs. */
  addTab(wc, win) {
    if (!this.host || !wc) return;
    this._syncing.add(wc);
    try { this.host.addTab(wc, win || this.win); } finally { this._syncing.delete(wc); }
  }

  selectTab(wc) {
    if (!this.host || !wc) return;
    this._syncing.add(wc);
    try { this.host.selectTab(wc); } finally { this._syncing.delete(wc); }
  }

  removeTab(wc) {
    if (!this.host || !wc) return;
    this._syncing.add(wc);
    try { this.host.removeTab(wc); } finally { this._syncing.delete(wc); }
  }

  async init() {
    const ses = this.surface.session.partition('persist:main');
    this.ses = ses;
    this.host = this.surface.extensions.host({
      session: ses,
      // The chrome UI (crx:// icons) displays on the DEFAULT session while
      // extensions live on persist:main — the handler resolves the
      // extensions session from the component's ?partition= param.
      displaySession: this.surface.session.default(),
      impl: {
        // chrome.tabs.create from an extension → an in-session tab.
        createTab: async (details) => {
          const id = this.tabs.create((details && details.url) || null);
          const t = this.tabs.views.get(id);
          return [t.view.webContents, this.win];
        },
        selectTab: (tab) => {
          if (this._syncing.has(tab)) return;
          const id = this.tabs.idOfWc(tab);
          if (id != null) this.tabs.activate(id);
        },
        removeTab: (tab) => {
          if (this._syncing.has(tab)) return;
          const id = this.tabs.idOfWc(tab);
          if (id != null) this.tabs.close(id);
        },
      },
    });

    // Popup opens are facts too (M8 slice 3). 'browser-action-popup-created'
    // is the library's only popup hook (index.js:620; watchlist
    // samuelmaddock/electron-browser-shell#181/#185 — re-check on bump).
    // Everything best-effort: the popup URL rides the same event once
    // whenReady resolves, and a hung or failed popup still logs.
    try {
      this.host.on('browser-action-popup-created', (popup) => {
        try {
          const emit = (url) => {
            try {
              this.log.emit('extension_popup_opened', {
                extension_id: popup.extensionId,
                actor: 'operator',
                ...(url ? { url } : {}),
              });
            } catch {}
          };
          const resolvedUrl = () => {
            try { return popup.browserWindow ? popup.browserWindow.webContents.getURL() : null; }
            catch { return null; }
          };
          // Visibility fix (library 4.10.0, found live 2026-12-08): PopupView's
          // ONLY show() trigger is the preferred-size-changed event — load()'s
          // usingPreferredSize branch (the only branch on Electron >= 12)
          // never shows — so a popup whose page never reports preferred size
          // (1Password's loading shell) stays hidden forever and the
          // operator's click maps nothing. Chrome-equivalent UX: the click
          // must map the popup — map it here once the page settles if the
          // library hasn't. Best-effort; never throws into the host.
          const ensureVisible = () => {
            try {
              const w = popup.browserWindow;
              if (w && !w.isDestroyed() && !w.isVisible()) w.show();
            } catch {}
          };
          let settled = false;
          if (popup && typeof popup.whenReady === 'function') {
            popup.whenReady().then(() => {
              settled = true;
              emit(resolvedUrl());
              setTimeout(ensureVisible, 150); // let a late library-side show win
            }).catch(() => { if (!settled) { settled = true; emit(null); ensureVisible(); } });
            setTimeout(() => {
              if (!settled) { settled = true; emit(null); ensureVisible(); }
            }, 3000);
          } else {
            emit(null);
            ensureVisible();
          }
        } catch {}
      });
    } catch {}

    // Seed any tabs that existed before host creation (defensive against
    // callers reordering init() and initial tabs.create()).
    if (this.tabs && this.tabs.views && this.tabs.views.size) {
      for (const t of this.tabs.views.values()) {
        try { this.addTab(t.view.webContents, this.win); } catch {}
      }
      const active = this.tabs.active && this.tabs.active();
      if (active) { try { this.selectTab(active.view.webContents); } catch {} }
    }

    // The load loop (moved from main.cjs). session.loadExtension deprecated
    // (E45) in favor of session.extensions.loadExtension — feature-detect.
    const dir = process.env.MEMOGARDEN_EXTENSIONS_DIR
      || path.join(this.surface.app.homePath(), '.local', 'share', 'memogarden', 'extensions');
    try {
      if (fs.existsSync(dir)) {
        const load = (ses.extensions && ses.extensions.loadExtension)
          ? (q) => ses.extensions.loadExtension(q)
          : (q) => ses.loadExtension(q);
        for (const name of fs.readdirSync(dir).sort()) {
          const p = path.join(dir, name);
          if (!fs.statSync(p).isDirectory()) continue;
          try {
            const x = await load(p);
            this.loaded.push({ name: x.name, version: x.version, id: x.id });
            this.log.emit('extension_loaded', { name: x.name, version: x.version, extension_id: x.id, actor: 'shell' });
            console.log('[ext] loaded ' + x.name);
          } catch (e) {
            this.log.emit('extension_load_failed', { name, error: String(e && e.message || e).slice(0, 200) });
            console.error('[ext] ' + name + ': ' + e.message);
          }
        }
      }
    } catch (e) {
      console.error('[ext] load loop: ' + (e && e.message || e));
    }
    // Loads settled — one signal for hosts that baked extension state into
    // UI built earlier (main.cjs rebuilds the hidden command menu).
    if (typeof this.onLoaded === 'function') { try { this.onLoaded(); } catch {} }
  }

  /** Manifest-declared commands for one loaded extension ({name, shortcut,
   *  description}; pure parsing lives in extension-commands.cjs). The
   *  registry lookup mirrors the load loop's E45 feature-detect; any
   *  failure yields [] — a missing command entry never breaks menu builds. */
  commandsFor(extId) {
    try {
      const registry = (this.ses && this.ses.extensions) ? this.ses.extensions : this.ses;
      const x = registry && registry.getExtension(extId);
      return x ? parseManifestCommands(x.manifest) : [];
    } catch { return []; }
  }

  /** The library's tab id space is webContents ids (store.getTabById), NOT
   *  the shell's nextId tab ids — activateClick must receive the wc id.
   *  -1 lets it fall back to the store's tracked active tab. */
  activeTabWcId() {
    const t = this.tabs && this.tabs.active && this.tabs.active();
    return t ? t.view.webContents.id : -1;
  }

  /** Toolbar anchor rect for keyboard dispatch: probe the chrome UI for the
   *  action node's position (content coordinates — PopupView adds the
   *  window offset + titlebar itself), falling back to the toolbar's right
   *  edge. Best-effort: any failure yields the fallback, never throws. */
  async toolbarAnchor(win, extensionId) {
    const fallback = () => {
      try { return { x: win.getContentBounds().width - 240, y: 0, width: 28, height: 28 }; }
      catch { return { x: 960, y: 0, width: 28, height: 28 }; }
    };
    try {
      // Chromium extension ids are [a-p]{32} — strip anything else so the
      // id can only ever land inside a quoted selector, never break out.
      const sel = JSON.stringify('[id="' + String(extensionId).replace(/[^a-p]/g, '') + '"]');
      const expr = '(() => { const l = document.getElementById("ext-actions");'
        + ' const n = l && l.shadowRoot ? l.shadowRoot.querySelector(' + sel + ') : null;'
        + ' if (!n) return null; const r = n.getBoundingClientRect();'
        + ' return { x: r.left, y: r.top, width: r.width, height: r.height }; })()';
      const rect = await win.webContents.executeJavaScript(expr, true);
      return (rect && Number.isFinite(rect.x) && Number.isFinite(rect.y)) ? rect : fallback();
    } catch { return fallback(); }
  }

  /** Dispatch a manifest command on the operator's behalf. `_execute_action`
   *  reuses the exact click path (activateClick — same toggle-close +
   *  PopupView behavior + onClicked fallback for popup-less extensions;
   *  internal API, watchlist browser-shell#181/#185 on bump). Named
   *  commands ride the router event lane: the library only PARSES commands
   *  (index.js:2202-2238 — drops suggested_key, fires nothing), so the
   *  host must dispatch commands.onCommand itself. Never throws. */
  async dispatchCommand(extensionId, commandName, win) {
    try {
      if (commandName === '_execute_action') {
        const anchor = await this.toolbarAnchor(win || this.win, extensionId);
        this.host.api.browserAction.activateClick({
          extensionId,
          tabId: this.activeTabWcId(),
          anchorRect: anchor,
          alignment: undefined,
        });
      } else {
        this.host.ctx.router.sendEvent(extensionId, 'commands.onCommand', commandName);
      }
    } catch (e) {
      try {
        this.log.emit('extension_command_failed', {
          extension_id: extensionId,
          command: commandName,
          error: String(e && e.message || e).slice(0, 200),
        });
      } catch {}
    }
  }

  /** Flat hidden-menu items across loaded extensions that declared
   *  commands: {extensionId, name, label, accelerator}. */
  commandMenuItems() {
    const out = [];
    for (const x of this.loaded) {
      for (const cmd of this.commandsFor(x.id)) {
        out.push({
          extensionId: x.id,
          name: cmd.name,
          label: commandMenuLabel(x.name, cmd),
          accelerator: cmd.shortcut,
        });
      }
    }
    return out;
  }
}

module.exports = Extensions;
