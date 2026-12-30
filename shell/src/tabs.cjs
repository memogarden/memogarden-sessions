'use strict';
// Tab model: one WebContentsView per tab over the session's persisted
// partition. Restored tabs are OUR entries — the composition stage's
// adoption gap (restored tabs never firing page events) does not exist
// here. Co-control is the two-verb model (use/release, §12.1 as amended
// 2026-11-30): control meta mirrors the daemon arbiter, dispatch is
// refused only on operator-held tabs.
const { visitable, toURL } = require('./urlnorm.cjs');
const { nowIso, nowEpoch } = require('./events.cjs');
const { sha256File, guessMime } = require('./custody.cjs');
const planner = require('./save-planner.cjs');
const { isGateableCode } = require('./certgate.cjs');
const keymap = require('./keymap.cjs');
const {
  formatWindowTitle, formatPillText, formatPillTooltip, scopeColor, normalizeLabel,
} = require('./session-meta.cjs');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');


const HEADER_H = 76; // tabstrip (38) + toolbar (38) — keep in sync with chrome/index.html
const TITLE_BUDGET_MS = 3000; // daemon parity: _emit_visit waited up to 3s for title
const FRAME_SETTLE_MS = 1000; // subframes often START after did-stop-loading — visit emission waits this long past the first resolve trigger so frame_hosts means something (TITLE_BUDGET_MS still caps the wait)
const FRAME_HOST_CAP = 24; // frame_hosts folded per visit — beyond this, frame_hosts_total still tells the truth
// Opener-side open records (issue #39): per-tabs-instance FIFO of recent
// window-open births, matched by the facade shim's token envelope arriving a
// beat later. Cap + TTL bound the leak (a page that opens popups whose
// envelopes never match); only unclaimed entries are matchable.
const OPENER_OPEN_CAP = 8;
const OPENER_OPEN_TTL_MS = 5000;

// Dead-target Error for the thrown-path verbs (press_key/set_files): the
// bridge transports errors as strings, so the MISS_JS orientation rides
// in the message (issue #5). staleRef is preserved as a property for
// in-process callers.
function missError(miss) {
  const orient = miss && miss.title != null ? ' [' + miss.title + ' · ' + miss.url + ']' : '';
  const e = new Error(((miss && miss.error) || 'no such element') + orient);
  if (miss && miss.staleRef) e.staleRef = true;
  return e;
}

class Tabs {
  constructor({ win, surface, log, sessionName, sessionMeta, machine, downloadsDir, screenshotsDir, ext, backgroundOpen, keymapMap }) {
    this.win = win;
    this.surface = surface;
    this.log = log;
    this.backgroundOpen = !!backgroundOpen;
    this.sessionName = sessionName;
    this.sessionMeta = {
      label: normalizeLabel(sessionMeta && sessionMeta.label),
      scope: (sessionMeta && sessionMeta.scope) || null,
      keep: !!(sessionMeta && sessionMeta.keep),
    };
    this.machine = machine;
    this.downloadsDir = downloadsDir;
    this.screenshotsDir = screenshotsDir || path.join(path.dirname(downloadsDir || ''), 'screenshots');
    this.views = new Map(); // id -> {id, view, title, favicon, loading, pendingVisit}
    this.ext = ext || null; // extension host — tab tracking (addTab/selectTab/removeTab)
    // Effective keymap map (held-hotkeys slice): main passes its SINGLE
    // keymap.loadKeymap() result through this construction seam — never a
    // second load. Null (a caller that forgot) degrades the shield gate to
    // the old absolute consume: every key resolves null and is swallowed.
    this.keymapMap = keymapMap || null;
    this.controls = new Map(); // id -> {state, reason?} (§12.1 mirror; reason = agent's request context)
    this.shield = null; // fencing shield view over the ACTIVE agent-held tab (syncShield)
    this._shieldReason = null;
    this.closedStack = []; // serialized tabs, newest first (Ctrl+Shift+T reopen; in-memory v0 — dies with the shell)
    // Optional hook (main wires it to the bridge): tab closures reach the
    // daemon as tab_closed events (arbiter mirror entry dropped, queued
    // agent uses resolve) — see bridge.cjs close_tab + main.cjs wiring.
    this.onTabClosed = null;
    // Optional hooks for the find-in-page controller (main wires them to
    // FindController): found-in-page results, active-tab switches (re-run
    // the search on the new tab), main-frame load settles (navigation
    // clears highlights — re-run keeps the counter honest).
    this.onFoundInPage = null;
    this.onTabActivated = null;
    this.onPageLoaded = null;
    // Optional hook (main wires it to the save modal): a window resize
    // closes the save modal (R2 close contract — same close-on-resize
    // parity as the ext popup overlay below), best-effort, never throws.
    this.onWindowResize = null;
    // Optional hook (main wires it to the cert gate): a MAIN-FRAME TLS
    // certificate failure on the ACTIVE tab (the gate is operator-only v1 —
    // background-tab failures just ride load_failed below). Fired with
    // (t, code, desc, url) after onFail; the overlay module stays decoupled
    // (same pattern as onPageLoaded/onFoundInPage).
    this.onCertGate = null;
    // Optional hook (main wires it to certgate.dropWebContents): a tab's
    // webContents went away — close() AND the promoteOnscreen recreate —
    // so its cert-grant entries die with it. Fired with the wc id.
    this.onWcDisposed = null;
    // Optional hook (main wires it to the download-pane tracker + the
    // bridge daemon broadcast): fired once per emitted save capture (main
    // event + each html+assets resource) with {id, filename, size, sha256,
    // actor, url, mode, resource}. Instant rows — the save path has no
    // begin/progress (custody.attach's hooks are the will-download twin).
    // Never auto-opens the pane: the modal is the operator's feedback
    // surface (provisional ruling 2026-12-17).
    this.onSaveCaptured = null;
    // Optional hooks (main wires them to the status bubble, status-bubble
    // slice): (a) onTargetUrl — the hovered link's resolved target URL on a
    // tab's webContents changed, '' when the pointer left the link (main
    // gates on the ACTIVE tab before showing the bubble); (b) onNavStart — a
    // MAIN-FRAME navigation started on a tab (a stale bubble must never
    // survive into the next document); (c) onHeldChanged — the ACTIVE tab's
    // held state flipped (syncShield — the shield owns that surface, the
    // bubble must hide). Fired best-effort, never throw into the event.
    this.onTargetUrl = null;
    this.onNavStart = null;
    this.onHeldChanged = null;
    this.nextId = 1;
    this.activeId = null;
    this._openerBornCount = 0; // #33: window-open-born tabs awaiting facade state pushes
    // #39 opener-side facade: window-open birth records awaiting their token
    // envelope (FIFO, capped/TTL'd), and the matched token → child links
    // that carry child liveness/URL pushes back to opener facades.
    this._openerOpens = [];
    this._openerChildren = new Map(); // token → {openerTabId, childTabId, lastUrl}
    win.on('resize', () => {
      // Popup-anchor slice: an open action overlay would hold stale bounds
      // after a resize — Chrome parity is close-on-move/resize (simpler and
      // safer than re-anchoring). Best-effort, never throws into the event.
      if (this.ext) { try { this.ext.closePopupOverlay(); } catch {} }
      // Save-modal close contract (R2): resize closes the save modal the
      // same way — main wires this to saveModal.hide (idempotent).
      if (this.onWindowResize) { try { this.onWindowResize(); } catch {} }
      this.layout();
    });
    this.chromeSend = (s) => { try { win.webContents.send('chrome:state', s); } catch {} };

    // Cross-origin subframe visibility (webNavigation-shape enrichment) rides
    // Electron's browser-process WebFrameMain tree (wc.mainFrame.framesInSubtree
    // via captureSubframes), NEVER session.webRequest.onBeforeRequest:
    // in Electron 45, registering Electron's session.webRequest alongside ANY
    // extension declaring `webRequest` or `declarativeNetRequest` (e.g.
    // 1Password) deadlocks Chromium's WebRequestProxyingURLLoaderFactory so
    // every HTTP/HTTPS load hangs forever with zero sockets (found live
    // 2026-12-01; electron-chrome-extensions README also forbids mixing them).
  }

