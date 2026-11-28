'use strict';
// Tab model: one WebContentsView per tab over the session's persisted
// partition. Restored tabs are OUR entries — the composition stage's
// adoption gap (restored tabs never firing page events) does not exist
// here. All dispatch in slice 1 is operator-physical, so actor is
// 'operator'; co-control (grant/commandeer/agent dispatch) lands with
// integration.
const { visitable, toURL } = require('./urlnorm.cjs');
const { nowIso } = require('./events.cjs');


const HEADER_H = 76; // tabstrip (38) + toolbar (38) — keep in sync with chrome/index.html
const TITLE_BUDGET_MS = 3000; // daemon parity: _emit_visit waited up to 3s for title

class Tabs {
  constructor({ win, surface, log, sessionName, machine }) {
    this.win = win;
    this.surface = surface;
    this.log = log;
    this.sessionName = sessionName;
    this.machine = machine;
    this.views = new Map(); // id -> {id, view, title, favicon, loading, pendingVisit}
    this.nextId = 1;
    this.activeId = null;
    win.on('resize', () => this.layout());
    this.chromeSend = (s) => { try { win.webContents.send('chrome:state', s); } catch {} };
  }

  create(url, restore) {
    const id = this.nextId++;
    const view = this.surface.view.create('persist:main');
    const t = { id, view, title: '', favicon: null, loading: false, pendingVisit: null };
    this.views.set(id, t);
    const wc = view.webContents;

    // Trajectory stream — main frame only (edge-policy parity).
    wc.on('did-navigate', (_e, url) => this.onNav(t, url, false));
    wc.on('did-navigate-in-page', (_e, url, isMain) => { if (isMain) this.onNav(t, url, true); });
    wc.on('page-title-updated', (_e, title) => { t.title = title; this.resolveVisit(t); this.push(); this.syncTitle(); });
    wc.on('page-favicon-updated', (_e, icons) => { t.favicon = (icons && icons[icons.length - 1]) || null; this.push(); });
    wc.on('did-start-loading', () => { t.loading = true; this.push(); });
    wc.on('did-stop-loading', () => { t.loading = false; this.resolveVisit(t); this.push(); this.syncTitle(); });

    this.activate(id);
    if (restore && Array.isArray(restore.entries) && restore.entries.length) {
      const nh = wc.navigationHistory;
      const entries = restore.entries.map((e) => ({ url: e.url, title: e.title || '' }));
      const idx = Math.min(Number.isInteger(restore.index) ? restore.index : entries.length - 1, entries.length - 1);
      nh.restore({ entries, index: idx }).catch(() => {
        try { wc.loadURL(entries[Math.max(0, idx)].url); } catch {}
      });
    } else if (url) {
      wc.loadURL(url).catch((e) => this.log.emit('load_failed', { url, error: String(e && e.message || e).slice(0, 200), actor: 'operator' }));
    }
    this.push();
    return id;
  }

  onNav(t, url, inPage) {
    if (!visitable(url)) { return; }
    if (t.pendingVisit) clearTimeout(t.pendingVisit.timer);
    t.pendingVisit = {
      url,
      inPage,
      navTs: Date.now() / 1000,
      timer: setTimeout(() => this.resolveVisit(t), TITLE_BUDGET_MS),
    };
  }

  resolveVisit(t) {
    if (!t.pendingVisit) return;
    const pv = t.pendingVisit;
    t.pendingVisit = null;
    clearTimeout(pv.timer);
    this.log.pageVisited({
      actor: 'operator',
      url: pv.url,
      title: t.title || null,
      visited_at: nowIso(),
      nav_ts: Math.round(pv.navTs * 1000) / 1000,
      session: this.sessionName,
      machine: this.machine,
      in_page: pv.inPage ? true : undefined, // slice-2 candidate: SPA enrichment
    });
  }

  flushAll() { for (const t of this.views.values()) this.resolveVisit(t); }

  activate(id) {
    if (!this.views.has(id)) return;
    for (const [tid, t] of this.views) {
      if (tid !== id) { try { this.win.contentView.removeChildView(t.view); } catch {} }
    }
    const t = this.views.get(id);
    try { this.win.contentView.addChildView(t.view); } catch {}
    this.activeId = id;
    this.layout();
    this.push();
    this.syncTitle();
  }

