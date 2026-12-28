'use strict';
// Cert gate (cert-gate slice): main-frame TLS certificate failures get a
// Terrarium-styled overlay with an explicit Proceed path. The trigger is the
// operator's router admin (https://192.168.1.1/, self-signed Netgear cert):
// Electron's default REJECTS the cert → main-frame did-fail-load → load_failed
// fires (tabs.cjs) → the tab lands on chrome-error://chromewebdata/ and paints
// blank white — stock Chromium paints an interstitial there, Electron does not,
// so nothing is clickable and the page is unreachable. This module is the
// missing interstitial, in the downloads-pane/SaveModal overlay family (NOT a
// navigation: the omnibox keeps the failed URL, no visit fact for the gate).
//
// Security semantics (must hold): a grant exists ONLY after an explicit
// Proceed click — never on retry/navigation. An agent `navigate` to the same
// URL re-fails into the gate (agents cannot reach chrome overlays; the
// agent-bypass lane is a named follow-up, not built here). Grants are
// in-memory, scoped per tab webContents + host:port, die with the shell, and
// are dropped when the registry disposes a webContents (tabs.onWcDisposed,
// wired in main — covers close() AND the promoteOnscreen recreate; a leak
// until shell exit would be benign but the hook makes both views.delete sites
// clean). Same host:port subresource loads pass on the tab's grant too (the
// Netgear page pulls css/js from the router).
//
// LIVE FINDING (2026-12-28 smoke probe): once a Proceed's callback(true)
// lands, Chromium caches the cert exception SESSION-WIDE (profile network
// context, in-memory) — a fresh tab to the same host then loads without
// re-failing, outside this store's control. The store stays load-bearing as
// the gatekeeper (the cache only warms through an accepted verification,
// which only this handler can mint) and dies with the shell like
// Chromium's cache does; a restart re-gates.
//
// Two parts: pure logic (plain-node unit-testable, downloads.cjs precedent)
// and the CertGate overlay class (savemodal.cjs template — lazy view via
// surface.view.createPane, re-added above the active page, `visible` flips
// BEFORE syncBounds (the dead-⤓ lesson), bounds ride tabs.onLayout, close
// contract = the ext-popup-overlay one: Esc via before-input-event, blur,
// tab switch, window resize). The gate shows over the failed tab and only if
// that tab IS the active tab at failure time — background-tab cert failures
// just record load_failed; the gate is operator-only in v1.
//
// Events (diagnostic, never silent — pane_toggled/save_modal_* precedent):
// cert_gate_shown {url, error_code, subject, issuer} /
// cert_gate_decided {url, action: 'proceed'|'dismiss'} /
// cert_gate_closed {reason} / cert_gate_error {where, message}.
const path = require('path');

const HEADER_H = 76; // tabstrip + toolbar — tabs.HEADER_H parity (pageBoundsFor)

// The ERR_CERT_* family where an override is meaningful. Keyed by Chromium's
// net_error numeric codes (did-fail-load's errorCode); the name strings
// certificate-error carries resolve through the same table. NOT gateable:
// ERR_SSL_PROTOCOL_ERROR (-106) and everything else — protocol-level
// breakage an override cannot help.
const GATEABLE_CODES = new Map([
  ['ERR_CERT_COMMON_NAME_INVALID', -200],
  ['ERR_CERT_DATE_INVALID', -201],
  ['ERR_CERT_AUTHORITY_INVALID', -202],
  ['ERR_CERT_WEAK_SIGNATURE_ALGORITHM', -203],
  ['ERR_CERT_WEAK_KEY', -206],
  ['ERR_CERT_NAME_CONSTRAINT_VIOLATION', -207],
  ['ERR_CERT_VALIDITY_TOO_LONG', -210],
  ['ERR_CERTIFICATE_TRANSPARENCY_REQUIRED', -211],
  ['ERR_CERT_SYMANTEC_LEGACY', -212],
]);
const GATEABLE_NUMS = new Set(GATEABLE_CODES.values());

/** True for the cert-error family an override can meaningfully bypass.
 *  Accepts the numeric code (did-fail-load) or the Chromium name string
 *  (certificate-error) — both forms pin the same table above. */
function isGateableCode(code) {
  if (typeof code === 'number') return GATEABLE_NUMS.has(code);
  if (typeof code === 'string') return GATEABLE_CODES.has(code);
  return false;
}

/** Grant storage key for a URL: `host:port`, lowercased host, https/wss
 *  default port 443 (http 80). Pinned storage form for IPv6 literals: Node's
 *  URL hostname keeps the brackets (`[2001:db8::1]:443`) — the SAME string
 *  every call site produces, so keys round-trip. Non-TLS-capable schemes
 *  (chrome-error://, chrome://, file:// — note chrome-error parses with a
 *  hostname under Node's URL rules) and no-host URLs (about:blank) → null:
 *  nothing to key a grant on, and the grant space stays tight. */
