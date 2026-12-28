'use strict';
// Status bubble (status-bubble slice, 2026-12-28): Chrome-style link-target
// preview at the bottom-left of the page area — a dark translucent rounded
// box showing the hovered link's resolved absolute target URL. Overlay family
// (pane.cjs / certgate.cjs recipe): an in-window WebContentsView created via
// surface.view.createBubble, bounds bottom-left of Tabs.pageBoundsFor(...),
// riding tabs.onLayout for geometry. Wayland forbids child-window positioning
// (the ext-popup lesson) — in-window overlay, never a detached BrowserWindow.
//
// Source mechanism (PROBED, not assumed — live probe vs E45.5.0, 2026-12-28):
// the MAIN-PROCESS 'update-target-url' event fires on page webContents with
// the resolved absolute URL and with '' when the pointer leaves the link.
// Zero page-surface cost — NO injected preload on page tabs, so the
// opener-facade preload slot (#29/#33) is untouched.
//
// Pass-through is a PINNED invariant: the bubble must never eat pointer or
// wheel input; clicks must land on the page underneath. E45 has NO per-view
// ignore-mouse API (probed live: webContents.setIgnoreMouseEvents is absent;
// the typings carry it only on BaseWindow — window-wide, unusable here — and
// on the deprecated BrowserView), and before-input-event is key-only. The
// equivalent of record is the RELAY+MIRROR: bubble-preload.cjs reports
// window-routed mouse/wheel input to main (ipc 'status-bubble:input', view-
// local coords), and this module mirrors it onto the owning tab's
// webContents via sendInputEvent — the house trusted-input path (click.cjs'
// SEND_STEPS pipeline). Mirror fidelity detail found in the probe: a click
// only activates when a mouseMove at the target position precedes the press
// (a real pointer always streams moves before a click) — mirrorMoveBefore()
// preserves that ordering. The bubble page never acts on input itself.
//
// Hide contract (Chrome parity, v1): pointer leaves the link (update-target-
// url ''), a navigation starts on the ACTIVE tab (tabs.onNavStart wiring),
// the active tab changes (tabs.onTabActivated wiring), the window loses
// focus, or the ACTIVE tab is/becomes agent-held (the shield owns that
// surface; tabs.onHeldChanged wiring). Show is additionally refused while
// any family overlay owns the surface (decide()).
//
// No custody/trajectory events for hover (Chrome logs nothing either — spec);
// the ONLY EventLog emission is status_bubble_error (UI failures are facts
// too, never silent — pane.cjs family convention).
//
// v1 limitation (documented, not built): cross-origin OOPIF subframe link
// targets don't light the bubble — Chromium emits update-target-url per
// RenderWidgetHost, so an out-of-process frame's hover fires on its own
// webContents, which this slice does not observe.
const path = require('path');

const BUBBLE_H = 26; // px — Chrome's bubble height ballpark
const BUBBLE_MAX_W = 480; // px — long URLs ellipsize in the bubble page
const BUBBLE_MIN_W = 40; // px — degenerate-fit floor

/** Bottom-left rect of the page area for a fitted text width. Static so
 *  plain-node tests pin the arithmetic (certgate.gateBoundsFor parity).
 *  Flush to the page-area's bottom-left corner (the operator's screenshot);
 *  width clamps to [BUBBLE_MIN_W, min(fit, BUBBLE_MAX_W, page width)]; a
 *  degenerate page (height < BUBBLE_H) collapses to a zero-size view at the
 *  page's top edge — never a negative y. */
function bubbleBoundsFor(pageBounds, fitW) {
  const p = pageBounds || {};
  const pageW = Math.max(0, p.width || 0);
  const pageH = Math.max(0, p.height || 0);
  const maxAllowed = Math.min(BUBBLE_MAX_W, pageW);
  const width = Math.max(0, Math.min(Math.max(BUBBLE_MIN_W, fitW || 0), maxAllowed));
  return {
    x: p.x || 0,
    y: (p.y || 0) + Math.max(0, pageH - BUBBLE_H),
    width,
    height: Math.min(BUBBLE_H, pageH),
  };
}

