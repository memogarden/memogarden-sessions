'use strict';
// Auth pane (cert-gate slice, second wall): a minimal HTTP Basic/Digest
// auth prompt for server challenges on tab loads. The trigger is the same
// router admin as the cert gate: after Proceed, https://192.168.1.1/ answers
// 401 + `WWW-Authenticate: Basic realm="NETGEAR Orbi"` — Firefox paints its
// native "This site is asking you to sign in" dialog there, the shell has
// zero `login` wiring, and Electron's default CANCELS all authentications —
// so the flow died at the auth step (blank again). This pane is the missing
// native dialog, in the SaveModal overlay family (centered dialog box, lazy
// view via surface.view.createPane, `visible` flips BEFORE syncBounds, bounds
// ride tabs.onLayout, close contract = Esc/blur/tab-switch/window-resize).
//
// Dispatch (main.cjs wires app.on('login'), pinned):
// - webContents == null (utility-process auth — electron.d.ts:611) OR
//   authInfo.isProxy → immediate callback() cancel, exactly today's
//   unhandled behavior, no pane (shouldPane).
// - Server challenge on a tab load: event.preventDefault() + pane over that
//   tab — ACTIVE-tab-only, same rule as the cert gate; background-tab
//   challenges just callback().
//
// Credential rules (must hold): NO credentials ever enter payloads, events,
// or logs — auth_prompt_shown carries {host, port, realm, scheme} only, and
// the login `callback` is held ONLY in main-process memory on the pending
// record. The typed username/password ride the chrome:invoke args (the input
// path — exactly what a typed form field produces) and are consumed by the
// callback; nothing logs them. A failed auth re-challenges → the pane
// re-shows (Firefox parity; no retry counting in v1). A second challenge
// while the pane is visible REPLACES the payload and rebinds the pending
// callback (last-wins); the superseded request's callback is cancelled —
// an abandoned callback would hang that load forever. A close-contract hide
// (Esc/blur/tab-switch/resize) cancels the unanswered callback for the same
// reason.
//
// Events (diagnostic, never silent): auth_prompt_shown {host, port, realm,
// scheme} / auth_prompt_decided {host, action: 'signin'|'cancel'} /
// auth_prompt_closed {reason} / auth_pane_error {where, message}.
const path = require('path');

const AUTH_W = 420;
const AUTH_H = 260;
const MARGIN = 10;
const HEADER_H = 76; // tabstrip + toolbar — tabs.HEADER_H parity (savemodal keeps its own copy)

class AuthPane {
  /** deps: {surface, win, log, tabs} — pane-family dep shape; tabs unused
   *  today (the active-tab check lives at the login wiring) but symmetric
   *  with CertGate's, and the pane may need registry reads later. log
   *  (EventLog) receives the auth_prompt_* diagnostic events. */
  constructor(deps) {
    this.surface = deps.surface;
    this.win = deps.win;
    this.log = deps.log || null;
    this.tabs = deps.tabs || null;
    this.view = null;
    this.visible = false;
    this._pending = null; // {wcId, tabId, host, port, realm, scheme, callback}
    this._remounting = false; // suppresses the artifact blur of a detach/reattach
    this._initPayload = null; // resent on did-finish-load (load race, savemodal pattern)
    this._html = path.join(__dirname, 'chrome', 'auth-pane.html');
    this._preload = path.join(__dirname, 'chrome', 'authpane-preload.cjs');
  }

  _err(where, e) {
    try { this.log && this.log.emit('auth_pane_error', { where, message: String(e && e.message || e) }); } catch {}
  }

  /** Dispatch predicate for app.on('login') (pure, plain-node testable):
   *  a pane only for real webContents server challenges — utility-process
   *  auth (null wc) and proxy challenges keep today's cancel behavior. */
  static shouldPane(webContents, authInfo) {
    if (!webContents) return false;
    const a = authInfo || {};
    if (a.isProxy) return false;
    return true;
  }

  /** Centered dialog box clamped into the content area below the chrome
   *  strip (SaveModal.modalBoundsFor geometry, own sizes). Static so
   *  plain-node tests pin the arithmetic. */
  static paneBoundsFor(contentBounds) {
    const b = contentBounds || {};
    const cw = b.width || 0;
    const pageH = Math.max(0, (b.height || 0) - HEADER_H);
    const width = Math.min(AUTH_W, Math.max(0, cw - MARGIN * 2));
    const height = Math.min(AUTH_H, Math.max(0, pageH - MARGIN * 2));
    return {
      x: Math.round(Math.max(MARGIN, (cw - width) / 2)),
      y: Math.round(HEADER_H + Math.max(MARGIN, (pageH - height) / 2)),
      width: Math.round(width),
      height: Math.round(height),
    };
  }