function hostPortFor(url) {
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  if (!u.hostname) return null;
  if (!/^(https?|wss?):$/.test(u.protocol)) return null;
  const port = u.port || ((u.protocol === 'https:' || u.protocol === 'wss:') ? 443 : 80);
  return u.hostname.toLowerCase() + ':' + port;
}

// In-memory grant store: wcId -> Set<hostPort>. Dies with the shell — a
// restart forgets every grant (re-approval on first load, Chrome-incognito
// posture, deliberate).
const grants = new Map();

function grant(wcId, hostPort) {
  if (wcId == null || !hostPort) return;
  let s = grants.get(wcId);
  if (!s) { s = new Set(); grants.set(wcId, s); }
  s.add(hostPort);
}

function hasGrant(wcId, hostPort) {
  if (wcId == null || !hostPort) return false;
  const s = grants.get(wcId);
  return !!(s && s.has(hostPort));
}

function dropWebContents(wcId) {
  if (wcId == null) return;
  grants.delete(wcId);
}

class CertGate {
  /** deps: {surface, win, log, tabs} — pane-family dep shape; tabs is the
   *  registry (proceed() reloads the failed tab through it). log (EventLog)
   *  receives the cert_gate_* diagnostic events. */
  constructor(deps) {
    this.surface = deps.surface;
    this.win = deps.win;
    this.log = deps.log || null;
    this.tabs = deps.tabs || null;
    this.view = null;
    this.visible = false;
    this._pending = null; // the failure record a Proceed/Go-back decides on
    this._remounting = false; // suppresses the artifact blur of a detach/reattach
    this._initPayload = null; // resent on did-finish-load (load race, savemodal pattern)
    this._html = path.join(__dirname, 'chrome', 'cert-gate.html');
    this._preload = path.join(__dirname, 'chrome', 'certgate-preload.cjs');
  }

  _err(where, e) {
    try { this.log && this.log.emit('cert_gate_error', { where, message: String(e && e.message || e) }); } catch {}
  }

  /** Is the certificate-error stash trustworthy for THIS failure? The stash
   *  is last-error-wins and subresource errors land in it too — it may carry
   *  a DIFFERENT host's cert identity (redirects). Only reuse it when its
   *  url's host:port matches the failing url's. Returns null otherwise (the
   *  UI falls back to the error code/desc). */
  static certFor(certError, url) {
    if (!certError || !certError.url || !url) return null;
    if (hostPortFor(certError.url) !== hostPortFor(url)) return null;
    return {
      subject: certError.subject || null,
      issuer: certError.issuer || null,
    };
  }

  /** The gate covers the page area below the chrome strip — an interstitial
   *  stands in for the failed page (Tabs.pageBoundsFor parity). Static so
   *  plain-node tests pin the arithmetic. */
  static gateBoundsFor(contentBounds) {
    const b = contentBounds || {};
    return { x: 0, y: HEADER_H, width: b.width || 0, height: Math.max(0, (b.height || 0) - HEADER_H) };
  }

  /** A main-frame cert failure on the ACTIVE tab (tabs.cjs did-fail-load
   *  wiring → main's onCertGate). opts: {tabId, wc, url, code, desc,
   *  certError}. Replaces any pending record (last-wins — a fast
   *  redirect can chain failures). */
  showFor(opts = {}) {
    try {
      const wcId = opts.wc && opts.wc.id;
      if (wcId == null) return;
      const cert = CertGate.certFor(opts.certError, opts.url);
      this._pending = {
        wcId,
        tabId: opts.tabId != null ? opts.tabId : null,
        url: String(opts.url || ''),
        errorCode: opts.code != null ? opts.code : null,
        desc: String(opts.desc || ''),
        subject: cert ? cert.subject : null,
        issuer: cert ? cert.issuer : null,
      };
      const init = {
        url: this._pending.url,
        errorCode: this._pending.errorCode,
        desc: this._pending.desc,
        subject: this._pending.subject,
        issuer: this._pending.issuer,
      };
      this._initPayload = init;
      this._show();
      try { this.view.webContents.send('certgate:init', init); } catch {}
      try {
        this.log && this.log.emit('cert_gate_shown', {
          url: this._pending.url,
          error_code: this._pending.errorCode,
          subject: this._pending.subject,
          issuer: this._pending.issuer,
        });
      } catch {}
    } catch (e) {
      this._err('showFor', e);
    }
  }

