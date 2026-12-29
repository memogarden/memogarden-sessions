'use strict';
// Find in page (the README-promised Ctrl+F slice): Chromium-style text
// search over the ACTIVE tab, driven from the chrome UI's find row. Pure
// module (no electron import — seam rule §6): Electron's findInPage /
// found-in-page / stopFindInPage are reached THROUGH the tab's
// webContents supplied by the Tabs model, and every electron-flavored
// call is guarded so a stub harness can pin the contract in plain node.
//
// Focus/fence notes:
// - Ctrl+F is a hidden-menu accelerator (main.cjs) — on real input it
//   fires from the renderer-UNHANDLED callback, NOT before page input; a
//   page-level keydown preventDefault guard eats it (the held.html shield
//   guard did exactly that on fenced tabs, issue #38 — the old
//   "intercepts before page input" premise was corrected 2026-12-30).
// - While the active tab is agent-held the shield gate resolves the key
//   against the keymap registry (held-hotkeys slice): find is classified
//   'allow' (read-only — highlights are renderer-internal, invisible to
//   agent automation), so Ctrl+F is dispatched by the shield glue itself
//   (shieldDispatch seam) and the find row opens normally on a fenced
//   tab. Blocked classes (reload, close, omnibox, zoom, devtools…) are
//   consumed with the toolbar chip; raw typing stays fenced.
class FindController {
  constructor({ tabs, win, send } = {}) {
    this.tabs = tabs;
    this.send = send || ((channel, payload) => {
      try { win.webContents.send(channel, payload); } catch {}
    });
    this.reset();
  }

  reset() {
    this.openState = false;
    this.query = '';
    this.tabId = null;
  }

  /** Ctrl+F: (re)open the find row. Chrome parity: reopening re-focuses
   *  the row and re-selects the previous query; the renderer immediately
   *  re-invokes find_query with that query, so highlights come back too. */
  open() {
    this.openState = true;
    this.tabId = this.tabs.activeId;
    // A stale activeId (shouldn't happen — tabs.activate keeps it fresh)
    // would leave find pointing at a dead tab; reset() instead.
    if (this.tabId == null) this.reset();
    this.send('chrome:find-open', { query: this.query });
  }

  /** find_query {text}: (re)run the search. findNext=false = restart from
   *  the top — the right semantics for an edited query or a fresh open. */
  handleQuery(text) {
    if (!this.openState) return { ok: false, ignored: true };
    this.query = String(text || '');
    const wc = this.tabs.activeWc();
    if (!this.query || !wc) {
      // Empty query: clear highlights + zero the counter. clearSelection
      // (not keepSelection): nothing to keep from an empty search.
      if (wc) { try { wc.stopFindInPage('clearSelection'); } catch {} }
      this.pushResult({ matches: 0, activeMatchOrdinal: 0, finalUpdate: true });
      return { ok: true, empty: true };
    }
    try { wc.findInPage(this.query, { findNext: false }); } catch {}
    return { ok: true };
  }

  /** find_next {forward}: Enter / Shift+Enter / ↑↓ buttons — continue the
   *  current search. Guarded on open (a debounce that lands after Esc is
   *  stale, not a search). */
  handleStep(forward) {
    if (!this.openState || !this.query) return { ok: false, ignored: true };
    const wc = this.tabs.activeWc();
    if (!wc) return { ok: false, ignored: true };
    try { wc.findInPage(this.query, { findNext: true, forward: !!forward }); } catch {}
    return { ok: true };
  }

  /** find_close: stop the search. kind 'user' (Esc / close button /
   *  blur) keeps the found match as a selection — Chromium behavior that
   *  makes copy-after-find work; 'internal' (tab switched away) clears
   *  everything. */
  close(kind) {
    if (!this.openState) return { ok: false, ignored: true };
    this.openState = false;
    const wc = this.tabId != null ? this.wcOf(this.tabId) : this.tabs.activeWc();
    try {
      if (wc) wc.stopFindInPage(kind === 'user' ? 'keepSelection' : 'clearSelection');
    } catch {}
    this.tabId = null;
    this.send('chrome:find-hide', {});
    return { ok: true };
  }

  /** found-in-page (wired per-tab by tabs.cjs). Only the tab find is
   *  targeting counts — a tab switched mid-request must not pollute the
   *  new tab's counter. Shape: Electron 45 delivers the payload FLAT
   *  ({requestId, matches, activeMatchOrdinal, finalUpdate, …}) — found
   *  live 2026-12-09, the docs' nested {requestId, result:{…}} shape does
   *  not exist — but tolerate both. */
  onFound(tabId, evt) {
    if (!this.openState || tabId !== this.tabId) return;
    const r = (evt && evt.result) || evt || {};
    this.pushResult(r);
  }

  /** Tab switched while the bar is open: stop on the outgoing tab
   *  (clearSelection — nothing is selected there), retarget, re-run so
   *  the new tab shows fresh highlights + count immediately. */
  onTabActivated(id) {
    if (!this.openState) return;
    if (this.tabId != null && this.tabId !== id) {
      const old = this.wcOf(this.tabId);
      if (old) { try { old.stopFindInPage('clearSelection'); } catch {} }
    }
    this.tabId = id;
    if (this.query) this.handleQuery(this.query);
    else this.pushResult({ matches: 0, activeMatchOrdinal: 0, finalUpdate: true });
  }

  /** The find tab closed: activation of the survivor retargets (close()
   *  activates the next tab); forget the dead id so nothing stops a
   *  closed webContents. */
  onTabClosed(id) {
    if (this.tabId === id) this.tabId = null;
  }

  /** did-stop-loading on the target tab: navigation cleared the
   *  highlights — re-run the query so the bar keeps counting (Chrome
   *  re-finds after load). */
  onPageLoaded(tabId) {
    if (!this.openState || tabId !== this.tabId || !this.query) return;
    this.handleQuery(this.query);
  }

  /** Push one found-in-page result to the chrome UI counter. */
  pushResult(r) {
    this.send('chrome:find-result', {
      matches: r.matches || 0,
      active: r.activeMatchOrdinal || 0,
      finalUpdate: r.finalUpdate !== false,
    });
  }

  /** webContents for a tab id (dead id → null; guards every stop call). */
  wcOf(tabId) {
    try {
      const t = this.tabs.views.get(tabId);
      return t && t.view.webContents || null;
    } catch { return null; }
  }

  /** The chrome:invoke action surface (main.cjs routes these before the
   *  tabs.handle fallthrough). */
  handle(action, args = {}) {
    switch (action) {
      case 'find_query': return this.handleQuery(args && args.text);
      case 'find_next': return this.handleStep(!!(args && args.forward));
      case 'find_close': return this.close('user');
      default: return false;
    }
  }
}

module.exports = { FindController };
