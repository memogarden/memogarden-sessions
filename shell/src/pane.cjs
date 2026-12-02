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
    this._lastSnapshot = null;
    this._html = path.join(__dirname, 'chrome', 'downloads-pane.html');
    this._preload = path.join(__dirname, 'chrome', 'pane-preload.cjs');
  }

  _err(where, e) {
    try { this.log && this.log.emit('pane_error', { where, message: String(e && e.message || e) }); } catch {}
  }

  /** Push the latest tracker snapshot to the pane renderer (and remember
   *  it, so an opened pane paints instantly). */
  push(snapshot) {
    this._lastSnapshot = snapshot;
    try {
      if (this.view && !this.view.webContents.isDestroyed()) {
        this.view.webContents.send('pane:downloads', snapshot);
      }
    } catch {}
  }

  toggle() {
    if (this.visible) this.hide();
    else this.show();
  }

  show() {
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
      this.syncBounds();
      if (this._lastSnapshot) this.push(this._lastSnapshot);
      try { this.view.webContents.focus(); } catch {}
      // pane renderer errors surface as events too (same silent-death class)
      try {
        this.view.webContents.on('console-message', (_e, level, message, line, source) => {
          if (level >= 3) {
            try { this.log && this.log.emit('renderer_console', { surface: 'pane', message: String(message).slice(0, 300), source: String(source).slice(0, 120), line }); } catch {}
          }
        });
      } catch {}
      try { this.log && this.log.emit('pane_toggled', { visible: true }); } catch {}
    } catch (e) {
      this._err('show', e);
    }
  }

  hide() {
    try {
      if (this.view) this.win.contentView.removeChildView(this.view);
      try { this.log && this.log.emit('pane_toggled', { visible: false }); } catch {}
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
