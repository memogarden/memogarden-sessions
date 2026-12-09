'use strict';
// Opener facade preload (issue #33): installs `window.opener` into the PAGE's
// main world of window-open-born tabs. The window-open handler (tabs.cjs)
// severs the Chromium opener relationship (deny + hand-created view — the
// only way to keep window-open flows INSIDE the tab registry), so the shell
// restores the severed surface explicitly:
//
//   main world (installOpenerFacade, via executeInMainWorld / webFrame —
//   the same isolated→main injection the chrome-preload vendored block uses)
//     window.opener  = facade { postMessage, closed, focus, location(set-only) }
//     window.close   = relay (closes just this TAB, never the session window)
//        |  window.postMessage(envelope) — the only cross-world channel that
//        v  reaches an isolated-world preload from the page
//   isolated world (this file, ipcRenderer)
//        |  ipcRenderer.send('chrome:opener-relay', envelope)
//        v
//   main process (tabs.cjs handleOpenerRelay): origin-checks, then delivers
//   into the opener's main world via executeJavaScript(window.postMessage…)
//   so the opener page sees a real MessageEvent with the correct event.origin.
//
// Why a preload and not a dom-ready executeJavaScript: the relay pages this
// exists for check `window.opener` in inline scripts that run at parse time —
// the facade must exist BEFORE page scripts. A sandboxed preload cannot
// require anything but 'electron', so this file is self-contained by design.
// (Sandboxed preload + contextIsolation stay ON — same posture as every tab.)
const { contextBridge, ipcRenderer, webFrame } = require('electron');

// Isolated→main injection, chrome-preload.cjs vendored-block shape: the
// primary path executes the serialized function in the main world; the
// webFrame fallback covers the same job for older builds.
function runInMainWorld(fn, args) {
  if (contextBridge && typeof contextBridge.executeInMainWorld === 'function') {
    try { contextBridge.executeInMainWorld(args ? { func: fn, args } : { func: fn }); return; } catch (e) {}
  }
  if (webFrame && typeof webFrame.executeJavaScript === 'function') {
    try { webFrame.executeJavaScript('(' + fn.toString() + ')(' + (args || []).map(JSON.stringify).join(',') + ');'); } catch (e) {}
  }
}

// SELF-CONTAINED (serialized across worlds — closure refs die). Installs the
// facade on `window` in the MAIN world. Idempotent via the marker handle.
function installOpenerFacade() {
  if (window.__terrariumOpenerFacade) return 'already';
  var st = { closed: false, url: '' };
  window.__terrariumOpenerState = st;
  function send(kind, extra) {
    var env = { __terrariumOpener: kind };
    if (extra) for (var k in extra) env[k] = extra[k];
    try { window.postMessage(env, '*'); } catch (e) {}
  }
  function secErr(action) {
    return new DOMException('Blocked a frame with origin "' + location.origin
      + '" from accessing a cross-origin opener location ' + action
      + ' (terrarium opener facade parity).', 'SecurityError');
  }
  // Cross-origin Location surface, Chrome parity: href setter-only (and
  // assignment on the location object itself), toString() readable, every
  // other member throws SecurityError on read AND write.
  var loc = {};
  Object.defineProperty(loc, 'href', {
    get: function () { throw secErr('href'); },
    set: function (v) { send('location', { url: String(v) }); },
    configurable: false,
  });
  var FORBIDDEN = ['host', 'hostname', 'pathname', 'port', 'protocol', 'search', 'hash', 'origin'];
  for (var i = 0; i < FORBIDDEN.length; i++) {
    Object.defineProperty(loc, FORBIDDEN[i], {
      get: function () { throw secErr('property'); },
      set: function () { throw secErr('property'); },
      configurable: true,
    });
  }
  Object.defineProperty(loc, 'toString', {
    value: function () { return st.url || 'about:blank'; },
    configurable: true,
  });
  var facade = {
    // Chrome throws SyntaxError on a non-origin targetOrigin, DataCloneError
    // on non-cloneable payloads — mirrored here before anything is sent.
    postMessage: function (message, targetOrigin) {
      var to;
      if (targetOrigin === '*' || targetOrigin === '/') to = targetOrigin;
      else {
        try { to = new URL(String(targetOrigin)).origin; }
        catch (e) { throw new SyntaxError("Failed to execute 'postMessage' on 'Window': Invalid target origin '"
          + String(targetOrigin) + "'"); }
      }
      try { structuredClone(message); }
      catch (e) { throw new DOMException(String((e && e.message) || e), 'DataCloneError'); }
      send('post', { message: message, targetOrigin: to });
    },
    focus: function () { send('focus'); },
    // v1 no-op: closing the opener from the child needs the full window-proxy
    // model; nothing in the target flows (login relays) uses it.
    close: function () {},
    blur: function () {},
  };
  Object.defineProperty(facade, 'closed', { get: function () { return !!st.closed; }, configurable: true });
  Object.defineProperty(facade, 'location', {
    get: function () { return loc; },
    set: function (v) { send('location', { url: String(v) }); },
    configurable: false,
  });
  window.__terrariumOpenerFacade = facade;
  Object.defineProperty(window, 'opener', {
    get: function () { return facade; },
    set: function () {},
    configurable: false,
  });
  // Chrome parity: script-opened windows close on window.close(). Native
  // Electron would route this at the hosting BrowserWindow (the whole
  // session) — relay instead, tabs.cjs closes just this tab.
  window.close = function () { send('close'); };
  return 'installed';
}