/** Show gating truth table (pure): a non-empty target URL shows the bubble
 *  unless the ACTIVE tab is agent-held or a family overlay owns the surface
 *  (shield/pane/modal). Window focus is deliberately NOT a show gate — hover
 *  drives the bubble, not focus (Chrome parity; hover delivers to unfocused
 *  windows — probed), while focus LOSS is a hide signal (blur wiring in
 *  main). */
function shouldShowFor(url, gate) {
  if (!url) return false;
  const g = gate || {};
  return !g.held && !g.overlayOpen;
}

class StatusBubble {
  /** deps: {surface, win, log, tabs, isHeldActive, isOverlayOpen} — the pane/
   *  certgate dep shape. tabs (the registry) resolves the ACTIVE tab's
   *  webContents for the mirror; isHeldActive()/isOverlayOpen() are injected
   *  predicates (main owns the family state) kept OUT of this module so the
   *  gating stays pure. log receives ONLY status_bubble_error (no hover
   *  events — spec). */
  constructor(deps) {
    this.surface = deps.surface;
    this.win = deps.win;
    this.log = deps.log || null;
    this.tabs = deps.tabs || null;
    this._isHeldActive = deps.isHeldActive || (() => false);
    this._isOverlayOpen = deps.isOverlayOpen || (() => false);
    this.view = null;
    this.visible = false;
    this._url = '';
    this._tabId = null; // the tab whose hover owns the bubble
    this._fitW = 0; // last fitted text width (renderer-reported)
    this._lastMirror = null; // last mirrored pointer position (page-local)
    this._html = path.join(__dirname, 'chrome', 'bubble.html');
    this._preload = path.join(__dirname, 'chrome', 'bubble-preload.cjs');
    // Relay channels are module-private; registered once at construction.
    this.surface.ipc.on('status-bubble:input', (_e, input) => {
      try { this._mirror(input); } catch {}
    });
    this.surface.ipc.on('status-bubble:fit', (_e, fit) => {
      try {
        this._fitW = fit && Number.isFinite(fit.w) ? Math.max(0, Math.trunc(fit.w)) : 0;
        this._syncBounds();
      } catch {}
    });
  }

  _err(where, e) {
    try { this.log && this.log.emit('status_bubble_error', { where, message: String(e && e.message || e) }); } catch {}
  }

  /** The hovered target URL changed (tabs.onTargetUrl wiring — main gates on
   *  the ACTIVE tab before calling). '' = pointer left the link. */
  targetUrl(tabId, url) {
    try {
      const u = String(url || '');
      if (!u) { this.hide({ reason: 'pointer-left' }); return; }
      const gate = {
        held: !!this._isHeldActive(),
        overlayOpen: !!this._isOverlayOpen(),
      };
      if (!shouldShowFor(u, gate)) return;
      this._tabId = tabId;
      this._url = u;
      this._show();
      try { this.view.webContents.send('status-bubble:url', u); } catch {}
    } catch (e) {
      this._err('targetUrl', e);
    }
  }

  /** Mount/re-mount the overlay above the active page view (pane.cjs re-add
   *  pattern; family overlays re-add themselves above, so the bubble sits
   *  below whatever shows after it). `visible` flips BEFORE _syncBounds —
   *  syncBounds early-returns while hidden, so the view kept default (zero)
   *  bounds and never painted (pane.cjs dead-⤓ lesson). NEVER focused. */
  _show() {
    if (!this.view) {
      this.view = this.surface.view.createBubble(this._preload);
      // init resend rides did-finish-load: the URL survives the load race
      // (the first push can land before bubble.html commits — idempotent,
      // same value; certgate._initPayload / savemodal pattern)
      this.view.webContents.on('did-finish-load', () => {
        try {
          if (this.visible && this._url) this.view.webContents.send('status-bubble:url', this._url);
        } catch {}
      });
      this.view.webContents.loadFile(this._html);
    }
    const content = this.win.contentView;
    try { content.removeChildView(this.view); } catch {}
    try { content.addChildView(this.view); } catch {}
    this.visible = true;
    this._syncBounds();
  }

