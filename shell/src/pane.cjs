'use strict';
// Download pane (downloads slice): an in-window WebContentsView overlay in
// the Session-Pill/shield family — the chrome HTML owns only the top 76px,
// so a panel dropping below the toolbar must be its own view. Toggle from
// the toolbar button (chrome:invoke 'toggle_downloads'); re-added after the
// active page view (above the page, below the control shield) and bounded
// top-right under the toolbar. UI merges wait for operator lookover
// (working agreement) — logic is unit-tested via downloads.cjs.
const path = require('path');

const PANE_W = 380;
const PANE_H = 460;
const MARGIN = 10;

class DownloadPane {
  /** deps: {surface, win, log} — log (EventLog) receives pane_toggled /
   *  pane_error events: UI failures are facts too, never silent. */
  constructor(deps) {
    this.surface = deps.surface;
    this.win = deps.win;
    this.log = deps.log || null;
    this.view = null;
    this.visible = false;
    // UX ruling (operator 2026-12-02): any download auto-opens the pane;
    // auto-opened panes stay ≥3s and close 3s after downloads go quiet;
    // user-opened panes are PINNED (never auto-close — the operator hated
    // Chrome's disappearing shelf). ⤓ on an auto-opened pane pins it.
    this.pinned = false;
    this._openedAt = 0;
    this._closeTimer = null;
    this._lastActive = 0;
    this._lastSnapshot = null;
    this._html = path.join(__dirname, 'chrome', 'downloads-pane.html');
    this._preload = path.join(__dirname, 'chrome', 'pane-preload.cjs');
  }

  _err(where, e) {
    try { this.log && this.log.emit('pane_error', { where, message: String(e && e.message || e) }); } catch {}
  }

  _cancelClose() {
    if (this._closeTimer) { clearTimeout(this._closeTimer); this._closeTimer = null; }
    this._closeAt = null;
  }

  _scheduleClose() {
    this._cancelClose();
    const elapsed = Date.now() - this._openedAt;
    const wait = Math.max(3000, 3000 - elapsed); // ≥3s total, ≥3s quiet
    this._closeAt = Date.now() + wait; // renderer counts this down visually
    this._closeTimer = setTimeout(() => {
      this._closeTimer = null;
      if (this.visible && !this.pinned && this._lastActive === 0) this.hide({ auto: true });
    }, wait);
  }

  /** Push the latest tracker snapshot to the pane renderer (and remember
   *  it, so an opened pane paints instantly). Drives the auto-close rule:
   *  while auto-opened, downloads going quiet (badge.active == 0) arms the
   *  3s close timer; activity cancels it. The payload carries `closeAt`
   *  (epoch ms) when a dismissal is armed — the renderer's thin strip
   *  counts THAT down (operator ruling 2026-12-02: the strip is a
   *  dismissal countdown, not download progress — rows carry progress). */
  push(snapshot) {
    this._lastSnapshot = snapshot;
    if (!snapshot) return;
    this._lastActive = (snapshot.badge && snapshot.badge.active) || 0;
    if (this.visible && !this.pinned) {
      if (this._lastActive > 0) this._cancelClose();
      else this._scheduleClose();
    } else {
      this._closeAt = null; // pinned or hidden: no dismissal pending
    }
    const payload = Object.assign({}, snapshot, { closeAt: this._closeAt || null });
    try {
      if (this.view && !this.view.webContents.isDestroyed()) {
        this.view.webContents.send('pane:downloads', payload);
      }
    } catch {}
  }

  /** ⤓ semantics (operator ruling): closed → open pinned; auto-opened →
   *  pin; pinned → close. */
  toggle() {
    if (!this.visible) this.show();
    else if (this.pinned) this.hide();
    else {
      this.pinned = true;
      this._cancelClose();
      try { this.log && this.log.emit('pane_toggled', { visible: true, pinned: true, pinnedBy: 'user' }); } catch {}
    }
  }

  /** onStart hook: a download beginning auto-opens the pane (never steals
   *  page focus — only user opens do). */
  autoOpen() {
    if (!this.visible) this.show({ auto: true });
  }

  show(opts = {}) {
    const auto = !!opts.auto;
    try {
      if (!this.view) {
        this.view = this.surface.view.createPane(this._preload);
        this.view.webContents.loadFile(this._html);
      }
      const content = this.win.contentView;
      try { content.removeChildView(this.view); } catch {}
      // after the active page view → above the page; the control shield
      // re-adds itself topmost, so the pane sits below the fence (fine:
      // agent-held tabs stay fenced over the pane).
      content.addChildView(this.view);
      // visible MUST flip before syncBounds — syncBounds early-returns
      // while hidden, so the view kept default (zero) bounds and never
      // painted (found live 2026-12-02: pane_toggled fired, nothing on
      // screen — the operator's dead-⤓ lookover).
      this.visible = true;
      if (!auto || !this._openedAt) this._openedAt = Date.now();
      if (!auto) this.pinned = true; // user-opened = pinned
      this.syncBounds();
      if (this._lastSnapshot) this.push(this._lastSnapshot);
      if (!auto) { try { this.view.webContents.focus(); } catch {} }
      // pane renderer errors surface as events too (same silent-death class)
      try {
        this.view.webContents.on('console-message', (_e, level, message, line, source) => {
          if (level >= 3) {
            try { this.log && this.log.emit('renderer_console', { surface: 'pane', message: String(message).slice(0, 300), source: String(source).slice(0, 120), line }); } catch {}
          }
        });
      } catch {}
      try { this.log && this.log.emit('pane_toggled', { visible: true, auto, pinned: this.pinned }); } catch {}
    } catch (e) {
      this._err('show', e);
    }
  }

  hide(opts = {}) {
    this.pinned = false;
    this._cancelClose();
    try {
      if (this.view) this.win.contentView.removeChildView(this.view);
      try { this.log && this.log.emit('pane_toggled', { visible: false, auto: !!opts.auto }); } catch {}
    } catch (e) {
      this._err('hide', e);
    }
    this.visible = false;
  }

  syncBounds() {
    if (!this.view || !this.visible) return;
    try {
      const b = this.win.getContentBounds();
      const headerH = 76; // tabstrip + toolbar — tabs.HEADER_H parity
      const height = Math.min(PANE_H, Math.max(200, b.height - headerH - MARGIN * 2));
      this.view.setBounds({
        x: Math.max(MARGIN, b.width - PANE_W - MARGIN),
        y: headerH + MARGIN,
        width: Math.min(PANE_W, b.width - MARGIN * 2),
        height,
      });
    } catch {}
  }

  /** True when a click at window coords (x, y) lands inside the pane. */
  hits(x, y) {
    if (!this.visible || !this.view) return false;
    const r = this.view.getBounds();
    return x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
  }
}

module.exports = { DownloadPane, PANE_W, PANE_H };