  /** A server auth challenge for the ACTIVE tab (main's login wiring).
   *  opts: {wcId, tabId, authInfo, callback} — callback is the login event's
   *  own (username?, password?) => void; held ONLY here, never logged.
   *  Last-wins: a challenge arriving while the pane is up replaces the
   *  payload, rebinds the callback, and cancels the superseded request. */
  showFor(opts = {}) {
    try {
      if (opts.wcId == null || typeof opts.callback !== 'function') return;
      const a = opts.authInfo || {};
      // cancel the superseded request first (never leave a hanging callback)
      const prev = this._pending;
      if (prev && typeof prev.callback === 'function') {
        try { prev.callback(); } catch {}
      }
      this._pending = {
        wcId: opts.wcId,
        tabId: opts.tabId != null ? opts.tabId : null,
        host: a.host != null ? String(a.host) : null,
        port: a.port != null ? a.port : null,
        realm: a.realm != null ? String(a.realm) : null,
        scheme: a.scheme != null ? String(a.scheme) : null,
        callback: opts.callback,
      };
      const init = {
        host: this._pending.host,
        port: this._pending.port,
        realm: this._pending.realm,
        scheme: this._pending.scheme,
      };
      this._initPayload = init;
      this._show();
      try { this.view.webContents.send('authpane:init', init); } catch {}
      try {
        this.log && this.log.emit('auth_prompt_shown', {
          host: this._pending.host,
          port: this._pending.port,
          realm: this._pending.realm,
          scheme: this._pending.scheme,
        });
      } catch {}
    } catch (e) {
      this._err('showFor', e);
    }
  }

  /** Mount/re-mount the dialog above the active page view (pane.cjs re-add
   *  pattern; visible flips BEFORE syncBounds — the dead-⤓ lesson). */
  _show() {
    if (!this.view) {
      this.view = this.surface.view.createPane(this._preload);
      this._bindView();
      this.view.webContents.on('did-finish-load', () => {
        try { this.view.webContents.send('authpane:init', this._initPayload); } catch {}
      });
      this.view.webContents.loadFile(this._html);
    }
    const content = this.win.contentView;
    // The detach/reattach (re-add = paint above the page) makes a focused
    // view fire a synchronous artifact blur — suppressed (see _bindView) so
    // a remount can never dismiss the pane it is mounting, nor cancel the
    // callback this same showFor has just bound.
    this._remounting = true;
    try {
      try { content.removeChildView(this.view); } catch {}
      try { content.addChildView(this.view); } catch {}
    } finally {
      this._remounting = false;
    }
    this.visible = true;
    this.syncBounds();
    try { this.view.webContents.focus(); } catch {}
  }

  /** Close + detach. Idempotent. A close-contract hide (esc/blur/tab-switch/
   *  resize) must CANCEL the unanswered login callback — an unanswered
   *  callback hangs that load forever. signin()/cancel() consume the
   *  callback first, so the guard never double-calls. Clears the pending
   *  record either way (a stale callback must never survive).
   *  `visible` flips BEFORE the detach: removing a FOCUSED view fires a
   *  synchronous artifact blur (found live 2026-12-28, certgate twin) — the
   *  flip makes the reentrant call early-return on the idempotency guard
   *  instead of cancelling a callback the outer hide is about to consume. */
  hide(opts = {}) {
    if (!this.visible) return;
    this.visible = false;
    const p = this._pending;
    this._pending = null;
    if (p && typeof p.callback === 'function'
        && opts.reason !== 'signin' && opts.reason !== 'cancel') {
      try { p.callback(); } catch {}
    }
    try {
      if (this.view) this.win.contentView.removeChildView(this.view);
      try { this.log && this.log.emit('auth_prompt_closed', { reason: opts.reason || null }); } catch {}
    } catch (e) {
      this._err('hide', e);
    }
  }

  syncBounds() {
    if (!this.view || !this.visible) return;
    try {
      this.view.setBounds(AuthPane.paneBoundsFor(this.win.getContentBounds()));
    } catch {}
  }

  /** Sign in: consume the login callback with the typed credentials (read at
   *  click time by the renderer), close, emit decided. Credentials NEVER
   *  reach the event stream. */
  signin(username, password) {
    const p = this._pending;
    if (!p) return;
    this._pending = null;
    try { p.callback(String(username == null ? '' : username), String(password == null ? '' : password)); } catch {}
    this.hide({ reason: 'signin' });
    try { this.log && this.log.emit('auth_prompt_decided', { host: p.host, action: 'signin' }); } catch {}
  }

  /** Cancel: consume the login callback with no args (the documented cancel
   *  — the auth error returns to the page), close, emit decided. */
  cancel() {
    const p = this._pending;
    if (!p) return;
    this._pending = null;
    try { p.callback(); } catch {}
    this.hide({ reason: 'cancel' });
    try { this.log && this.log.emit('auth_prompt_decided', { host: p.host, action: 'cancel' }); } catch {}
  }

  /** Close-contract bindings, registered once at view creation. */
  _bindView() {
    const wc = this.view.webContents;
    wc.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault();
        this.hide({ reason: 'esc' }); // hide cancels the unanswered callback
      }
    });
    wc.on('blur', () => { if (this._remounting) return; this.hide({ reason: 'blur' }); });
    wc.on('console-message', (_e, level, message, line, source) => {
      if (level >= 3) {
        try { this.log && this.log.emit('renderer_console', { surface: 'auth-pane', message: String(message).slice(0, 300), source: String(source).slice(0, 120), line }); } catch {}
      }
    });
  }
}

module.exports = { AuthPane, AUTH_W, AUTH_H, MARGIN, HEADER_H };