  /** Detach. Idempotent (hide sources can double-fire: blur + pointer-left).
   *  `visible` flips BEFORE the detach (certgate.cjs artifact-blur lesson). */
  hide(opts = {}) {
    if (!this.visible) return;
    this.visible = false;
    this._url = '';
    this._tabId = null;
    this._fitW = 0;
    this._lastMirror = null;
    try {
      if (this.view) this.win.contentView.removeChildView(this.view);
    } catch (e) {
      this._err('hide', e);
    }
  }

  /** Re-fit into the current page bounds; rides tabs.onLayout (main wiring,
   *  pane.syncBounds parity). */
  syncBounds() {
    try { this._syncBounds(); } catch {}
  }

  _syncBounds() {
    if (!this.view || !this.visible) return;
    const page = this._pageBounds();
    this.view.setBounds(bubbleBoundsFor(page, this._fitW));
  }

  _pageBounds() {
    const Tabs = this.tabs && this.tabs.constructor;
    if (Tabs && typeof Tabs.pageBoundsFor === 'function') {
      return Tabs.pageBoundsFor(this.win.getContentBounds());
    }
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  /** Active-tab control flips to agent while the bubble is up (tabs.
   *  onHeldChanged wiring): the shield owns the surface — hide. */
  heldChanged(held) {
    if (held) this.hide({ reason: 'held' });
  }

  /** The ACTIVE tab started a main-frame navigation (tabs.onNavStart wiring):
   *  a stale bubble must never survive into the next document. */
  navStarted(tabId) {
    if (this.visible && (tabId == null || tabId === this._tabId)) {
      this.hide({ reason: 'navigation' });
    }
  }

  /** Pass-through mirror: window-routed input handed to the bubble view is
   *  re-dispatched onto the owning tab's webContents (sendInputEvent — the
   *  SEND_STEPS pipeline). Coordinates map view-local → page-local via the
   *  view/page bounds (pageBoundsFor geometry, no view-tree lookups). A
   *  mouseMove is inserted before presses whose position differs from the
   *  last mirrored position — a real pointer always streams moves before a
   *  click, and the probe showed the press is inert without it. Never
   *  mirrors while hidden (no view = no routed input anyway; belt). */
  _mirror(input) {
    if (!input || !this.visible || !this.view) return;
    const t = this.tabs;
    if (!t || this._tabId !== t.activeId) return;
    const tab = t.views.get(t.activeId);
    if (!tab || !tab.view || !tab.view.webContents) return;
    try {
      const b = this.view.getBounds();
      const p = this._pageBounds();
      const x = b.x - p.x + input.x;
      const y = b.y - p.y + input.y;
      const moved = !this._lastMirror || this._lastMirror.x !== x || this._lastMirror.y !== y;
      if (input.type === 'mousemove') {
        if (moved) tab.view.webContents.sendInputEvent({ type: 'mouseMove', x, y });
        this._lastMirror = { x, y };
      } else if (input.type === 'mousedown' || input.type === 'mouseup') {
        this.mirrorMoveBefore(tab.view.webContents, x, y, moved);
        const mapped = {
          type: input.type === 'mousedown' ? 'mouseDown' : 'mouseUp',
          x, y,
          button: ['left', 'middle', 'right'][input.button | 0] || 'left',
          clickCount: 1,
        };
        tab.view.webContents.sendInputEvent(mapped);
        this._lastMirror = { x, y };
      } else if (input.type === 'wheel') {
        tab.view.webContents.sendInputEvent({
          type: 'mouseWheel', x, y,
          deltaX: input.deltaX || 0, deltaY: input.deltaY || 0,
        });
        this._lastMirror = { x, y };
      }
    } catch (e) {
      this._err('mirror', e);
    }
  }

  /** The move-before-press sequencing, split out for the unit pin: sends a
   *  mouseMove first ONLY when the pointer position actually changed (a
   *  stationary press must not double-send the move — Chromium dedups
   *  identical moves anyway, but the pin documents the intent). */
  mirrorMoveBefore(wc, x, y, moved) {
    if (moved) wc.sendInputEvent({ type: 'mouseMove', x, y });
  }
}

module.exports = { StatusBubble, bubbleBoundsFor, shouldShowFor, BUBBLE_H, BUBBLE_MAX_W, BUBBLE_MIN_W };