// Main → page state (opener closed / opener current URL) — kept in the main
// world's state handle so `opener.closed` and `opener.location.toString()`
// answer from the latest push. Best-effort by nature (async update).
function applyOpenerState(closed, url) {
  var st = window.__terrariumOpenerState;
  if (st) { st.closed = closed; st.url = url; }
}

// Defense in depth gate: this preload is installed per-view ONLY on
// opener-born tabs (tabs.cjs create()); the birth flag passed via
// webPreferences.additionalArguments is the hard OFF switch if it ever
// loaded anywhere else — no facade, no envelope listeners, no relay traffic.
const OPENER_BORN_FLAG = 'terrarium-opener-born=1';
const openerBorn = Array.isArray(process.argv)
  && process.argv.some((a) => String(a).includes(OPENER_BORN_FLAG));

if (openerBorn) {
  runInMainWorld(installOpenerFacade);

  // Page → shell envelope bridge. Shape-validating: only the four whitelisted
  // kinds move, fields type-checked; everything else is page noise and ignored.
  window.addEventListener('message', (ev) => {
    const d = ev && ev.data;
    if (!d || typeof d !== 'object' || typeof d.__terrariumOpener !== 'string') return;
    const kind = d.__terrariumOpener;
    if (kind === 'post') {
      if (typeof d.targetOrigin !== 'string' || (d.targetOrigin !== '*' && d.targetOrigin !== '/'
        && !/^[a-z][a-z0-9+.-]*:\/\//i.test(d.targetOrigin))) return;
      const m = d.message;
      if (m === null || ['string', 'number', 'boolean'].includes(typeof m) || typeof m === 'object') {
        try { ipcRenderer.send('chrome:opener-relay', { kind: 'post', message: m, targetOrigin: d.targetOrigin }); } catch (e) {}
      }
    } else if (kind === 'location') {
      if (typeof d.url !== 'string' || !d.url) return;
      try { ipcRenderer.send('chrome:opener-relay', { kind: 'location', url: d.url.slice(0, 2048) }); } catch (e) {}
    } else if (kind === 'focus' || kind === 'close') {
      try { ipcRenderer.send('chrome:opener-relay', { kind }); } catch (e) {}
    }
  });

  ipcRenderer.on('chrome:opener-state', (_ev, s) => {
    runInMainWorld(applyOpenerState, [!!(s && s.closed), String((s && s.url) || '')]);
  });
}
