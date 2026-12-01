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

class Extensions {
  constructor({ surface, win, log }) {
    this.surface = surface;
    this.win = win;
    this.log = log;
    this.host = null; // ElectronChromeExtensions (built in init)
    this.tabs = null; // wired by wireTabs() before init()
    this.loaded = []; // [{name, version, id}] — smoke/test surface
  }

  /** impl hooks (ChromeExtensionImpl) need the tab model; main.cjs calls
   *  this BEFORE init() so the host construction sees them. */
  wireTabs(tabs) { this.tabs = tabs; }

  async init() {
    const ses = this.surface.session.partition('persist:main');
    this.host = this.surface.extensions.host({
      session: ses,
      impl: {
        // chrome.tabs.create from an extension → an in-session tab.
        createTab: async (details) => {
          const id = this.tabs.create((details && details.url) || null);
          const t = this.tabs.views.get(id);
          return [t.view.webContents, this.win];
        },
        selectTab: (tab) => {
          const id = this.tabs.idOfWc(tab);
          if (id != null) this.tabs.activate(id);
        },
        removeTab: (tab) => {
          const id = this.tabs.idOfWc(tab);
          if (id != null) this.tabs.close(id);
        },
      },
    });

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
  }
}

module.exports = Extensions;