  // openerId (#33): when set, this tab was born from window.open/target=_blank
  // in tab `openerId` — Chromium's opener wiring was severed by the deny+create
  // window-open path, so the facade preload restores the surface the page
  // expects (window.opener + script-opened window.close()).
  // background (issue #34): Chromium hands the window-open handler a
  // `disposition` — ctrl/middle-click rides 'background-tab' — and Chrome
  // keeps the CURRENT tab active in that case. Skipping activate() is that
  // parity: the born tab loads off-active (still a full tab: strip entry via
  // push(), trajectory wiring, downloads custody), and lands active the
  // moment the operator clicks it in the strip.
  create(url, restore, actor, forcedId, openerId, background) {
    const id = forcedId != null ? forcedId : this.nextId++;
    const useOffscreen = this.backgroundOpen && !this._revealed;
    const openerBorn = openerId != null;
    // Facade preload on EVERY birth since #39: the OPENER half (window.open
    // shim + child-state channel) is always-on — any page may open popups —
    // while the CHILD half stays gated on the argv birth flag, which rides
    // ONLY for opener-born tabs (the child facade's hard OFF switch).
    const view = this.surface.view.create('persist:main', {
      backgroundThrottling: !this.backgroundOpen,
      offscreen: useOffscreen,
      preload: path.join(__dirname, 'opener-facade.preload.cjs'),
      ...(openerBorn ? { additionalArguments: ['terrarium-opener-born=1'] } : {}),
    });
    const t = { id, view, title: '', favicon: null, loading: false, pendingVisit: null, nextNavActor: actor || null, frames: null, offscreen: useOffscreen, openerId: openerBorn ? openerId : null, certError: null };
    if (openerBorn) this._openerBornCount++;
    this.views.set(id, t);
    const wc = view.webContents;

    // Trajectory stream — main frame only (edge-policy parity). The
    // webNavigation-shape enrichment (2026-12-01): dom-ready timing and
    // cross-origin subframe hosts fold into the visit fact; main-frame
    // failures emit load_failed (ERR_ABORTED filtered — see onFail).
    wc.on('did-navigate', (_e, url) => this.onNav(t, url, false));
    wc.on('did-navigate-in-page', (_e, url, isMain) => { if (isMain) this.onNav(t, url, true); });
    // Status bubble hooks (status-bubble slice): navigation starts clear the
    // bubble; hover target URLs feed it (main gates on the ACTIVE tab).
    wc.on('did-start-navigation', (_e, url, isMainFrame) => {
      if (isMainFrame && this.onNavStart) { try { this.onNavStart(t.id, url); } catch {} }
    });
    wc.on('update-target-url', (_e, url) => {
      if (this.onTargetUrl) { try { this.onTargetUrl(t.id, url); } catch {} }
    });
    wc.on('dom-ready', () => { if (t.pendingVisit && t.pendingVisit.domReadyTs == null) t.pendingVisit.domReadyTs = nowEpoch(); });
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (isMainFrame) this.onFail(t, code, desc, url);
      // Cert-gate handoff: main-frame TLS failures on the ACTIVE tab go to
      // the overlay (main wires onCertGate → CertGate.showFor). The stash
      // (t.certError) rides along; the gate trusts it only when its url's
      // host:port matches this failure's (certgate.certFor). Default
      // rejection stands — this never un-fails the load.
      if (isMainFrame && isGateableCode(code) && t.id === this.activeId
          && this.onCertGate) {
        try { this.onCertGate(t, code, desc, url); } catch {}
      }
    });
    // Cert identity stash for the gate payload (cert-gate slice): Electron
    // hands over the failing certificate here BEFORE did-fail-load fires.
    // Deliberately NO preventDefault — Electron's default rejection stands;
    // we only remember what failed. error is the Chromium NAME string
    // ('ERR_CERT_AUTHORITY_INVALID', electron.d.ts:347); the gate's
    // isGateableCode accepts both this and did-fail-load's numeric code.
    // Last-error-wins, subresource errors also stash — the gate checks the
    // host:port before trusting it.
    wc.on('certificate-error', (_e, url, error, certificate, _callback) => {
      let subject = null, issuer = null;
      try {
        subject = (certificate && (certificate.subjectName
          || (certificate.subject && certificate.subject.commonName))) || null;
        issuer = (certificate && (certificate.issuerName
          || (certificate.issuer && certificate.issuer.commonName))) || null;
      } catch {}
      t.certError = { url, errorCode: error, subject, issuer };
    });
    wc.on('did-frame-finish-load', (_e, isMainFrame) => { if (!isMainFrame) this.captureSubframes(t); });
    wc.on('found-in-page', (_e, result) => { if (this.onFoundInPage) { try { this.onFoundInPage(t.id, result); } catch {} } });
    if (this.ext) { try { this.ext.addTab(wc, this.win); } catch {} } // extension tab tracking
    // target=_blank / Ctrl+click / window.open → a NEW TAB IN-SESSION, not
    // a native popup: without this handler Electron spawns a chrome-less
    // BrowserWindow OUTSIDE the tab registry — off-shell chrome AND its
    // navigations never fire onNav, so those visits were never captured
    // as facts (found by the operator's Ctrl+click question, 2026-11-30).
    // Issue #34: Chromium's disposition rides in the handler payload —
    // ctrl/middle-click = 'background-tab' (born tab must NOT take the
    // active slot; Chrome parity), plain window.open / target=_blank =
    // 'foreground-tab' (Chrome switches — keep activating), shift+click
    // 'new-window' and 'new-popup' also foreground. Only 'background-tab'
    // births inactive. The opener id still rides (#33): the born tab is
    // opener-born either way — the facade preload is disposition-agnostic.
    wc.setWindowOpenHandler(({ url: openUrl, disposition }) => {
      let bornTabId = null;
      try { bornTabId = this.create(openUrl || null, null, null, null, id, disposition === 'background-tab'); } catch {}
      // #39: record the birth so the opener-side facade's token envelope
      // (chrome:opener-open, arrives a beat later from the shim) can link
      // token → born tab. FIFO + TTL + cap; only unclaimed entries match.
      try { this.recordOpenerOpen(id, openUrl || '', disposition, bornTabId); } catch {}
      return { action: 'deny' };
    });
    wc.on('page-title-updated', (_e, title) => { t.title = title; this.scheduleResolve(t, FRAME_SETTLE_MS); this.push(); this.syncTitle(); });
    wc.on('page-favicon-updated', (_e, icons) => { t.favicon = (icons && icons[icons.length - 1]) || null; this.push(); });
    wc.on('did-start-loading', () => { t.loading = true; this.push(); });
    // Ctrl+wheel zoom — Chromium muscle memory; zoom-changed is Electron's
    // wheel-zoom event (accelerators cover Ctrl +/-/0 separately)
    wc.on('zoom-changed', (_e, dir) => {
      try {
        const step = dir === 'in' ? 0.5 : -0.5;
        wc.setZoomLevel(wc.getZoomLevel() + step);
      } catch {}
    });
    wc.on('did-stop-loading', () => {
      t.loading = false;
      try { const wt = wc.getTitle(); if (wt) t.title = wt; } catch {}
      this.captureSubframes(t);
      this.scheduleResolve(t, FRAME_SETTLE_MS);
      if (this.onPageLoaded) { try { this.onPageLoaded(t.id); } catch {} } // find: re-run post-navigation
      this.push();
      this.syncTitle();
    });

    // background birth (issue #34) skips activate — the born tab stays
    // off-active (a strip entry only) until clicked; everything below
    // (restore/load, push) still runs. All other births stay active.
    if (!background) this.activate(id);
    // Culled sessions restore as flat {url, title} tabs — a URL list, no
    // history entries. Treat those as fresh navigations, not restores.
    const flatUrl = (restore && restore.url && !Array.isArray(restore.entries)) ? restore.url : url;
    if (restore && Array.isArray(restore.entries) && restore.entries.length) {
      const nh = wc.navigationHistory;
      const entries = restore.entries.map((e) => ({ url: e.url, title: e.title || '' }));
      const idx = Math.min(Number.isInteger(restore.index) ? restore.index : entries.length - 1, entries.length - 1);
      if (entries[Math.max(0, idx)] && entries[Math.max(0, idx)].title) {
        t.title = entries[Math.max(0, idx)].title;
      }
      nh.restore({ entries, index: idx }).catch(() => {
        try { wc.loadURL(entries[Math.max(0, idx)].url); } catch {}
      });
    } else if (flatUrl) {
      // load_failed rides the did-fail-load wiring (onFail — single
      // source); this catch only swallows the rejection.
      wc.loadURL(flatUrl).catch(() => {});
    }
    this.push();
    return id;
  }

  onNav(t, url, inPage) {
    // #39: a linked CHILD tab navigated → push its new URL to the opener
    // facade tokens mapped to it (the facade's same-origin location reads
    // answer from this). Before the visitable early-return: an about:blank
    // commit is child state too. Empty-map fast path keeps this free on
    // every main-frame nav of every tab.
    if (this._openerChildren.size > 0) this.pushOpenerChildUrls(t.id, url);
    t.lastMainUrl = url;
    // Fresh per-navigation frame window: frames landing after resolve but
    // before the next main nav are discarded (documented undercount —
    // attribution to either the old or the next visit would be a guess).
    t.frames = null;
    if (!visitable(url)) { return; }
    // The actor stash is consumed by ONE navigation — the one the actor
    // initiated (agent navigateTab / new_tab-with-url); every other
    // navigation is the operator's.
    const actor = t.nextNavActor || 'operator';
    t.nextNavActor = null;
    if (t.pendingVisit) for (const id of t.pendingVisit.timers) clearTimeout(id);
    const pv = t.pendingVisit = {
      url,
      inPage,
      actor,
      domReadyTs: null,
      navTs: Date.now() / 1000,
      timers: [], // resolve schedulings — cleared on nav supersede and at resolve
    };
    pv.timers.push(setTimeout(() => this.resolveVisit(t), TITLE_BUDGET_MS));
  }

  /** Schedule a visit resolution — every trigger (title, stop-loading,
   *  nav budget) rides the settle window; the first to fire wins and the
   *  rest no-op (resolveVisit clears the rest). */
  scheduleResolve(t, ms) {
    if (!t.pendingVisit) return;
    t.pendingVisit.timers.push(setTimeout(() => this.resolveVisit(t), ms));
  }

  /** Main-frame load failure → load_failed event (SessionEvent lane) —
   *  the SINGLE source of that event: the loadURL-rejection emitters were
   *  folded into this wiring (did-fail-load always fires alongside them;
   *  without the fold every failure double-emitted). ERR_ABORTED (-3) is
   *  superseded/stop — navigating away mid-load is browsing, not failure.
   *  The actor stash survives a failed commit (onNav never ran), so the
   *  failing navigation is the one that set it. */
  onFail(t, code, desc, url) {
    if (!Tabs.isRealFailure(code) || !url) return;
    const actor = t.nextNavActor || 'operator';
    t.nextNavActor = null;
    this.log.emit('load_failed', { url, error_code: code, error: String(desc || '').slice(0, 200), actor });
  }

  resolveVisit(t) {
    if (!t.pendingVisit) return;
    const pv = t.pendingVisit;
    t.pendingVisit = null;
    for (const id of pv.timers) clearTimeout(id);
    this.captureSubframes(t);
    const fold = Tabs.foldVisit(pv, t.frames);
    t.frames = null;
    this.log.pageVisited({
      actor: pv.actor || 'operator',
      url: pv.url,
      title: t.title || null,
      visited_at: nowIso(),
      nav_ts: Math.round(pv.navTs * 1000) / 1000,
      session: this.sessionName,
      machine: this.machine,
      in_page: pv.inPage ? true : undefined, // SPA transition (drained as data)
      ...fold,
    });
  }

  flushAll() { for (const t of this.views.values()) this.resolveVisit(t); }

  /** Walk Electron's browser-process WebFrameMain subtree (sees OOPIFs
   *  directly without touching session.webRequest). */
  captureSubframes(t) {
    try {
      const main = t && t.view && t.view.webContents && t.view.webContents.mainFrame;
      if (!main || !Array.isArray(main.framesInSubtree)) return;
      for (const f of main.framesInSubtree) {
        if (f !== main && f.url) Tabs.recordFrame(t, f.url, t.lastMainUrl);
      }
    } catch {}
  }

  // ---- webNavigation-shape enrichment statics (plain-node testable;
  //      the wc.on wiring itself is smoke/live-check covered) ----

  /** ERR_ABORTED (-3) = superseded/stop — not a failure. 0 excluded for
   *  symmetry (did-fail-load never carries it, but the filter documents
   *  intent). */
  static isRealFailure(code) { return code !== -3 && code !== 0; }

  /** Cross-origin subframe host folding. Same-origin frames are app
   *  chrome, not trajectory; opaque/non-http frames (about:blank,
   *  sandboxed, file:// frames) are skipped. */
  static recordFrame(t, url, mainUrl) {
    if (!url) return;
    let f, m;
    try { f = new URL(url); m = mainUrl ? new URL(mainUrl) : null; } catch { return; }
    if (!/^https?:$/.test(f.protocol) || !f.host) return;
    if (m && m.host === f.host) return; // same-origin = app chrome
    if (!t.frames) t.frames = new Map();
    t.frames.set(f.host, true);
  }

  /** Visit-fact enrichment fold: the webNavigation-shape fields a visit
   *  carries, derived from its navigation window. Returns {} when nothing
   *  was observed — facts stay minimal. */
  static foldVisit(pv, frames) {
    const out = {};
    if (pv && pv.inPage) out.in_page = true;
    if (pv && pv.domReadyTs != null) out.dom_ready_ms = Math.max(0, Math.round((pv.domReadyTs - pv.navTs) * 1000));
    if (frames && frames.size) {
      const hosts = [...frames.keys()];
      out.frame_hosts = hosts.slice(0, FRAME_HOST_CAP);
      out.frame_hosts_total = hosts.length;
    }
    return out;
  }

  /** F2 auto-close guard (Chrome transient-download-tab parity, ruled
   *  2026-12-11): a window.open-born tab whose first navigation converts
   *  to a download never commits a document — the tab exists only to
   *  carry the download into custody, so it auto-closes at the detach
   *  point (custody will-download, via the injected seam in main.cjs).
   *  The conditions are STRUCTURAL: opener-born (the window.open path
   *  only) AND zero committed document — a tab with a page in it is
   *  never closed, so same-tab downloads (<a download>, form POST, blob:
   *  exports) are excluded categorically, and the PDF-render path
   *  (which never fires will-download) self-limits the guard. Static so
   *  plain-node tests can pin the truth table without a DOM. */
  static isTransientDownloadTab(t) {
    if (!t || t.openerId == null) return false;
    try { return !t.view.webContents.getURL(); } catch { return false; }
  }

  activate(id) {
    if (!this.views.has(id)) return;
    for (const [tid, t] of this.views) {
      if (tid !== id) { try { this.win.contentView.removeChildView(t.view); } catch {} }
    }
    const t = this.views.get(id);
    try { this.win.contentView.addChildView(t.view); } catch {}
    this.activeId = id;
    if (this.ext) { try { this.ext.selectTab(t.view.webContents); } catch {} } // extension active-tab state
    if (this.onTabActivated) { try { this.onTabActivated(id); } catch {} } // find: retarget + re-run
    this.layout();
    this.push();
    this.syncTitle();
    this.syncShield();
  }

  close(id) {
    const t = this.views.get(id);
    if (!t) return;
    // Snapshot the dying tab BEFORE its view disappears: onto the reopen
    // stack (Ctrl+Shift+T) always, and into _lastTabs for the final-close
    // manifest (a close-all loses every tab otherwise — found live
    // 2026-11-28: closing all tabs serialized []).
    try {
      const nh = t.view.webContents.navigationHistory;
      const snapshot = { entries: nh.getAllEntries().map((e) => ({ url: e.url, title: e.title || '' })), index: nh.getActiveIndex() };
      this.closedStack.unshift(snapshot);
      if (this.closedStack.length > 10) this.closedStack.length = 10;
      if (this.views.size === 1) this._lastTabs = [snapshot];
    } catch {}
    this.resolveVisit(t);
    // #39: opener-facade bookkeeping for the dying tab in EITHER role —
    // as a child: closed push to its opener facade + token purge; as an
    // opener: silent token purge (the opener page is gone; children keep
    // their child-side facade, whose opener.closed reflects via
    // syncOpenerState). Empty-map fast path.
    if (this._openerChildren.size > 0) {
      for (const [token, link] of [...this._openerChildren]) {
        if (link.childTabId === id) { this.sendOpenerChildState(token, true, null); this._openerChildren.delete(token); }
        else if (link.openerTabId === id) this._openerChildren.delete(token);
      }
    }
    this.views.delete(id);
    this.controls.delete(id);
    if (t.openerId != null && this._openerBornCount > 0) this._openerBornCount--;
    if (this.ext) { try { this.ext.removeTab(t.view.webContents); } catch {} } // extension tab tracking
    try { this.win.contentView.removeChildView(t.view); } catch {}
    // cert-gate grant hygiene: the dying webContents' grants die with it
    // (capture the id BEFORE close(); the hook is optional/null-safe)
    try { if (this.onWcDisposed) this.onWcDisposed(t.view.webContents.id); } catch {}
    try { t.view.webContents.close(); } catch {}
    try { if (this.onTabClosed) this.onTabClosed(id); } catch {}
    if (this.activeId === id) {
      const ids = [...this.views.keys()];
      if (ids.length) this.activate(ids[ids.length - 1]);
    }
    if (this.views.size === 0) this.surface.app.quit(); // last tab closed = session closed
    this.push();
  }

  closeActive() { if (this.activeId != null) this.close(this.activeId); }

  /** When a --mg-background session is foregrounded (tray click / second-instance
   *  focus), swap offscreen WebContentsViews to normal onscreen views preserving
   *  tab ids, controls, and navigation history on the same persist:main partition. */
  promoteOnscreen() {
    if (this._revealed) return;
    this._revealed = true;
    const offscreenTabs = [...this.views.values()].filter((t) => t.offscreen);
    if (!offscreenTabs.length) return;
    const prevActive = this.activeId;
    for (const old of offscreenTabs) {
      let restore = null;
      let fallbackUrl = old.lastMainUrl || null;
      try {
        const nh = old.view.webContents.navigationHistory;
        const entries = nh.getAllEntries().map((e) => ({ url: e.url, title: e.title || '' }));
        if (entries.length) restore = { entries, index: nh.getActiveIndex() };
      } catch {}
      if (!fallbackUrl) {
        try { fallbackUrl = old.view.webContents.getURL() || null; } catch {}
      }
      this.resolveVisit(old);
      if (this.ext) { try { this.ext.removeTab(old.view.webContents); } catch {} }
      try { this.win.contentView.removeChildView(old.view); } catch {}
      try { if (this.onWcDisposed) this.onWcDisposed(old.view.webContents.id); } catch {} // cert-gate grants: old wc dies
      try { old.view.webContents.close(); } catch {}
      this.views.delete(old.id);
      if (old.openerId != null && this._openerBornCount > 0) this._openerBornCount--; // recreated below
      this.create(fallbackUrl, restore, null, old.id, old.openerId);
    }
    if (prevActive != null && this.views.has(prevActive)) this.activate(prevActive);
  }

  cycle(dir) {
    const ids = [...this.views.keys()];
    if (!ids.length) return;
    const i = ids.indexOf(this.activeId);
    this.activate(ids[(i + dir + ids.length) % ids.length]);
  }

  // ---- strip reorder (tab-reorder slice, 2026-12-28) ----
  // move_tab_left/right hotkeys and the strip's pointer drag share one model
  // seam. Reorder is CHROME STATE: ONLY the views Map insertion order changes
  // (strip order, jumpToIndex order, list()/push() order). Views/webContents
  // are never recreated or destroyed, per-tab objects are never touched
  // (control state is keyed by id and survives), and the active id never
  // changes. serialize() iterates views.values() and the boot restore loop
  // rebuilds in stored order, so Map insertion order IS the persisted order —
  // no separate order array, no manifest field.

  /** move_tab_left / move_tab_right RUNNERS: move the ACTIVE tab by delta. */
  moveActive(delta) {
    if (this.activeId == null) return false;
    return this.moveTab(this.activeId, delta);
  }

  /** Delta variant: from+delta folded into [0, size-1] (clamps at both ends,
   *  no wrap — Chrome parity). No-op on a single tab. */
  moveTab(id, delta) {
    if (!this.views.has(id) || this.views.size < 2) return false;
    const from = [...this.views.keys()].indexOf(id);
    return this.moveTabTo(id, from + delta);
  }

  /** Absolute-position variant (the strip drag's reorder_tab invoke): index
   *  clamps into [0, size-1]; already-there = no-op. push() afterwards re-
   *  renders the strip (the renderer drag survives pushes by re-keying the
   *  dragged element by tab id). Returns whether the order changed. */
  moveTabTo(id, index) {
    if (!this.views.has(id)) return false;
    const entries = [...this.views.entries()];
    const from = entries.findIndex(([eid]) => eid === id);
    const to = Number.isFinite(Number(index))
      ? Math.max(0, Math.min(entries.length - 1, Math.trunc(Number(index))))
      : from;
    if (to === from) return false;
    const [moved] = entries.splice(from, 1);
    entries.splice(to, 0, moved);
    // Same Map object, rebuilt in the new insertion order — identity stable
    // for holders of tabs.views (custody resolver, extension tracking).
    this.views.clear();
    for (const [k, v] of entries) this.views.set(k, v);
    this.push();
    return true;
  }

  active() { return this.views.get(this.activeId) || null; }

  /** Tab id owning a webContents (extension impl hooks + webRequest routing
   *  speak in webContents; the tab model speaks in ids). */
  idOfWc(wc) {
    for (const [id, t] of this.views) if (t.view.webContents === wc) return id;
    return null;
  }

  navigate(input) {
    const t = this.active();
    if (!t) return;
    const url = toURL(input);
    if (!url) return;
    // load_failed rides the did-fail-load wiring (onFail — single source)
    t.view.webContents.loadURL(url).catch(() => {});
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
      case 'hard_reload': this.hardReload(); return true;
      case 'stop': this.stop(); return true;
      case 'reopen_closed': this.reopenLastClosed(); return true;
      case 'jump': return this.jumpToIndex(args.index);
      case 'jump_last': return this.jumpLast();
      case 'devtools': this.devTools(); return true;
      default: return false;
    }
  }

  // ---- §12.1 control mirror (bridged from the daemon's arbiter) ----

  controlOf(id) {
    const c = this.controls.get(id);
    return (c && c.control) || 'open';
  }

  controlMeta(id) {
    const c = this.controls.get(id);
    if (!c) return null;
    return { control: c.control, useQueued: !!c.useQueued, handback: !!c.handback, reason: c.reason || null };
  }

  /** meta = full {control, useQueued, handback, reason} from applyVerb. */
  setControl(id, meta) {
    if (!this.views.has(id)) return;
    this.controls.set(id, {
      control: meta.control || 'open',
      useQueued: !!meta.useQueued,
      handback: !!meta.handback,
      reason: meta.reason || null,
    });
    this.push();
    this.syncShield();
  }

  /** The operator's late grab note (typed after the take-over landed). */
  setNote(id, reason) {
    const c = this.controls.get(id);
    if (!c) return;
    c.reason = reason || null;
    this.push();
  }

  /** A newly connected daemon owns arbitration — a fresh arbiter knows
   *  nothing of old grants, so the mirror resets to operator on hello. */
  resetControls() {
    this.controls.clear();
    this.push();
    this.syncShield();
  }

  // ---- held-tab fence + banner (ISSUES.md #1.1–#1.3) ----
  // While the ACTIVE tab is agent-held, a transparent shield view stacked
  // ABOVE the page: operator pointer/scroll input lands here (inert) and
  // the shield holds focus so physical keystrokes never reach the page.
  // Agent dispatch is unaffected — fill/press_key/set_files are
  // per-webContents API calls, not focused-window input. The tab strip
  // (top 76px) is NOT fenced: the ⬅ take-over stays one click away (soft
  // lock guards against accidents, not against the operator).
  syncShield() {
    const t = this.active();
    const held = !!(t && this.controlOf(t.id) === 'agent');
    // Status bubble (status-bubble slice): the held flip is ITS hide signal
    // (the shield owns the surface when held). Optional hook, never throws.
    if (this.onHeldChanged) { try { this.onHeldChanged(held); } catch {} }
    if (held) {
      if (!this.shield) {
        this.shield = this.surface.view.createShield();
        // Registry-driven gate (held-hotkeys slice; the glue is the
        // DISPATCHER since the #38 fix): resolve the key against the
        // EFFECTIVE keymap FIRST, then decide. Blocked action keys are
        // consumed with a chip push; ALLOWED action keys are consumed
        // here and dispatched to the action's own runner via
        // this.shieldDispatch (main.cjs seam) — Linux menu accelerators
        // fire from the renderer-UNHANDLED callback and held.html's DOM
        // guard eats exactly those keys, so the 12-28 "pass to the
        // accelerator path" wiring let every allow hotkey die silently
        // (issue #38, root cause measured 2026-12-29/30). held.html's
        // DOM guard STAYS as the belt: if this glue ever fails to
        // consume, the guard still fences the key from the page —
        // fail-safe direction: a dead key, never a stray keystroke into
        // the held page. The R4 mount race (allow keys firing during the
        // shield-mount → held.html-load window) is closed by
        // construction: dispatch works from shield-mount time, with no
        // held.html involvement. Everything else (keyUp, unknown/unbound
        // keys, extension-command accelerators) stays consumed silently,
        // the old absolute-fence behavior as fail-safe. The
        // dispatch/consume classification lives in keymap.cjs (pure,
        // truth-table tested).
        // CONSUME = EVENT.preventDefault: before-input-event carries
        // preventDefault on the EVENT — a call on the input object throws
        // (found live 2026-12-28: the blanket fence's input.preventDefault()
        // was a silent no-op inside its try/catch; focus + held.html's DOM
        // guard carried the old fence).
        this.shield.webContents.on('before-input-event', (e, input) => {
          try {
            const match = keymap.resolveKeymapMatch(this.keymapMap, input);
            const decision = keymap.shieldKeyDecision(input, match ? match.action : null);
            if (decision.verdict === 'dispatch') {
              // Consume synchronously FIRST (the before-input-event
              // contract), then invoke the menu item's own runner.
              e.preventDefault();
              if (this.shieldDispatch) this.shieldDispatch(match.action);
              return;
            }
            e.preventDefault();
            if (decision.indicate) {
              this.pushHotkeyBlocked({
                action: match.action,
                label: keymap.labelFor(match.action),
                binding: keymap.displayAccelerator(match.binding),
              });
            }
          } catch {}
        });
      }
      const reason = this.controlMeta(t.id).reason;
      if (!this._shieldLoaded || reason !== this._shieldReason) {
        this._shieldReason = reason;
        this._shieldLoaded = true;
        const opts = reason ? { query: { reason } } : {};
        try { this.shield.webContents.loadFile(path.join(__dirname, 'chrome', 'held.html'), opts); } catch {}
      }
      try { this.win.contentView.removeChildView(this.shield); } catch {}
      try { this.win.contentView.addChildView(this.shield); } catch {} // re-add = topmost
      // Bound ON MOUNT (F1, 12-11 UX review): a shield created by setControl
      // (daemon `use` on the already-active tab) never rode a layout() — it
      // sat 0×0 until the next activate/resize, and pointer/wheel hit-tests
      // fell through the unbounded view straight into the held page. Mount-
      // time bounds close that window; layout() keeps tracking it after.
      try { this.shield.setBounds(Tabs.pageBoundsFor(this.win.getContentBounds())); } catch {}
      try { this.shield.webContents.focus(); } catch {}
    } else if (this.shield) {
      try { this.win.contentView.removeChildView(this.shield); } catch {}
      this._shieldReason = null;
      this._shieldLoaded = false; // re-show reloads the banner (fresh reason)
      if (t) try { t.view.webContents.focus(); } catch {} // give the page input back
    }
  }

  /** Tab summaries for the daemon/agent (push() reuses this). */
  list() {
    const tabs = [];
    for (const t of this.views.values()) {
      let url = null;
      try { url = t.view.webContents.getURL() || null; } catch {}
      const meta = this.controlMeta(t.id) || { control: 'open', useQueued: false, handback: false, reason: null };
      tabs.push({
        id: t.id,
        title: t.title || url || 'New tab',
        url,
        loading: t.loading,
        active: t.id === this.activeId,
        control: meta.control,
        controlReason: meta.reason,
        useQueued: meta.useQueued,
        handback: meta.handback,
        // F1 introspection (12-11 UX review): agent-visible fence state —
        // true when the fencing shield covers THIS tab (the ACTIVE
        // agent-held tab only; syncShield mounts it exactly then). The
        // 12-11 wheel leak was invisible from the agent side because
        // shield state existed nowhere in the verb output.
        fenced: !!(this.shield && t.id === this.activeId && this.controlOf(t.id) === 'agent'),
      });
    }
    return { tabs, activeId: this.activeId, session: this.sessionName };
  }

  // ---- agent introspection (ungated — RFC-013 §12.4) ----

  // Dead-target payload (issue #5): a dispatch miss must close the
  // recovery loop itself. Refs (data-mg-ref attrs) die on re-render or
  // re-snapshot — the agent's move is a fresh snapshot; a raw CSS
  // selector matching nothing is a DIFFERENT failure (element genuinely
  // gone / wrong selector). Returns the distinction + orientation
  // (refs alive, title, url) so the agent can tell which world it is in.
  // Returned as a {ok:false,...} object by fill/click; thrown-path verbs
  // (press_key/set_files) surface error+orientation in the message.
  static MISS_JS = `((sel) => {
    const isRef = String(sel).indexOf('[data-mg-ref="') === 0;
    const alive = document.querySelectorAll('[data-mg-ref]').length;
    const refName = String(sel).replace('[data-mg-ref="', '').replace('"]', '');
    const why = isRef
      ? 'stale ref ' + refName + ' (' + alive + ' ref(s) alive now) — refs die on re-render or re-snapshot: run snapshot again'
      : 'no element matches selector ' + sel;
    return {
      ok: false,
      error: why,
      staleRef: isRef || undefined,
      refsAlive: alive,
      title: document.title,
      url: location.href,
    };
  })`;

  static isRef(target) {
    return /^e\d+$/.test(String(target || ''));
  }

  resolveRef(target) {
    const s = String(target || '');
    if (Tabs.isRef(s)) return '[data-mg-ref="' + s + '"]';
    return s; // raw CSS selector
  }

  /** Issue #28: does this click ride the real-input path? An explicit
   *  opts.real wins; otherwise refs (snapshot artifacts on interactive
   *  elements) default real — WhatsApp-class rows need a trusted pointer
   *  sequence — and raw CSS selectors stay synthetic el.click(). */
  static wantsReal(target, opts = {}) {
    if (opts.real !== undefined) return !!opts.real;
    return Tabs.isRef(target);
  }

  /** The CDP Input.dispatchMouseEvent sequence for one click at (cx,cy).
   *  `button:'left'` on pressed/released is load-bearing: it defaults to
   *  'none', which generates pointer events but NO click (the classic
   *  silent no-op). mouseMoved first so pointerover/enter hydrate before
   *  the press. LIVE FINDING (2026-12-01, scratch-realclick): CDP input is
   *  delivered on MAPPED windows and SILENTLY DROPPED on unmapped ones
   *  (--mg-background boots, issue #27 v3) — the commands resolve but no
   *  event reaches the page. It stays as the mapped fallback leg; the
   *  primary leg is SEND_STEPS below. */
  static CLICK_STEPS(cx, cy) {
    return [
      { type: 'mouseMoved', x: cx, y: cy },
      { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1, buttons: 1 },
      { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1, buttons: 0 },
    ];
  }

  /** The webContents.sendInputEvent sequence for one click at (cx,cy) —
   *  the SAME pipeline press_key's real keystrokes ride, which is proven
   *  to deliver on unmapped windows (the #28 Enter probe arrived as a
   *  real keydown on the parked background WhatsApp session). No
   *  debugger attach, so no DevTools contention either. Coordinates are
   *  viewport CSS pixels, same space as getBoundingClientRect. */
  static SEND_STEPS(cx, cy) {
    return [
      { type: 'mouseMove', x: cx, y: cy },
      { type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 },
      { type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 },
    ];
  }

  /** Sentinel for real-dispatch delivery: records the next TRUSTED
   *  pointerdown (capture phase, once) with its client coordinates.
   *  Installed before dispatch, polled after — synthetic clicks have
   *  isTrusted=false and never light it, so "delivered" is measured, not
   *  assumed (the bare {ok:true} that lied is what this issue is about). */
  static buildInputProbeJs() {
    return `(() => {
      window.__mgInputProbe = null;
      document.addEventListener('pointerdown', (e) => {
        if (!e.isTrusted) return;
        window.__mgInputProbe = { x: e.clientX, y: e.clientY, t: Date.now() };
      }, { capture: true, once: true });
      return { ok: true };
    })()`;
  }

  /** Poll the sentinel for up to 500ms (input events are renderer-loop
   *  tasks, not ordered against the next executeJavaScript) and grade
   *  delivery: a probe at the dispatched coordinates (±2px tolerance for
   *  rounding) = the pointer truly landed on our aim. */
  static buildProbeWaitJs(cx, cy) {
    return `(() => new Promise((resolve) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const probe = window.__mgInputProbe;
        if (probe || Date.now() - t0 > 500) {
          clearInterval(iv);
          if (!probe) return resolve({ delivered: false });
          resolve({ delivered: true, x: probe.x, y: probe.y,
            onTarget: Math.abs(probe.x - ${cx}) <= 2
                   && Math.abs(probe.y - ${cy}) <= 2 });
        }
      }, 40);
    }))()`;
  }

  /** Issue #28: in-page probe that resolves the click target BEFORE any
   *  input is dispatched — scroll into view, then the bounding-box rect
   *  the shell converts to CDP coordinates. Static so plain-node tests
   *  can pin the contract (escaping, miss payload, zero-size guard)
   *  without a DOM, same style as buildQueryJs/buildWaitJs. */
  static buildClickProbeJs(sel) {
    return `(() => {
      const el = document.querySelector(${JSON.stringify(String(sel))});
      if (!el) return (${Tabs.MISS_JS})(${JSON.stringify(String(sel))});
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      if (!(r.width > 0) || !(r.height > 0)) {
        return { ok: false, zeroSize: true,
          error: 'element has a zero-size rect (display:none or not laid out)',
          title: document.title, url: location.href };
      }
      return { ok: true, tag: el.tagName.toLowerCase(),
        x: r.x, y: r.y, width: r.width, height: r.height };
    })()`;
  }

  async snapshot(tab) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    // Marked-element walker (composition-spike shape): interactive elements
    // get data-mg-ref attrs; refs die on navigation — re-snapshot after any
    // page change. Main frame only in slice 3a (iframes = M5/CDP parity).
    const js = `(() => {
      document.querySelectorAll('[data-mg-ref]').forEach((e) => e.removeAttribute('data-mg-ref'));
      const sel = 'a,button,[role=button],input,select,textarea,[contenteditable]';
      const out = [];
      let n = 0;
      for (const el of document.querySelectorAll(sel)) {
        if (++n > 150) break;
        const ref = 'e' + n;
        el.setAttribute('data-mg-ref', ref);
        out.push({
          ref,
          tag: el.tagName.toLowerCase(),
          // labels before values: a checkbox's .value is the meaningless
          // "on" — aria-label says what it actually is
          name: String(el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.value || '').trim().slice(0, 60),
          value: String(el.value ?? ''),
          href: el.href || null,
          // selection state (F8): chips/radios/checkboxes are verifiable
          checked: (typeof el.checked === 'boolean') ? el.checked
            : (el.getAttribute('aria-checked') === 'mixed' ? 'mixed' : el.getAttribute('aria-checked') === 'true'),
          pressed: el.getAttribute('aria-pressed'),
          selected: el.getAttribute('aria-selected') === 'true' ? true : undefined,
          disabled: (el.disabled === true || el.getAttribute('aria-disabled') === 'true') ? true : undefined,
        });
      }
      return { title: document.title, url: location.href, entries: out, text: String(document.body ? document.body.innerText : '').slice(0, 2000) };
    })()`;
    return t.view.webContents.executeJavaScript(js);
  }

  async content(tab) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    return t.view.webContents.executeJavaScript('document.body ? document.body.innerText : ""');
  }

  // ---- raw-DOM query (issue #2): CSS selector -> matched elements with
  // attributes + text. The a11y snapshot structurally cannot see data-*
  // attributes (WhatsApp Web's per-message data-id — the delta-detection
  // key for scraper v2) or virtualized-list rows; this is the targeted
  // read half of the deferred CDP-snapshot idea. BOUNDED by design (rows,
  // per-row text/html, attr names, attr values) — a selector read, not a
  // raw JS-eval surface. Ungated like snapshot/content (RFC-013 §12.4).
  static QUERY_DEFAULT_ATTRS = ['data-id', 'id', 'role', 'aria-label'];

  /** Static so plain-node tests can assert the bounds/escaping without a
   *  DOM (the generated JS runs via executeJavaScript). */
  static buildQueryJs(selector, opts = {}) {
    const lim = Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, 500) : 50;
    const attrs = (Array.isArray(opts.attrs) && opts.attrs.length)
      ? opts.attrs.map((a) => String(a)).filter((a) => a && a.length <= 128).slice(0, 16)
      : Tabs.QUERY_DEFAULT_ATTRS;
    return `(() => {
      let matches;
      try { matches = document.querySelectorAll(${JSON.stringify(String(selector))}); }
      catch (e) { return { ok: false, error: 'invalid selector: ' + String((e && e.message) || e).slice(0, 160) }; }
      const attrNames = ${JSON.stringify(attrs)};
      const wantHtml = ${opts.html ? 'true' : 'false'};
      const lim = ${lim};
      const out = [];
      let total = 0;
      for (const el of matches) {
        total++;
        if (out.length >= lim) continue;
        const attrs = {};
        for (const a of attrNames) {
          if (el.hasAttribute(a)) attrs[a] = String(el.getAttribute(a)).slice(0, 200);
        }
        const row = {
          // a live snapshot ref, if this element was marked — the agent can
          // click/fill it directly without re-snapshotting
          ref: el.getAttribute('data-mg-ref') || undefined,
          tag: el.tagName.toLowerCase(),
          text: String(el.innerText || '').trim().slice(0, 300) || undefined,
          attrs,
        };
        if (wantHtml) row.html = String(el.outerHTML).slice(0, 2000);
        out.push(row);
      }
      return {
        title: document.title, url: location.href,
        count: total, returned: out.length, truncated: total > out.length,
        matches: out,
      };
    })()`;
  }

  async query(tab, selector, opts = {}) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    return t.view.webContents.executeJavaScript(Tabs.buildQueryJs(selector, opts));
  }

  // ---- wait_for (issue #4): settle/await before snapshot. SPAs re-render
  // asynchronously after every dispatch; without this the agent's only
  // recovery is guess-and-re-snapshot loops (WhatsApp chat-list collapse
  // killed refs between snapshot and click). One executeJavaScript that
  // returns a POLLING promise (250ms tick) — resolves when the condition
  // holds, returns a structured {ok:false, timedOut} on expiry. Ungated
  // like query/content: it only READS, it never inputs. Static builder
  // plain-node-testable, same contract style as buildQueryJs.
  static WAIT_MAX_TIMEOUT_S = 60;
  static WAIT_MAX_QUIET_S = 30;
  static WAIT_MAX_TEXT = 500;

  /** kind: 'text' | 'text-gone' | 'selector' | 'quiet'; value: needle /
   *  CSS selector / quiet seconds; timeout: overall budget (s). */
  static buildWaitJs(kind, value, timeoutS) {
    const timeout = Number.isFinite(timeoutS) && timeoutS > 0
      ? Math.min(timeoutS, Tabs.WAIT_MAX_TIMEOUT_S) : 20;
    const needle = JSON.stringify(String(value ?? '').slice(0, Tabs.WAIT_MAX_TEXT));
    let condJs;
    if (kind === 'text' || kind === 'text-gone') {
      condJs = `(() => { const t = document.body ? document.body.innerText : '';
        return t.includes(${needle}) ${kind === 'text-gone' ? '=== false' : '=== true'}; })()`;
    } else if (kind === 'selector') {
      condJs = `(() => { try { return document.querySelector(${needle}) !== null; }
        catch (e) { return { invalid: String((e && e.message) || e).slice(0, 160) }; } })()`;
    } else if (kind === 'quiet') {
      const quietMs = Math.round(Math.min(Number(value) > 0 ? Number(value) : 2,
        Tabs.WAIT_MAX_QUIET_S) * 1000);
      return `(() => new Promise((resolve) => {
        const t0 = Date.now();
        const deadline = t0 + ${Math.round(timeout * 1000)};
        let lastMutation = t0;
        const obs = new MutationObserver(() => { lastMutation = Date.now(); });
        obs.observe(document.documentElement, { subtree: true, childList: true,
          characterData: true, attributes: true });
        const iv = setInterval(() => {
          if (Date.now() - lastMutation >= ${quietMs}) {
            clearInterval(iv); obs.disconnect();
            resolve({ ok: true, waitedMs: Date.now() - t0, condition: 'quiet' });
          } else if (Date.now() >= deadline) {
            clearInterval(iv); obs.disconnect();
            resolve({ ok: false, timedOut: true, waitedMs: Date.now() - t0,
              error: 'page never went quiet (still mutating) — live SPAs may never settle' });
          }
        }, 150);
      }))()`;
    } else {
      throw new Error('unknown wait condition: ' + String(kind));
    }
    return `(() => new Promise((resolve) => {
      const t0 = Date.now();
      const deadline = t0 + ${Math.round(timeout * 1000)};
      const iv = setInterval(() => {
        let hit;
        try { hit = ${condJs}; } catch (e) { hit = false; }
        if (hit && !hit.invalid) {
          clearInterval(iv);
          resolve({ ok: true, waitedMs: Date.now() - t0, condition: ${JSON.stringify(kind)} });
        } else if (hit && hit.invalid) {
          clearInterval(iv);
          resolve({ ok: false, error: 'invalid selector: ' + hit.invalid });
        } else if (Date.now() >= deadline) {
          clearInterval(iv);
          resolve({ ok: false, timedOut: true, waitedMs: Date.now() - t0,
            condition: ${JSON.stringify(kind)},
            error: ${JSON.stringify(kind)} + ' not satisfied within ${timeout}s' });
        }
      }, 250);
    }))()`;
  }

  async waitFor(tab, kind, value, timeoutS) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    return t.view.webContents.executeJavaScript(Tabs.buildWaitJs(kind, value, timeoutS));
  }

  // ---- gated dispatch (agent-held tabs only — Runtime path, §12.4) ----

  async fill(tab, target, value) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    const sel = this.resolveRef(target);
    const js = `(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return (${Tabs.MISS_JS})(${JSON.stringify(sel)});
      el.focus();
      const value = ${JSON.stringify(String(value))};
      // NATIVE value setter (F5): a direct .value write is invisible to
      // React's value tracker — the synthetic input event dedupes against
      // the tracker and the next render silently reverts the DOM. Writing
      // through the prototype setter records the change, so framework
      // state commits for controlled inputs.
      const tag = el.tagName;
      const proto = tag === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype
        : tag === 'SELECT' ? window.HTMLSelectElement.prototype
        : window.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, value); else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, len: String(el.value ?? '').length, tag: tag.toLowerCase() };
    })()`;
    return t.view.webContents.executeJavaScript(js);
  }

  /** Issue #28: click with two dispatch paths. Synthetic el.click() (the
   *  old behavior — only a DOM click event, silently ignored by apps that
   *  activate on pointer events, WhatsApp Web rows being the victim) and
   *  REAL input: CDP Input.dispatchMouseEvent at the element's center,
   *  which Chromium delivers through the same trusted pipeline as a
   *  physical mouse (isTrusted pointerdown/mousedown/pointerup/mouseup/
   *  click). Refs default real, selectors synthetic; opts.real overrides
   *  (see wantsReal). The synthetic click stays as fallback when the real
   *  path cannot dispatch (debugger held by DevTools, zero-size rect) —
   *  reported as mode 'synthetic-fallback' so the agent knows which world
   *  it is in. The result's `mode` + hit-check exist because the old
   *  {ok:true} lied: five probe ticks reported ok on clicks that never
   *  switched the pane. */
  async click(tab, target, opts = {}) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    const sel = this.resolveRef(target);
    if (!Tabs.wantsReal(target, opts)) return this.syntheticClick(t, sel);
    return this.realClick(t, sel);
  }

  /** The legacy path, kept verbatim for buttons that only listen for
   *  `click` and as the fallback when real dispatch is unavailable.
   *  fallbackReason non-null marks a real-path fallback. */
  async syntheticClick(t, sel, fallbackReason = null) {
    const js = `(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return (${Tabs.MISS_JS})(${JSON.stringify(sel)});
      el.scrollIntoView({ block: 'center' });
      el.click();
      return { ok: true };
    })()`;
    const res = await t.view.webContents.executeJavaScript(js);
    if (res && res.ok && fallbackReason) {
      return { ...res, mode: 'synthetic-fallback', reason: fallbackReason };
    }
    if (res && res.ok) return { ...res, mode: 'synthetic' };
    return res;
  }

  /** Pure-JS scroll for containers (virtualized SPAs like WhatsApp's
   *  #pane-side where rows use CSS transform: translateY and ignore
   *  scrollIntoView / PageDown). Never involves the compositor — safe in
   *  --background sessions without mapping the window. */
  static buildScrollJs(selector, { top, by } = {}) {
    const selExpr = selector
      ? `document.querySelector(${JSON.stringify(String(selector))})`
      : '(document.scrollingElement || document.documentElement)';
    const topExpr = Number.isFinite(top) ? String(Number(top)) : 'null';
    const byExpr = Number.isFinite(by) ? String(Number(by)) : 'null';
    return `(() => {
      const el = ${selExpr};
      if (!el) return (${Tabs.MISS_JS})(${JSON.stringify(String(selector || ''))});
      const topVal = ${topExpr};
      const byVal = ${byExpr};
      if (topVal !== null) el.scrollTop = topVal;
      else if (byVal !== null) el.scrollTop += byVal;
      if (typeof el.dispatchEvent === 'function' && typeof Event === 'function') {
        el.dispatchEvent(new Event('scroll'));
      }
      return {
        ok: true,
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    })()`;
  }

  async scroll(tab, selector, opts = {}) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    const sel = selector ? this.resolveRef(selector) : null;
    const wc = t.view.webContents;
    const res = await wc.executeJavaScript(Tabs.buildScrollJs(sel, opts));
    if (res && res.ok) {
      // Wait for 2 animation frames (250ms cap) so virtualized list handlers
      // (rAF / IntersectionObserver, e.g. WhatsApp #pane-side) commit the new
      // viewport rows before the caller queries the DOM.
      try {
        await wc.executeJavaScript(`new Promise((resolve) => {
          let done = false;
          const finish = () => { if (!done) { done = true; resolve(true); } };
          const timer = setTimeout(finish, 250);
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); finish(); }));
          } else {
            clearTimeout(timer);
            finish();
          }
        })`);
      } catch {}
    }
    return res;
  }

  /** Real-input click (issue #28). Sequence: in-page probe (resolve,
   *  scroll, rect) → trusted pointer delivery through a two-leg cascade
   *  (sendInputEvent → CDP Input.dispatchMouseEvent), each leg GRADED by
   *  the trusted-pointerdown sentinel → synthetic el.click() only if
   *  neither leg delivered. NOTHING dispatches until the probe has the
   *  rect, so every fallback here is safe (no partial input); a CDP
   *  sequence that errors mid-flight is reported, never re-fired
   *  synthetically (a synthetic re-fire could double-activate). */
  async realClick(t, sel) {
    const wc = t.view.webContents;
    const probe = await wc.executeJavaScript(Tabs.buildClickProbeJs(sel));
    if (!probe || probe.ok === false) {
      if (probe && probe.zeroSize) {
        return this.syntheticClick(t, sel, 'real dispatch unavailable: ' + probe.error);
      }
      return probe; // miss payload (stale ref / no match) — nothing to click
    }
    const cx = Math.round(probe.x + probe.width / 2);
    const cy = Math.round(probe.y + probe.height / 2);
    await wc.executeJavaScript(Tabs.buildInputProbeJs());
    // Leg 1 — sendInputEvent (unmapped-safe; press_key's pipeline)
    for (const step of Tabs.SEND_STEPS(cx, cy)) wc.sendInputEvent(step);
    let graded = null;
    try { graded = await wc.executeJavaScript(Tabs.buildProbeWaitJs(cx, cy)); } catch {}
    let via = 'send-input';
    // Leg 2 — CDP Input.dispatchMouseEvent (mapped fallback; live finding
    // 2026-12-01: silently dropped on unmapped windows — commands resolve,
    // nothing arrives)
    if (!graded || !graded.delivered) {
      let cdpDispatched = 0;
      try {
        if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
        for (const step of Tabs.CLICK_STEPS(cx, cy)) {
          await wc.debugger.sendCommand('Input.dispatchMouseEvent', step);
          cdpDispatched++;
        }
        graded = await wc.executeJavaScript(Tabs.buildProbeWaitJs(cx, cy));
        via = 'cdp-input';
      } catch (e) {
        if (cdpDispatched >= 1) {
          // partial CDP sequence — never re-fire synthetically on top of
          // a possibly-landed press (double-activation)
          return { ok: false, mode: 'real-partial', via, dispatched: cdpDispatched,
            x: cx, y: cy, error: 'pointer sequence interrupted after '
              + cdpDispatched + ' step(s): ' + String((e && e.message) || e).slice(0, 160) };
        }
        return this.syntheticClick(t, sel, 'real dispatch unavailable: '
          + String((e && e.message) || e).slice(0, 160));
      }
      if (!graded || !graded.delivered) {
        return this.syntheticClick(t, sel,
          'real dispatch not deliverable (no trusted pointerdown arrived at '
          + cx + ',' + cy + ' via send-input or CDP input)');
      }
    }
    // Hit-check (best effort, never degrades ok): did the pointer land
    // where we aimed? elementFromPoint is the same hit-test the browser
    // used for the dispatched events. hitTarget compares against the
    // target — undefined when the click re-rendered it away (pane swaps
    // kill the row; that is SUCCESS, not a miss).
    let verify = null;
    try {
      verify = await wc.executeJavaScript(`(() => {
        const p = ${JSON.stringify({ cx, cy, sel })};
        const hit = document.elementFromPoint(p.cx, p.cy);
        if (!hit) return { hit: false };
        const out = { hit: true, hitTag: hit.tagName.toLowerCase() };
        const el = document.querySelector(p.sel);
        if (el) out.hitTarget = hit === el || el.contains(hit);
        return out;
      })()`);
    } catch {}
    return { ok: true, mode: 'real', via,
      delivered: !!(graded && graded.onTarget),
      x: cx, y: cy, tag: probe.tag,
      ...(verify || {}), url: (() => { try { return wc.getURL() || null; } catch { return null; } })() };
  }

  /** In-place navigation of ONE tab (ISSUES.md #2.1, F1): the held tab's
   *  URL changes without touching control, the tab set, or history order.
   *  Refs die on navigation as documented — re-snapshot after. The actor
   *  is stashed onto the tab: the first navigation this loadURL triggers
   *  records it in the visit fact (trajectory provenance). */
  async navigateTab(tab, input, actor) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    const url = toURL(input);
    if (!url) throw new Error('cannot parse URL: ' + String(input).slice(0, 120));
    t.nextNavActor = actor || 'agent';
    try {
      await t.view.webContents.loadURL(url); // resolves on did-finish-load
    } catch (e) {
      // loadURL rejects on ERR_ABORTED too (stop / client redirect) —
      // the thrown error reports honestly to the agent (it re-snapshots
      // to see where it landed); the EVENT rides did-fail-load → onFail
      // (single source, carries the stashed actor + error_code).
      throw new Error('navigation failed: ' + String((e && e.message) || e).slice(0, 160));
    }
    let finalUrl = null;
    try { finalUrl = t.view.webContents.getURL() || null; } catch {}
    return { ok: true, url: finalUrl || url, requested: url };
  }

  /** Focus a snapshot-ref/CSS target so keystrokes land there (press_key's
   *  `target` — synthetic el.click() does not move DOM focus). */
  async focusTarget(tab, target) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    const sel = this.resolveRef(target);
    const js = `(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return (${Tabs.MISS_JS})(${JSON.stringify(sel)});
      el.scrollIntoView({ block: 'center' });
      el.focus();
      return { ok: true, tag: el.tagName.toLowerCase(), focused: document.activeElement === el };
    })()`;
    return t.view.webContents.executeJavaScript(js);
  }

  // ---- press_key (ISSUES.md #2.2, F3): REAL keystrokes via sendInputEvent
  // — reaches React/slider-bound inputs that ignore synthetic value-sets.
  // Events are per-webContents (unaffected by the fencing shield) and land
  // in the page's document.activeElement (or `target`, focused first).
  static KEY_ALIASES = {
    enter: 'Enter', tab: 'Tab', esc: 'Escape', escape: 'Escape',
    space: 'Space', spacebar: 'Space', backspace: 'Backspace',
    del: 'Delete', delete: 'Delete', insert: 'Insert',
    up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
    pageup: 'PageUp', pagedown: 'PageDown', home: 'Home', end: 'End',
  };
  static MODIFIER_ALIASES = { ctrl: 'control', control: 'control', shift: 'shift', alt: 'alt', meta: 'meta', super: 'super', cmd: 'super', command: 'super' };

  async pressKey(tab, key, modifiers, target) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    const raw = String(key ?? '').trim();
    if (!raw) throw new Error('key is required (e.g. "Enter", "a", "ArrowLeft")');
    let keyCode = raw;
    if (raw.length > 1) keyCode = Tabs.KEY_ALIASES[raw.toLowerCase()] || raw;
    const mods = [];
    for (const m of (Array.isArray(modifiers) ? modifiers : [])) {
      const norm = Tabs.MODIFIER_ALIASES[String(m).toLowerCase()];
      if (!norm) throw new Error('unknown modifier: ' + m + ' (control|shift|alt|meta)');
      if (!mods.includes(norm)) mods.push(norm);
    }
    let focusInfo = null;
    if (target) {
      focusInfo = await this.focusTarget(tab, target);
      if (!focusInfo.ok) throw missError(focusInfo);
    }
    const wc = t.view.webContents;
    if (raw.length === 1 && mods.length === 0) {
      wc.sendInputEvent({ type: 'char', keyCode: raw }); // printable text input
    } else {
      wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers: mods });
      wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers: mods });
    }
    return { ok: true, key: keyCode, modifiers: mods, focused: focusInfo ? focusInfo.focused : undefined };
  }

  // ---- set_files (ISSUES.md #2.3, F2): file inputs via CDP
  // DOM.setFileInputFiles — scripts cannot set <input type=file> (readonly
  // to JS), so this rides webContents.debugger. Chromium fires the
  // input/change events natively after the set, so upload handlers run.
  async setFiles(tab, target, paths, index) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    const sel = this.resolveRef(target);
    const idx = Number.isInteger(index) && index >= 0 ? index : 0;
    const abs = (Array.isArray(paths) ? paths : []).map((p) => path.resolve(String(p)));
    if (!abs.length) throw new Error('set_files needs at least one path');
    for (const p of abs) {
      let st = null;
      try { st = fs.statSync(p); } catch {}
      if (!st) throw new Error('no such file: ' + p);
      if (st.isDirectory()) throw new Error('not a file (directory): ' + p);
    }
    const wc = t.view.webContents;
    try {
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    } catch (e) {
      throw new Error('debugger attach failed (DevTools open on this tab? only one client allowed): '
        + String((e && e.message) || e).slice(0, 120));
    }
    // pre-check the target in the page — honest errors, no CDP guessing
    const check = await wc.executeJavaScript(`(() => {
      const els = document.querySelectorAll(${JSON.stringify(sel)});
      const el = els[${idx}];
      if (!el) return (${Tabs.MISS_JS})(${JSON.stringify(sel)});
      if (el.tagName !== 'INPUT' || String(el.type || '').toLowerCase() !== 'file')
        return { error: 'not a file input: ' + el.tagName.toLowerCase() + '[' + String(el.type || '') + ']' };
      el.scrollIntoView({ block: 'center' });
      return { ok: true, multiple: !!el.multiple };
    })()`);
    if (check && check.error) throw missError(check);
    if (!check.multiple && abs.length > 1) abs.length = 1; // single-file input
    await wc.debugger.sendCommand('DOM.enable');
    await wc.debugger.sendCommand('DOM.getDocument', { depth: 0 }); // init the DOM agent's node map — requestNode fails without it
    const ev = await wc.debugger.sendCommand('Runtime.evaluate', {
      expression: `document.querySelectorAll(${JSON.stringify(sel)})[${idx}]`,
      returnByValue: false,
    });
    const objectId = ev && ev.result && ev.result.objectId;
    if (!objectId) throw new Error('could not resolve the input via CDP');
    const rn = await wc.debugger.sendCommand('DOM.requestNode', { objectId });
    await wc.debugger.sendCommand('DOM.setFileInputFiles', { files: abs, nodeId: rn.nodeId });
    const after = await wc.executeJavaScript(`(() => {
      const el = document.querySelectorAll(${JSON.stringify(sel)})[${idx}];
      return { count: (el.files || []).length, names: [...(el.files || [])].map((f) => f.name) };
    })()`);
    return { ok: true, files: abs, set: after.count, names: after.names };
  }

  // ---- screenshot (issue #18): tab pixels to a PNG file. CAPTURE PATH
  // (agent-surface slice, empirically chosen 2026-12-28 on scratch
  // sessions): webContents.capturePage reads the view's backing store —
  // NO debugger (the DevTools single-client conflict is gone from this
  // verb), and it is the only path that works on never-mapped
  // --background boots (throttling off, main.cjs #3). The old CDP
  // Page.captureScreenshot path hung waiting for a compositor surface
  // frame on this Electron/Wayland stack (live-verified on mapped AND
  // background scratch), and fromSurface:false variants SEGFAULT the
  // whole shell (probe: any Page.captureScreenshot against a surface-less
  // view kills Electron 45 — the structured bridge timeout never got to
  // reply). capturePage still needs AN ATTACHED view: a non-active tab is
  // DETACHED from the window (activate() removeChildView) and then
  // capturePage never resolves — unthrottling/invalidate do NOT help —
  // so the capture races a budget and fails fast with the honest shape
  // instead of eating the whole 20s bridge budget. Landing zone is the
  // session's screenshots/ dir — ALREADY a custody stream (items.cjs
  // STREAM_DIRS + trigger staged_captures): screenshots drain as
  // Attachment facts like downloads, so a login-flow QR capture becomes
  // part of the trajectory for free. Introspection-class (a LOOK —
  // pixels, not input). Clip is viewport-relative CSS pixels.
  static SHOT_STAMP() {
    return new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  }

  // capturePage resolves in ms when the view is attached; a detached view
  // never resolves — this budget turns that into a fast, honest error
  // (well under the bridge's 20s screenshot budget, so the STRUCTURED
  // tabs-level message reaches the agent, not the generic bridge timeout)
  static SCREENSHOT_CAPTURE_BUDGET_MS = 8000;

  async screenshot(tab, out, clip) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    let rect = null;
    if (Array.isArray(clip)) {
      if (clip.length !== 4 || clip.some((n) => !Number.isFinite(n))) {
        throw new Error('clip needs x,y,width,height (numbers)');
      }
      if (clip[2] <= 0 || clip[3] <= 0) throw new Error('clip width/height must be > 0');
      rect = { x: clip[0], y: clip[1], width: clip[2], height: clip[3] };
    }
    let target = out ? String(out) : null;
    if (target) target = path.resolve(target);
    else {
      const dir = this.screenshotsDir || this.downloadsDir;
      fs.mkdirSync(dir, { recursive: true });
      target = path.join(dir, 'shot-' + Tabs.SHOT_STAMP() + '.png');
    }
    const wc = t.view.webContents;
    const img = await Promise.race([
      wc.capturePage(rect || undefined),
      new Promise((_, rej) => setTimeout(() => rej(new Error(
        'no capture surface: tab ' + tab + ' is inactive (detached from the window)'
        + ' — only the session\'s ACTIVE tab can be captured'
        + ' (--background boots capture their active tab)'
      )), Tabs.SCREENSHOT_CAPTURE_BUDGET_MS)),
    ]);
    if (!img || img.isEmpty()) throw new Error('capture returned no image data');
    const buf = img.toPNG();
    fs.writeFileSync(target, buf);
    return { ok: true, path: target, bytes: buf.length,
      url: (() => { try { return wc.getURL() || null; } catch { return null; } })() };
  }

  // ---- fetch (agent-surface slice #4): the emergent asset-reader trick
  // (navigate to a .js and read it as page text) as a designed verb —
  // page-context fetch via the same execution mechanism content/query
  // use (executeJavaScript). The session's cookies ride along
  // (credentials: 'include'), so authenticated reads work WITHOUT
  // navigation; CORS applies exactly as the page's own fetch would — a
  // cross-origin read needs the server's allow (CORS honesty goes in the
  // skill's verb table — pending row, agent-surface slice §3).
  // DISPATCH-gated: in-page JS can mutate page state
  // (service workers, caches). Result {status, ok, contentType, body,
  // bytes, total, truncated, url} — body capped, truncation honest.
  static FETCH_DEFAULT_MAX = 100000;
  static FETCH_HARD_MAX = 1000000;

  async fetchPage(tab, url, maxBytes) {
    const t = this.views.get(tab);
    if (!t) throw new Error('no such tab ' + tab);
    if (!url || !String(url).trim()) throw new Error('fetch needs a url');
    let cap = Tabs.FETCH_DEFAULT_MAX;
    if (maxBytes != null) {
      const n = Number(maxBytes);
      if (!Number.isFinite(n) || n <= 0) throw new Error('max_bytes must be a positive number');
      cap = Math.min(Math.floor(n), Tabs.FETCH_HARD_MAX);
    }
    const js = `(async () => {
      const r = await fetch(${JSON.stringify(String(url))}, { credentials: 'include' });
      const text = await r.text();
      return { status: r.status, ok: r.ok, contentType: r.headers.get('content-type'),
               body: text.slice(0, ${cap}), total: text.length,
               url: r.url || ${JSON.stringify(String(url))} };
    })()`;
    const res = await t.view.webContents.executeJavaScript(js);
    return { ...res, truncated: res.total > res.body.length,
      bytes: res.body.length };
  }

  // ---- Chromium-parity page verbs (zoom/print/save/inspect) ----

  activeWc() {
    const t = this.active();
    return t ? t.view.webContents : null;
  }

  zoomIn() { const wc = this.activeWc(); if (wc) try { wc.setZoomLevel(wc.getZoomLevel() + 0.5); } catch {} }
  zoomOut() { const wc = this.activeWc(); if (wc) try { wc.setZoomLevel(wc.getZoomLevel() - 0.5); } catch {} }
  zoomReset() { const wc = this.activeWc(); if (wc) try { wc.setZoomLevel(0); } catch {} }

  print() {
    const wc = this.activeWc();
    if (wc) try { wc.print(); } catch {}
  }

  inspectElement() {
    const t = this.active();
    if (!t) return;
    try {
      const b = t.view.getBounds();
      t.view.webContents.inspectElement(Math.floor(b.width / 2), Math.floor(b.height / 2));
    } catch {}
  }

  /** Save-page custody capture (P1): THE single three-mode orchestration
   *  entry. opts = {tab?, name, mode, annotations?} — the operator modal
   *  passes the modal fields (no tab → the active tab; no annotations, R2
   *  has no annotation UI); the agent verb path (P2) passes an explicit tab
   *  + annotation. One webContents.savePage call lands in the session
   *  downloads/ staging dir (R3): MHTML → one event (mode mhtml),
   *  HTMLOnly → one (mode html), HTMLComplete → main (mode html+assets)
   *  PLUS one download_captured per resource file under `<picked-stem>_files`.
   *
   *  Sequence: unique-target pre-pick BEFORE savePage (Chromium's own
   *  ` (1)` suffixing can never collide), await savePage, stat+sha the
   *  main file, THEN enumerate resources — all payloads are prepared
   *  before the first emit, so an enumeration error leaves NO
   *  download_captured at all (a failed save never leaves a partial event
   *  set). Emission order is main first, then resources — the drain
   *  matches resources to their page by event order + filename. Events
   *  carry the custody.cjs download_captured shape plus the R4 provenance
   *  fields (capture/mode) and MINUS the retired `note` key. Actor resolves
   *  from tab control state through ONE resolver — exactly like downloads
   *  do (R4, issue #31: never hardcode a second path).
   *
   *  Failure: savePage rejection or enumeration error → save_page_failed
   *  log event (the load_failed-grade precedent, retagged for this path),
   *  cleanup of what savePage created (partial main file unlinked;
   *  empty/near-empty resources dir removed so the retry gets a fresh
   *  unique target), and the promise REJECTS — the operator path surfaces
   *  it via save_modal_error (main.cjs), the verb path (P2) returns it.
   *  A failed capture never feeds the pane tracker as a success.
   *
   *  Resolves {ok: true, mode, filename, filenames, resources} so the verb
   *  path can correlate. Per-capture pane parity + drain trigger ride the
   *  onSaveCaptured hook (main wires tracker.done + the daemon broadcast
   *  mirror). */
  async savePage(opts = {}) {
    const modeInfo = planner.modeFor(opts.mode); // throws on unknown mode (public contract)
    const tabId = opts.tab != null ? opts.tab : this.activeId;
    const t = this.views.get(tabId);
    if (!t) throw new Error('no such tab ' + tabId);
    let url = null;
    try { url = t.view.webContents.getURL(); } catch {}
    // The name is made mode-correct HERE — the single seam for both entry
    // paths (the modal handler pre-ensures too; idempotent). ensureExt is
    // NOT cosmetic: Chromium APPENDS the type's extension to an
    // extensionless savePage target (found live, P5.3: a verb
    // --name "Verb Bundled" landed on disk as "Verb Bundled.html"), so an
    // un-ensured name would make the event's filename differ from the
    // staged basename — the drain would mint an event-less main fact (no
    // url/sha/capture/mode) and the bundle join would misfire.
    const name = opts.name
      ? planner.ensureExt(opts.name, opts.mode)
      : planner.planName(t.title, url, opts.mode);
    // R3: pre-pick the unique target BEFORE savePage; the resources-dir
    // glob stem derives from the PICKED target (the ` (i)` suffix is part
    // of the bundle stem).
    const { target, resourcesGlob } = planner.planTarget(this.downloadsDir, name);
    const filename = path.basename(target);
    // R4/#31: ONE actor resolver — control state exactly like downloads.
    const actor = this.controlOf(t.id) === 'agent' ? 'agent' : 'operator';
    const capturedAt = nowIso();

    const saveStartedAtMs = Date.now();
    try {
      await t.view.webContents.savePage(target, modeInfo.savePageMode);
    } catch (e) {
      this._failSave({ url, actor, mode: opts.mode, error: e, target, resourcesGlob });
      throw new Error('save_page failed: ' + String((e && e.message) || e).slice(0, 160));
    }
    const durationMs = Date.now() - saveStartedAtMs;

    // Prepare everything BEFORE the first emit (see the failure contract
    // above): main payload (stat/sha best-effort — custody house style).
    let size = null, sha = null;
    try { size = fs.statSync(target).size; sha = await sha256File(target); } catch {}
    const mainEvent = {
      actor,
      filename,
      url,
      size,
      content_type: modeInfo.mime, // R3: the mode's mime, not a filename guess
      mime: modeInfo.mime,
      sha256: sha,
      capture: 'save_page',
      mode: opts.mode,
      annotations: opts.annotations || undefined, // absent when none (P2 rides it)
      captured_at: capturedAt,
      session: this.sessionName,
      machine: this.machine,
    };

    // html+assets: enumerate the resources dir from the PICKED stem — only
    // after the savePage promise resolved (R3: never assume a fixed path).
    const resourceEvents = [];
    let totalSize = (typeof size === 'number') ? size : 0; // main + enumerated resources (best-effort custody: null stats contribute 0)
    if (modeInfo.resources) {
      let files;
      try {
        files = planner.listResourceFiles(path.join(this.downloadsDir, resourcesGlob));
      } catch (e) {
        this._failSave({ url, actor, mode: opts.mode, error: e, target, resourcesGlob });
        throw new Error('save_page resource enumeration failed: ' + String((e && e.message) || e).slice(0, 160));
      }
      for (const abs of files) {
        let rsize = null, rsha = null;
        try { rsize = fs.statSync(abs).size; rsha = await sha256File(abs); } catch {}
        if (typeof rsize === 'number') totalSize += rsize;
        resourceEvents.push({
          actor,
          filename: path.basename(abs), // staged basename — the importer matches events by filename
          url,                          // the PAGE url (R4: no per-resource URL)
          size: rsize,
          content_type: guessMime(path.basename(abs)),
          sha256: rsha,
          capture: 'save_page',
          mode: 'html+assets',
          resource: true,
          path: path.relative(this.downloadsDir, abs), // bundle-relative location
          captured_at: capturedAt,
          session: this.sessionName,
          machine: this.machine,
        });
      }
    }

    // Emit: main first, then resources (drain matching order).
    const filenames = [filename];
    this._emitSaveCapture(mainEvent);
    for (const ev of resourceEvents) {
      this._emitSaveCapture(ev);
      filenames.push(ev.filename);
    }
    // Slice 3 enrichment (handoff #8, FG-7 — 2026-12-28 lane wrote
    // 1,655.7 MB blind): the verb result now carries the sizes the
    // caller already needs to budget disk — size (main file bytes),
    // total_size (main + all enumerated resources), duration_ms (the
    // awaited savePage call), path (absolute staging path of the main
    // file). The download_captured EVENT is unchanged — only the verb
    // result grew.
    return {
      ok: true, mode: opts.mode, filename, filenames,
      resources: resourceEvents.length,
      size, total_size: totalSize, duration_ms: durationMs, path: target,
    };
  }

  /** One emitted save capture = one download_captured + one onSaveCaptured
   *  hook fire (tracker row + daemon broadcast mirror, wired in main.cjs).
   *  Each capture gets its own id — tracker rows are keyed by it. */
  _emitSaveCapture(fields) {
    this.log.emit('download_captured', fields);
    if (this.onSaveCaptured) {
      try {
        this.onSaveCaptured({
          id: crypto.randomUUID(),
          filename: fields.filename,
          size: fields.size,
          sha256: fields.sha256,
          actor: fields.actor,
          url: fields.url,
          mode: fields.mode,
          resource: !!fields.resource,
        });
      } catch {}
    }
  }

  /** Failed-save path: NO download_captured at all + save_page_failed log
   *  event (load_failed-grade precedent, retagged) + cleanup so a retry
   *  gets a fresh unique target: a partial main file is unlinked; a
   *  resources dir holding no regular files (empty or nested-empty-dirs
   *  only) is removed. Resource bytes that genuinely exist are never
   *  destroyed — a partially-written bundle keeps its files (documented
   *  residue; the retry re-picks a target anyway). */
  _failSave({ url, actor, mode, error, target, resourcesGlob }) {
    try { if (fs.statSync(target).isFile()) fs.unlinkSync(target); } catch {}
    try {
      const resDir = path.join(this.downloadsDir, resourcesGlob);
      if (fs.existsSync(resDir) && planner.listResourceFiles(resDir).length === 0) {
        fs.rmSync(resDir, { recursive: true, force: true });
      }
    } catch {}
    this.log.emit('save_page_failed', {
      url,
      actor,
      mode,
      error: 'save_page: ' + String((error && error.message) || error).slice(0, 200),
    });
  }

  // ---- Chromium-parity tab/navigation verbs ----

  jumpToIndex(n) {
    // Ctrl+1..8: the n-th tab in strip order (insertion order)
    const ids = [...this.views.keys()];
    const id = ids[n - 1];
    if (id != null) this.activate(id);
    return id != null;
  }

  jumpLast() {
    // Ctrl+9: the last tab in strip order
    const ids = [...this.views.keys()];
    if (ids.length) this.activate(ids[ids.length - 1]);
    return ids.length > 0;
  }

  reopenLastClosed() {
    // Ctrl+Shift+T: newest closed tab (in-memory stack; a full close
    // quits the shell, so this only revives tabs while ≥1 tab remains)
    const snap = this.closedStack.shift();
    if (!snap) return null;
    return this.create(null, snap);
  }

  hardReload() {
    const t = this.active();
    if (t) try { t.view.webContents.reloadIgnoringCache(); } catch {}
  }

  devTools() {
    // page devtools for the active tab (agent-RPA debugging affordance)
    const t = this.active();
    if (t) try { t.view.webContents.openDevTools({ mode: 'detach' }); } catch {}
  }

  /** Page-area rect inside the window content (the 76px chrome strip
   *  excluded) — single-sourced for layout() and the shield mount so the
   *  fence can never carry stale bounds (F1, 12-11). Static so plain-node
   *  tests can pin the arithmetic. */
  static pageBoundsFor(contentBounds) {
    const b = contentBounds || {};
    return { x: 0, y: HEADER_H, width: b.width || 0, height: Math.max(0, (b.height || 0) - HEADER_H) };
  }

  layout() {
    const t = this.active();
    if (!t) return;
    const pageBounds = Tabs.pageBoundsFor(this.win.getContentBounds());
    t.view.setBounds(pageBounds);
    if (this.shield) this.shield.setBounds(pageBounds); // track the page under it
    if (this.onLayout) { try { this.onLayout(pageBounds); } catch {} } // overlays (download pane)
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

  setSessionMeta(meta) {
    this.sessionMeta = {
      label: normalizeLabel(meta && meta.label),
      scope: (meta && meta.scope) || null,
      keep: !!(meta && meta.keep),
    };
    this.syncTitle();
    this.push();
  }

  push() {
    const state = this.list();
    const byId = new Map(state.tabs.map((t) => [t.id, t]));
    const chromeTabs = state.tabs.map((t) => ({
      id: t.id, title: t.title, url: t.url, loading: t.loading,
      active: t.active, control: t.control, controlReason: t.controlReason,
      useQueued: t.useQueued, handback: t.handback,
      favicon: (byId.get(t.id) ? this.views.get(t.id).favicon : null),
    }));
    const meta = { session: this.sessionName, ...this.sessionMeta };
    this.chromeSend({
      tabs: chromeTabs,
      activeId: this.activeId,
      session: this.sessionName,
      label: this.sessionMeta.label,
      scope: this.sessionMeta.scope,
      keep: this.sessionMeta.keep,
      pillText: formatPillText(meta),
      pillTooltip: formatPillTooltip(meta),
      scopeColor: scopeColor(this.sessionMeta.scope),
    });
    if (this._openerBornCount > 0) this.syncOpenerState();
  }

  /** chrome:hotkey-blocked (held-hotkeys slice): a refused hotkey (shield
   *  gate) or omnibox navigation (main's agent-held gate) shows the
   *  toolbar chip for ~2.6s — renderer.js owns the timer. Payload
   *  {action, label, binding}; binding may be null on the navigation path
   *  (the chip then shapes the text without a key). Best-effort like
   *  every chrome push. */
  pushHotkeyBlocked(payload) {
    try { this.win.webContents.send('chrome:hotkey-blocked', payload); } catch {}
  }

  /** #33: push opener liveness + current URL to every window-open-born tab's
   *  facade, so `opener.closed` and `opener.location.toString()` answer from
   *  the latest state (async, best-effort — same honesty as page titles). */
  syncOpenerState() {
    for (const t of this.views.values()) {
      if (t.openerId == null) continue;
      const o = this.views.get(t.openerId);
      let url = null;
      if (o) { try { url = o.view.webContents.getURL() || null; } catch {} }
      try { t.view.webContents.send('chrome:opener-state', { closed: !o, url }); } catch {}
    }
  }

  // ---- opener facade routing (issue #33) ----
  // window.open-born tabs relay to their opener through the facade preload's
  // envelopes; the sender's IDENTITY is the webContents — envelope claims
  // carry no authority, and only opener-born tabs route at all.

  /** Routing pair for a relay sender: {t: the born tab, o: its opener or
   *  null} — null when the sender isn't an opener-born tab. */
  openerRouteFor(senderWc) {
    const id = this.idOfWc(senderWc);
    if (id == null) return null;
    const t = this.views.get(id);
    if (!t || t.openerId == null) return null;
    return { t, o: this.views.get(t.openerId) || null };
  }

  /** PostMessage-style origin of a URL: WHATWG URL serializes file: origins
   *  as the string 'null', but Chromium's MessageEvent.origin for file:
   *  documents is the literal 'file://' — parity there too. null when
   *  unparseable. */
  static originOf(url) {
    try {
      const u = new URL(String(url));
      return u.protocol === 'file:' ? 'file://' : u.origin;
    } catch { return null; }
  }

  /** Delivery-time targetOrigin enforcement (postMessage semantics: checked
   *  against the receiving document's CURRENT origin). '*' wildcards; '/'
   *  means "same origin as the calling script" (the child); anything else
   *  must parse to an origin equal to the opener's. */
  static checkTargetOrigin(targetOrigin, childOrigin, openerOrigin) {
    if (targetOrigin === '*') return true;
    let want = null;
    if (targetOrigin === '/') want = childOrigin;
    else { try { want = new URL(String(targetOrigin)).origin; } catch {} }
    return want != null && want === openerOrigin;
  }

  /** Delivery into the opener's main world as a MessageEvent the page's
   *  `message` listener sees with the CHILD's origin in event.origin.
   *  (Native window.postMessage from a browser-process-injected script
   *  would stamp the OPENER's own origin — live-verified — which real
   *  relay pages reject; the synthetic event carries the true sender
   *  origin instead. isTrusted=false and event.source=null are the v1
   *  fidelity limits; payloads are JSON-transported.)
   *  Static so plain-node tests can eval the shape without a DOM. */
  static buildOpenerDeliverJs(messageJson, childOrigin) {
    return `(() => { window.dispatchEvent(new MessageEvent('message', { data: JSON.parse(${JSON.stringify(String(messageJson))}), origin: ${JSON.stringify(String(childOrigin))}, source: null })); })()`;
  }

  /** ipc entrypoint — main.cjs wires 'chrome:opener-relay' here with
   *  event.sender. Never throws into the ipc layer; results are facts. */
  async handleOpenerRelay(senderWc, env) {
    const route = this.openerRouteFor(senderWc);
    if (!route) return { ok: false, refused: 'not-opener-born' };
    const { t, o } = route;
    if (!env || typeof env !== 'object') return { ok: false, refused: 'bad-envelope' };
    if (env.kind === 'post') {
      if (!o) return { ok: true, delivered: false, reason: 'opener-gone' };
      const childOrigin = Tabs.originOf(t.view.webContents.getURL() || '');
      const openerOrigin = Tabs.originOf(o.view.webContents.getURL() || '');
      if (!Tabs.checkTargetOrigin(env.targetOrigin, childOrigin, openerOrigin)) {
        return { ok: true, delivered: false, reason: 'target-origin' };
      }
      let json;
      try { json = JSON.stringify(env.message); } catch { return { ok: true, delivered: false, reason: 'non-json' }; }
      try { await o.view.webContents.executeJavaScript(Tabs.buildOpenerDeliverJs(json, childOrigin)); } catch {}
      return { ok: true, delivered: true };
    }
    if (env.kind === 'location') {
      if (!o) return { ok: false, refused: 'opener-gone' };
      const url = toURL(String(env.url || ''));
      if (!url) return { ok: false, refused: 'bad-url' };
      o.view.webContents.loadURL(url).catch(() => {}); // did-fail-load owns the event
      return { ok: true, navigated: true, url };
    }
    if (env.kind === 'focus') {
      if (!o) return { ok: false, refused: 'opener-gone' };
      this.activate(o.id); // tab switch; window raising below respects the never-map contract
      if (!this.backgroundOpen || this._revealed) { try { this.win.focus(); } catch {} }
      return { ok: true, focused: true };
    }
    if (env.kind === 'close') {
      // Chrome parity: script-opened windows close on window.close(). This
      // is the ONLY page-reachable close — regular tabs are untouched.
      this.close(t.id);
      return { ok: true, closed: true };
    }
    return { ok: false, refused: 'unknown-kind' };
  }

  // ---- opener-side window.open facade routing (issue #39) ----
  // The OPENER page's shim (opener-facade.preload.cjs installOpenerOpenShim)
  // returns a synchronous facade and posts a token envelope over
  // chrome:opener-open; the sender's IDENTITY is the webContents — same
  // posture as the child-side relay (envelope claims carry no authority),
  // but NOT opener-born-gated: any page may open popups.

  /** Record one window-open birth for later token matching (issue #39).
   *  FIFO with a cap and a TTL — prunes claimed + expired entries at write
   *  time so the array can never grow unbounded, and returns the new record
   *  (bornTabId may be null when create() threw). */
  recordOpenerOpen(senderTabId, url, disposition, bornTabId, now) {
    const ts = Number.isFinite(now) ? now : Date.now();
    this._openerOpens = this._openerOpens
      .filter((r) => !r.claimed && ts - r.ts <= OPENER_OPEN_TTL_MS)
      .concat([{ senderWcId: senderTabId, url: String(url || ''), disposition: disposition || '', bornTabId, ts, claimed: false }]);
    if (this._openerOpens.length > OPENER_OPEN_CAP) this._openerOpens = this._openerOpens.slice(-OPENER_OPEN_CAP);
    return this._openerOpens[this._openerOpens.length - 1];
  }

  /** Pure matcher for open records (issue #39) — static so plain-node tests
   *  pin it without Electron. Returns the OLDEST unclaimed record for this
   *  sender that is inside the TTL and URL-matches: equality when BOTH urls
   *  are non-blank; about:blank / empty match anything (a blank popup or an
   *  unresolvable shim URL must not strand the envelope). Never mutates —
   *  claiming is the caller's job. */
  static matchOpenerOpenRecord(records, { senderWcId, url, now, ttlMs } = {}) {
    const ttl = Number.isFinite(ttlMs) ? ttlMs : OPENER_OPEN_TTL_MS;
    const ts = Number.isFinite(now) ? now : Date.now();
    const envUrl = String(url || '');
    const envBlank = !envUrl || envUrl === 'about:blank';
    for (const r of records || []) {
      if (r.claimed) continue;
      if (r.senderWcId !== senderWcId) continue;
      if (ts - r.ts > ttl) continue;
      const recUrl = String(r.url || '');
      const recBlank = !recUrl || recUrl === 'about:blank';
      if (!envBlank && !recBlank && recUrl !== envUrl) continue;
      return r;
    }
    return null;
  }

  /** Best-effort push of one child-state fact ({token, closed, url}) at the
   *  OPENER tab that owns `token` — its preload's applyOpenerChildState
   *  folds it into the main-world registry. Never throws: the opener may be
   *  gone or mid-teardown. */
  sendOpenerChildState(token, closed, url) {
    const link = this._openerChildren.get(token);
    const t = link && this.views.get(link.openerTabId);
    if (!t) return;
    try { t.view.webContents.send('chrome:opener-child-state', { token, closed: !!closed, url: url == null ? null : String(url) }); } catch {}
  }

  /** A tab mapped as a CHILD navigated → refresh every opener facade token
   *  linked to it with the new URL (called from onNav, behind the empty-map
   *  fast path). */
  pushOpenerChildUrls(childTabId, url) {
    for (const [token, link] of this._openerChildren) {
      if (link.childTabId !== childTabId) continue;
      link.lastUrl = url;
      this.sendOpenerChildState(token, false, url);
    }
  }

  /** Token-match for the shim's 'open' envelope: claim the birth record and
   *  link token → child tab, reconciling IMMEDIATELY — the envelope can
   *  arrive after an already-dead child (the ~800 ms DBS relay self-closes
   *  before a slow envelope lands; race observed live 2026-12-30), in which
   *  case the opener's facade learns closed:true right here instead of
   *  polling forever. No record match at all → the token is marked dead
   *  (closed:true push) so its facade terminates: a documented divergence
   *  from Chrome's null+throw, traded so polls ALWAYS terminate. */
  matchOpenerToken(senderId, token, envUrl) {
    const rec = Tabs.matchOpenerOpenRecord(this._openerOpens, { senderWcId: senderId, url: envUrl });
    if (!rec) {
      const t = this.views.get(senderId);
      try { if (t) t.view.webContents.send('chrome:opener-child-state', { token, closed: true, url: null }); } catch {}
      return { ok: true, matched: false };
    }
    rec.claimed = true;
    const child = rec.bornTabId != null ? this.views.get(rec.bornTabId) : null;
    this._openerChildren.set(token, {
      openerTabId: senderId,
      childTabId: child ? rec.bornTabId : null,
      lastUrl: child ? (this.currentUrl(child) || rec.url || null) : (rec.url || null),
    });
    if (!child) {
      this.sendOpenerChildState(token, true, null);
      this._openerChildren.delete(token);
      return { ok: true, matched: true, closed: true };
    }
    this.sendOpenerChildState(token, false, this.currentUrl(child));
    return { ok: true, matched: true, closed: false };
  }

  /** ipc entrypoint — main.cjs wires 'chrome:opener-open' here with
   *  event.sender. Any live tab qualifies (the opener half is not
   *  opener-born-gated). Never throws into the ipc layer; results are
   *  facts, not exceptions — same posture as handleOpenerRelay. */
  async handleOpenerOpen(senderWc, env) {
    const senderId = this.idOfWc(senderWc);
    if (senderId == null) return { ok: false, refused: 'unknown-sender' };
    if (!env || typeof env !== 'object' || typeof env.token !== 'string' || !env.token) {
      return { ok: false, refused: 'bad-envelope' };
    }
    const token = env.token;
    if (env.call === 'open') return this.matchOpenerToken(senderId, token, env.url);
    const link = this._openerChildren.get(token);
    if (!link) return { ok: true, delivered: false, reason: 'unknown-token' };
    const child = link.childTabId != null ? this.views.get(link.childTabId) : null;
    if (env.call === 'post') {
      if (!child) return { ok: true, delivered: false, reason: 'child-gone' };
      const opener = this.views.get(link.openerTabId);
      const childOrigin = Tabs.originOf(this.currentUrl(child) || '');
      const openerOrigin = Tabs.originOf((opener && this.currentUrl(opener)) || '');
      // Calling script is the OPENER, receiving document the CHILD — the
      // existing checkTargetOrigin's parameters are (targetOrigin, calling
      // origin, receiving origin); the child-side call passes them in the
      // child/opener roles, swapped here.
      if (!Tabs.checkTargetOrigin(env.targetOrigin, openerOrigin, childOrigin)) {
        return { ok: true, delivered: false, reason: 'target-origin' };
      }
      let json;
      try { json = JSON.stringify(env.message); } catch { return { ok: true, delivered: false, reason: 'non-json' }; }
      // buildOpenerDeliverJs in reverse: delivery into the CHILD's main
      // world with the OPENER's origin stamped in event.origin (source
      // stays null — same v1 fidelity limit as the child→opener lane).
      try { await child.view.webContents.executeJavaScript(Tabs.buildOpenerDeliverJs(json, openerOrigin)); } catch {}
      return { ok: true, delivered: true };
    }
    if (env.call === 'location') {
      if (!child) return { ok: false, refused: 'child-gone' };
      const url = toURL(String(env.url || ''));
      if (!url) return { ok: false, refused: 'bad-url' };
      child.view.webContents.loadURL(url).catch(() => {}); // did-fail-load owns the event
      return { ok: true, navigated: true, url };
    }
    if (env.call === 'reload') {
      if (!child) return { ok: false, refused: 'child-gone' };
      try { child.view.webContents.reload(); } catch {}
      return { ok: true, reloaded: true };
    }
    if (env.call === 'focus') {
      // Mirror of the child-side focus branch, targeting the CHILD tab;
      // same never-map contract for background sessions.
      if (!child) return { ok: false, refused: 'child-gone' };
      this.activate(child.id);
      if (!this.backgroundOpen || this._revealed) { try { this.win.focus(); } catch {} }
      return { ok: true, focused: true };
    }
    if (env.call === 'close') {
      // Script-opened parity: the opener may close a window it script-opened.
      if (!child) return { ok: true, closed: true }; // already gone — fact, not error
      this.close(child.id);
      return { ok: true, closed: true };
    }
    return { ok: false, refused: 'unknown-call' };
  }

  syncTitle() {
    const t = this.active();
    const tabTitle = (t && (t.title || this.currentUrl(t))) || 'New tab';
    this.win.setTitle(formatWindowTitle(tabTitle, {
      session: this.sessionName,
      label: this.sessionMeta.label,
      scope: this.sessionMeta.scope,
    }));
  }

  currentUrl(t) {
    try { return t.view.webContents.getURL() || null; } catch { return null; }
  }
}

module.exports = { Tabs, HEADER_H };
