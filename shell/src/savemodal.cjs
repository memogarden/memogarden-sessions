'use strict';
// Save modal (save-page slice P0): in-window WebContentsView overlay in the
// downloads-pane family (R2 — NOT a native file dialog, NOT a detached
// window: Wayland forbids client moves, probe 2026-12-08; and tab page-views
// are native layers stacked ABOVE the chrome webContents, so only another
// view can paint over the page area). pane.cjs is the template: lazy-created
// view via the surface.view.createPane seam, re-added after the active page
// view so it paints above the page, `visible` flips BEFORE syncBounds (the
// dead-⤓ lesson), bounds ride tabs.onLayout. Close contract = the
// ext-popup-overlay one (extensions.cjs): Esc via before-input-event, blur,
// tab switch (main wires tabs.onTabActivated → hide), window-resize (main
// wires tabs.onWindowResize → hide). UI failures are facts:
// save_modal_opened / save_modal_closed / save_modal_error (pane_toggled /
// pane_error precedent — never silent).
const path = require('path');

const MODAL_W = 440;
const MODAL_H = 320;
const MARGIN = 10;
const HEADER_H = 76; // tabstrip + toolbar — tabs.HEADER_H parity (pane.cjs keeps its own copy)

class SaveModal {
  /** deps: {surface, win, log} — pane.cjs dep shape; log (EventLog)
   *  receives the save_modal_* diagnostic events. */
  constructor(deps) {
    this.surface = deps.surface;
    this.win = deps.win;
    this.log = deps.log || null;
    this.view = null;
    this.visible = false;
    this._html = path.join(__dirname, 'chrome', 'save-modal.html');
    this._preload = path.join(__dirname, 'chrome', 'savemodal-preload.cjs');
    this._initPayload = null; // last prefill — resent on did-finish-load (load race)
  }

  _err(where, e) {
    try { this.log && this.log.emit('save_modal_error', { where, message: String(e && e.message || e) }); } catch {}
  }

  /** Centered dialog box clamped into the content area below the chrome
   *  strip (HEADER_H). Static so plain-node tests pin the arithmetic. */
  static modalBoundsFor(contentBounds) {
    const b = contentBounds || {};
    const cw = b.width || 0;
    const pageH = Math.max(0, (b.height || 0) - HEADER_H);
    const width = Math.min(MODAL_W, Math.max(0, cw - MARGIN * 2));
    const height = Math.min(MODAL_H, Math.max(0, pageH - MARGIN * 2));
    return {
      x: Math.round(Math.max(MARGIN, (cw - width) / 2)),
      y: Math.round(HEADER_H + Math.max(MARGIN, (pageH - height) / 2)),
      width: Math.round(width),
      height: Math.round(height),
    };
  }

  /** R2 decision table: the "Bundle into single HTML" radio (default
   *  selected) wins → mhtml; "Save HTML" without assets → html; with the
   *  assets sub-checkbox → html+assets. The modal renderer sends RAW radio
   *  state and mode is computed here — one source of truth, statically
   *  pinned. Static so plain-node tests pin it. */
  static modeFor(selection) {
    const s = selection || {};
    if (s.bundle) return 'mhtml';
    return s.assets ? 'html+assets' : 'html';
  }

  /** Open the modal above the active page view. opts: {name} — the planner
   *  prefill for the name field. */
  show(opts = {}) {
    try {
      if (!this.view) {
        this.view = this.surface.view.createPane(this._preload);
        this._bindView();
        // prefill must survive the load race: the did-finish-load resend
        // carries the latest payload (idempotent — same value)
        this.view.webContents.on('did-finish-load', () => {
          try { this.view.webContents.send('savemodal:init', this._initPayload || { name: '' }); } catch {}
        });
        this.view.webContents.loadFile(this._html);
      }
      const content = this.win.contentView;
      try { content.removeChildView(this.view); } catch {}
      // after the active page view → above the page; the control shield
      // re-adds itself topmost, so the modal sits below the fence
      content.addChildView(this.view);
      // visible MUST flip before syncBounds — syncBounds early-returns
      // while hidden, so the view kept default (zero) bounds and never
      // painted (pane.cjs dead-⤓ lesson, found live 2026-12-02)
      this.visible = true;
      this._initPayload = { name: String(opts.name || '') };
      this.syncBounds();
      try { this.view.webContents.send('savemodal:init', this._initPayload); } catch {}
      try { this.view.webContents.focus(); } catch {}
      try { this.log && this.log.emit('save_modal_opened', { name: this._initPayload.name }); } catch {}
    } catch (e) {
      this._err('show', e);
    }
  }

  /** Close + detach. Idempotent (the close contract can double-fire: blur
   *  + resize, Esc + blur). opts: {reason} — esc | blur | tab-switch |
   *  resize | save | cancel — rides the diagnostic event. */
  hide(opts = {}) {
    if (!this.visible) return;
    try {
      if (this.view) this.win.contentView.removeChildView(this.view);
      try { this.log && this.log.emit('save_modal_closed', { reason: opts.reason || null }); } catch {}
    } catch (e) {
      this._err('hide', e);
    }
    this.visible = false;
  }

  /** Re-center into the current content bounds; rides tabs.onLayout (main
   *  wiring) like pane.syncBounds. */
  syncBounds() {
    if (!this.view || !this.visible) return;
    try {
      this.view.setBounds(SaveModal.modalBoundsFor(this.win.getContentBounds()));
    } catch {}
  }

  /** Close-contract bindings, registered once at view creation. */
  _bindView() {
    const wc = this.view.webContents;
    // Esc closes (ext-popup-overlay precedent — before-input-event fires
    // for real + synthesized input)
    wc.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault();
        this.hide({ reason: 'esc' });
      }
    });
    // any focus move off the modal closes it (Chrome parity): clicking the
    // page, the chrome toolbar, or another surface
    wc.on('blur', () => { this.hide({ reason: 'blur' }); });
    // modal renderer errors surface as events too (same silent-death class
    // as the pane — the operator saw a dead ⤓ once; never silent)
    wc.on('console-message', (_e, level, message, line, source) => {
      if (level >= 3) {
        try { this.log && this.log.emit('renderer_console', { surface: 'save-modal', message: String(message).slice(0, 300), source: String(source).slice(0, 120), line }); } catch {}
      }
    });
  }
}

module.exports = { SaveModal, MODAL_W, MODAL_H, MARGIN, HEADER_H };
