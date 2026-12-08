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

// Popup overlay geometry (popup-anchor slice). The library's detached
// PopupView can never be POSITIONED here: Wayland forbids client window
// moves — pre-map setBounds is dropped too (probe 2026-12-08: request
// 1400,500 → compositor placed 16,10; production popup landed dx=-875
// from its icon) — and its only size trigger can leave it 25×25. The
// overlay replaces the detached window as the visible surface, anchored
// under the icon INSIDE our window. Clamps keep it sane and on-window.
const OVERLAY_W = 380;
const OVERLAY_H = 600;
const OVERLAY_MARGIN = 8;
const OVERLAY_GAP = 5; // library updatePosition's POSITION_PADDING
const HEADER_H = 76; // tabstrip + toolbar (tabs.cjs/pane.cjs parity)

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
    this.popupOverlay = null; // {view, extensionId} while an overlay popup is open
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
    this._closePopupOverlay(); // Chrome parity: popups close on tab switch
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

    // Popup opens are facts too (M8 slice 3 + popup-anchor slice).
    // 'browser-action-popup-created' is the library's only popup hook
    // (index.js:620; watchlist samuelmaddock/electron-browser-shell#181/#185
    // — re-check on bump). The overlay replaces the library's detached
    // window as the visible surface whenever it can be built; the library
    // window stays as fallback (ensureVisible maps it — 4.10.0's only show
    // trigger is preferred-size-changed, so it needs the help). Best-effort:
    // a hung or failed popup still logs.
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
          const overlayUrl = this._openPopupOverlay(popup);
          if (overlayUrl === 'toggled') return; // click closed an open overlay — no event
          if (overlayUrl) { emit(overlayUrl); return; }
          // Fallback: library window (overlay impossible — no window or no
          // popup URL). Visibility fix (library 4.10.0): PopupView's only
          // show() trigger is preferred-size-changed — load()'s
          // usingPreferredSize branch (the only branch on Electron >= 12)
          // never shows — so map it here once the page settles if the
          // library hasn't. Best-effort; never throws into the host.
          const resolvedUrl = () => {
            try { return popup.browserWindow ? popup.browserWindow.webContents.getURL() : null; }
            catch { return null; }
          };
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

  /** Wayland popup-anchor slice: replace the library's detached PopupView
   *  with an in-window overlay anchored under the icon. The detached window
   *  can never be positioned here (Wayland forbids client moves — pre- and
   *  post-map; probe 2026-12-08) and its size depends on preferred-size
   *  events that may never fire (locked-vault popup stuck 25×25). The
   *  overlay keeps the same URL + session (persist:main — frame preloads
   *  ride, chrome.runtime messaging works: smoke pong ok), toggles on icon
   *  re-click, and closes on tab switch / blur / Esc. Returns the overlay
   *  URL when the overlay replaced the popup, 'toggled' when the click
   *  only closed an already-open overlay, null to leave the library window
   *  as fallback (overlay impossible — no window or no popup URL). */
  _openPopupOverlay(popup) {
    if (!popup || !popup.extensionId) return null;
    // icon re-click on an open overlay = toggle close (Chrome parity)
    if (this.popupOverlay && this.popupOverlay.extensionId === popup.extensionId) {
      this._closePopupOverlay();
      try { popup.destroy(); } catch {}
      return 'toggled';
    }
    this._closePopupOverlay(); // another extension's overlay: replace it
    let url = null;
    try { url = this.host.api.browserAction.getPopupUrl(popup.extensionId, this.activeTabWcId()); } catch {}
    if (!url) return null;
    const win = this.win;
    if (!win || win.isDestroyed()) return null;
    try { popup.destroy(); } catch {} // the detached window never maps — replace it
    // persist:main keeps the crx frame preloads: chrome.runtime etc. work
    // in the overlay (smoke pong assertion is the regression guard).
    const view = this.surface.view.create('persist:main', { backgroundThrottling: false });
    view.setBackgroundColor('#ffffff');
    this.popupOverlay = { view, extensionId: popup.extensionId, anchorRect: popup.anchorRect || null };
    // Esc closes (before-input-event fires for real + synthesized input)
    view.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault();
        this._closePopupOverlay();
      }
    });
    // any click that moves focus off the overlay closes it (Chrome parity)
    view.webContents.on('blur', () => { this._closePopupOverlay(); });
    view.webContents.loadURL(url);
    win.contentView.addChildView(view); // appended → above the active page view
    this._syncPopupOverlayBounds();
    try { view.webContents.focus(); } catch {} // outside clicks then blur-close
    return url;
  }

  /** Anchor-bounds: right-aligned under the icon (library updatePosition
   *  math minus the window offset — the anchorRect is chrome-UI page
   *  coordinates, which ARE window-content coordinates here), size
   *  clamped (never the 25×25 preferred-size-less blip), position clamped
   *  into the window content area. */
  _syncPopupOverlayBounds() {
    const o = this.popupOverlay;
    if (!o || !this.win || this.win.isDestroyed()) return;
    try {
      const cb = this.win.getContentBounds();
      const a = o.anchorRect || { x: cb.width - 40, y: 28, width: 28, height: 28 };
      const width = Math.min(OVERLAY_W, Math.max(OVERLAY_MARGIN * 2, cb.width - OVERLAY_MARGIN * 2));
      const height = Math.min(OVERLAY_H, Math.max(OVERLAY_MARGIN * 2, cb.height - HEADER_H - OVERLAY_MARGIN * 2));
      const x = Math.min(Math.max(a.x + a.width - width, OVERLAY_MARGIN), Math.max(OVERLAY_MARGIN, cb.width - width - OVERLAY_MARGIN));
      const y = Math.min(Math.max(a.y + a.height + OVERLAY_GAP, HEADER_H), Math.max(HEADER_H, cb.height - height - OVERLAY_MARGIN));
      o.view.setBounds({ x, y, width, height });
    } catch {}
  }

  /** Close + tear down the overlay popup (toggle, tab switch, blur, Esc,
   *  replacement). Idempotent; never throws. */
  _closePopupOverlay() {
    const o = this.popupOverlay;
    if (!o) return;
    this.popupOverlay = null;
    try {
      if (this.win && !this.win.isDestroyed()) this.win.contentView.removeChildView(o.view);
    } catch {}
    try { o.view.webContents.close(); } catch {}
  }

  /** Public close for cross-module callers (tabs.cjs resize path): an open
   *  overlay would hold stale bounds after a window resize — Chrome parity
   *  is close-on-move/resize, simpler and safer than re-anchoring.
   *  Best-effort, never throws. */
  closePopupOverlay() { this._closePopupOverlay(); }
}

module.exports = Extensions;