  close(id) {
    const t = this.views.get(id);
    if (!t) return;
    // The last closed tab IS the dehydrated state — snapshot its history
    // before the view disappears, or a close-all loses every tab (found
    // live 2026-11-28: closing all tabs serialized []).
    if (this.views.size === 1) {
      try {
        const nh = t.view.webContents.navigationHistory;
        this._lastTabs = [{ entries: nh.getAllEntries().map((e) => ({ url: e.url, title: e.title || '' })), index: nh.getActiveIndex() }];
      } catch { this._lastTabs = this._lastTabs || []; }
    }
    this.resolveVisit(t);
    try { this.win.contentView.removeChildView(t.view); } catch {}
    try { t.view.webContents.close(); } catch {}
    this.views.delete(id);
    if (this.activeId === id) {
      const ids = [...this.views.keys()];
      if (ids.length) this.activate(ids[ids.length - 1]);
    }
    if (this.views.size === 0) this.surface.app.quit(); // last tab closed = session closed
    this.push();
  }

  closeActive() { if (this.activeId != null) this.close(this.activeId); }

  cycle(dir) {
    const ids = [...this.views.keys()];
    if (!ids.length) return;
    const i = ids.indexOf(this.activeId);
    this.activate(ids[(i + dir + ids.length) % ids.length]);
  }

  active() { return this.views.get(this.activeId) || null; }

  navigate(input) {
    const t = this.active();
    if (!t) return;
    const url = toURL(input);
    if (!url) return;
    t.view.webContents.loadURL(url).catch((e) => this.log.emit('load_failed', { url, error: String(e && e.message || e).slice(0, 200), actor: 'operator' }));
  }

  back() { const t = this.active(); if (t) try { if (t.view.webContents.navigationHistory.canGoBack()) t.view.webContents.navigationHistory.goBack(); } catch {} }
  forward() { const t = this.active(); if (t) try { if (t.view.webContents.navigationHistory.canGoForward()) t.view.webContents.navigationHistory.goForward(); } catch {} }
  reload() { const t = this.active(); if (t) try { t.view.webContents.reload(); } catch {} }
  stop() { const t = this.active(); if (t) try { t.view.webContents.stop(); } catch {} }

  handle(action, args = {}) {
    switch (action) {
      case 'new_tab': return this.create(args.url || null), true;
      case 'close_tab': this.close(args.id); return true;
      case 'activate': this.activate(args.id); return true;
      case 'navigate': this.navigate(args.input); return true;
      case 'back': this.back(); return true;
      case 'forward': this.forward(); return true;
      case 'reload': this.reload(); return true;
      case 'stop': this.stop(); return true;
      default: return false;
    }
  }

  layout() {
    const t = this.active();
    if (!t) return;
    const b = this.win.getContentBounds();
    t.view.setBounds({ x: 0, y: HEADER_H, width: b.width, height: Math.max(0, b.height - HEADER_H) });
  }

  serialize() {
    if (this.views.size === 0) return this._lastTabs || [];
    const tabs = [];
    for (const t of this.views.values()) {
      try {
        const nh = t.view.webContents.navigationHistory;
        const entries = nh.getAllEntries().map((e) => ({ url: e.url, title: e.title || '' }));
        tabs.push({ entries, index: nh.getActiveIndex() });
      } catch {
        tabs.push({ entries: [], index: 0 });
      }
    }
    return tabs;
  }

  push() {
    const tabs = [];
    for (const t of this.views.values()) {
      let url = null;
      try { url = t.view.webContents.getURL() || null; } catch {}
      tabs.push({
        id: t.id,
        title: t.title || url || 'New tab',
        favicon: t.favicon,
        loading: t.loading,
        active: t.id === this.activeId,
        url,
      });
    }
    this.chromeSend({ tabs, activeId: this.activeId, session: this.sessionName });
  }

  syncTitle() {
    const t = this.active();
    const label = (t && (t.title || this.currentUrl(t))) || 'New tab';
    this.win.setTitle(label.slice(0, 80) + ' — Terrarium (' + this.sessionName + ')');
  }

  currentUrl(t) {
    try { return t.view.webContents.getURL() || null; } catch { return null; }
  }
}

module.exports = { Tabs, HEADER_H };