  /** Mount/re-mount the overlay above the active page view (pane.cjs
   *  re-add pattern; the control shield re-adds itself topmost so the gate
   *  sits below the fence). `visible` flips BEFORE syncBounds — syncBounds
   *  early-returns while hidden, so the view kept default (zero) bounds and
   *  never painted (pane.cjs dead-⤓ lesson, found live 2026-12-02). */
  _show() {
    if (!this.view) {
      this.view = this.surface.view.createPane(this._preload);
      this._bindView();
      // init resend rides did-finish-load: the payload survives the load
      // race (idempotent — same value, savemodal pattern)
      this.view.webContents.on('did-finish-load', () => {
        try { this.view.webContents.send('certgate:init', this._initPayload); } catch {}
      });
      this.view.webContents.loadFile(this._html);
    }
    const content = this.win.contentView;
    // The detach/reattach (re-add = paint above the page) makes a focused
    // view fire a synchronous artifact blur — suppressed (see _bindView) so
    // a remount can never dismiss the gate it is mounting, nor clear the
    // pending record this same showFor has just set.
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

  /** Close + detach. Idempotent (the close contract can double-fire: blur +
   *  resize, Esc + blur). Clears the pending record — a stale one must never
   *  survive into a later Proceed. opts: {reason} — esc | blur | tab-switch |
   *  resize | proceed | dismiss — rides the diagnostic event.
   *  `visible` flips BEFORE the detach: removing a FOCUSED view fires a
   *  synchronous artifact blur (found live 2026-12-28 — the proceed-close
   *  re-entered hide() through it: a spurious blur-close event, and in the
   *  showFor remount path a cleared JUST-SET pending — a ghost gate that
   *  swallowed the next Proceed). The flip makes the reentrant call
   *  early-return on the idempotency guard. */
  hide(opts = {}) {
    if (!this.visible) return;
    this.visible = false;
    this._pending = null;
    try {
      if (this.view) this.win.contentView.removeChildView(this.view);
      try { this.log && this.log.emit('cert_gate_closed', { reason: opts.reason || null }); } catch {}
    } catch (e) {
      this._err('hide', e);
    }
  }

  /** Re-fit into the current content bounds; rides tabs.onLayout (main
   *  wiring) like pane.syncBounds. */
  syncBounds() {
    if (!this.view || !this.visible) return;
    try {
      this.view.setBounds(CertGate.gateBoundsFor(this.win.getContentBounds()));
    } catch {}
  }

  /** The pending failure record the button handlers decide on (null when no
   *  gate is up). Consumed by main's chrome:invoke handlers — the same seam
   *  save_modal_confirm uses. */
  pending() { return this._pending; }

  /** Proceed anyway: grant this tab's webContents the host:port, close the
   *  gate, reload the original URL. THE only grant path — everything else
   *  (retry, navigation, agent verbs) keeps failing into the gate. */
  proceed() {
    const p = this._pending;
    if (!p) return;
    grant(p.wcId, hostPortFor(p.url));
    this.hide({ reason: 'proceed' });
    try {
      const t = this.tabs && this.tabs.views ? this.tabs.views.get(p.tabId) : null;
      if (t && t.view && t.view.webContents) {
        // load_failed rides the did-fail-load wiring (onFail — single
        // source); this catch only swallows the rejection.
        t.view.webContents.loadURL(p.url).catch(() => {});
      }
    } catch {}
    try { this.log && this.log.emit('cert_gate_decided', { url: p.url, action: 'proceed' }); } catch {}
  }

  /** Go back: just close the gate. The tab keeps the failed page; a retry
   *  re-fails into the gate (no grant was made). */
  dismiss() {
    const p = this._pending;
    if (!p) return;
    this.hide({ reason: 'dismiss' });
    try { this.log && this.log.emit('cert_gate_decided', { url: p.url, action: 'dismiss' }); } catch {}
  }

  /** Close-contract bindings, registered once at view creation (ext-
   *  popup-overlay contract — savemodal parity). */
  _bindView() {
    const wc = this.view.webContents;
    // Esc closes (before-input-event fires for real + synthesized input)
    wc.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault();
        this.hide({ reason: 'esc' });
      }
    });
    // any focus move off the gate closes it (this overlay must never trap
    // focus: blur = yield) — EXCEPT the artifact blur of the remount's own
    // detach/reattach (see _show; found live 2026-12-28)
    wc.on('blur', () => { if (this._remounting) return; this.hide({ reason: 'blur' }); });
    // gate renderer errors surface as events too (never silent)
    wc.on('console-message', (_e, level, message, line, source) => {
      if (level >= 3) {
        try { this.log && this.log.emit('renderer_console', { surface: 'cert-gate', message: String(message).slice(0, 300), source: String(source).slice(0, 120), line }); } catch {}
      }
    });
  }
}

module.exports = {
  CertGate,
  isGateableCode,
  hostPortFor,
  grant,
  hasGrant,
  dropWebContents,
  GATEABLE_CODES,
  HEADER_H,
};
