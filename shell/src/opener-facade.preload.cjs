'use strict';
// Opener facade preload — TWO-SIDED since issue #39 (opener side), which
// extends the issue #33 child side. The window-open handler (tabs.cjs)
// severs the Chromium opener relationship (deny + hand-created view — the
// only way to keep window-open flows INSIDE the tab registry), so the shell
// restores BOTH severed surfaces explicitly. This preload is loaded on EVERY
// tab; each half has its own gate:
//
//   CHILD half (issue #33, argv-gated `terrarium-opener-born=1`, semantics
//   UNCHANGED — installed only on window-open-born tabs):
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
//   OPENER half (issue #39, ALWAYS-ON — any page may open popups):
//   Chromium hands the deny path a null window.open return, so a parent page
//   that polls the popup handle (w.closed / same-origin w.location — the DBS
//   OAuth relay pattern) dies with a TypeError and hangs forever. The shim:
//
//   main world (installOpenerOpenShim)
//     window.open    = shim — calls the NATIVE window.open FIRST (that call
//                      is what fires the window-open event the main process
//                      turns into a born tab; its null return is discarded),
//                      then returns a synchronous facade { closed, location,
//                      postMessage, focus, close, name } registered under a
//                      fresh token in window.__terrariumOpenerChildren.
//        |  window.postMessage({__terrariumOpenerCall: kind, token, …})
//        v  (kind: open | post | location | reload | focus | close)
//   isolated world (this file, ipcRenderer)
//        |  ipcRenderer.send('chrome:opener-open', envelope)
//        v
//   main process (tabs.cjs handleOpenerOpen): token-matches the envelope to
//   the setWindowOpenHandler record for this sender, links token → child tab,
//   and pushes child liveness/URL back over 'chrome:opener-child-state' —
//   which the isolated world applies into the registry via
//   applyOpenerChildState so `facade.closed` / `facade.location` answer from
//   the latest state (same async honesty as the child half's state pushes).
//
// Why a preload and not a dom-ready executeJavaScript: the relay pages this
// exists for check `window.opener` in inline scripts that run at parse time —
// the facade must exist BEFORE page scripts (and the parent's window.open
// call is equally parse/inline-time). A sandboxed preload cannot require
// anything but 'electron', so this file is self-contained by design.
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

// ---- OPENER half (issue #39) — main-world functions below are also
// SELF-CONTAINED (serialized across worlds; no closure refs beyond window). ----

// Child-origin check used at ACCESS TIME by the facade's location surface:
// about:blank (and a never-pushed URL) inherits the opener's origin —
// Chrome parity for a just-opened popup read same-origin. file: origins are
// Chromium's 'file://' on both sides, so file:// parents read file://
// children same-origin naturally (the unit tests run on https stubs — node's
// URL pins file: origins opaque, so the file: parity is smoke-verified only).
// SELF-CONTAINED.
function openerChildSameOrigin(st) {
  var u = st.url;
  if (!u || u === 'about:blank') return true;
  try { return new URL(u).origin === location.origin; } catch (e) { return false; }
}

// SELF-CONTAINED (serialized across worlds — closure refs die). Shims
// window.open in the MAIN world: native call FIRST (that is what fires the
// window-open event tabs.cjs setWindowOpenHandler turns into a born tab —
// under deny it returns null and the return is discarded, never skipped),
// then builds + registers the facade and returns it SYNCHRONOUSLY. Plain
// `function` (not arrow) — pages may .call() it or read it as a value.
// Idempotent via the marker handle. v1 fidelity limits: the facade is not a
// real WindowProxy (no .document, no self/top/parent identity,
// `w instanceof Window` false — documented divergences).
function installOpenerOpenShim() {
  if (window.__terrariumOpenerOpenShim) return 'already';
  window.__terrariumOpenerOpenShim = true;
  var nativeOpen = typeof window.open === 'function' ? window.open.bind(window) : null;
  var children = new Map();
  window.__terrariumOpenerChildren = children; // token → facade (applyOpenerChildState writes here)
  function send(token, kind, extra) {
    var env = { __terrariumOpenerCall: kind, token: token };
    if (extra) for (var k in extra) env[k] = extra[k];
    try { window.postMessage(env, '*'); } catch (e) {}
  }
  function secErr(action) {
    return new DOMException('Blocked a frame with origin "' + location.origin
      + '" from accessing a cross-origin child window location ' + action
      + ' (terrarium opener-side facade parity, issue #39).', 'SecurityError');
  }
  function childState() { return { closed: false, url: '' }; }
  // Child-side Location surface, origin-aware AT ACCESS TIME against the
  // last pushed child URL. Same-origin: everything readable/writable.
  // Cross-origin (Chrome parity): reads throw SecurityError; ONLY the href
  // setter and replace() stay allowed (cross-origin navigation of a
  // script-opened window is legal); assign()/reload() throw cross-origin
  // (HTML CrossOriginProperties parity). Sub-property WRITES throw in both
  // modes — a v1 limit (Chrome navigates on same-origin location.search=…;
  // nothing in the target flows uses it, same honesty as the child-side
  // close() no-op).
  function makeChildLocation(st) {
    var loc = {};
    Object.defineProperty(loc, 'href', {
      get: function () {
        if (!openerChildSameOrigin(st)) throw secErr('href');
        return st.url || 'about:blank';
      },
      set: function (v) { send(st.__token, 'location', { url: String(v) }); },
      configurable: false,
    });
    var FORBIDDEN = ['host', 'hostname', 'pathname', 'port', 'protocol', 'search', 'hash', 'origin'];
    for (var i = 0; i < FORBIDDEN.length; i++) {
      (function (prop) {
        Object.defineProperty(loc, prop, {
          get: function () {
            if (!openerChildSameOrigin(st)) throw secErr('property');
            try { return new URL(st.url || 'about:blank')[prop]; } catch (e) { return ''; }
          },
          // Writes throw in BOTH modes — a documented v1 limit (Chrome
          // navigates on a same-origin location.search=…; nothing in the
          // target flows uses it, same honesty as the child-side close()).
          set: function () { throw secErr('property'); },
          configurable: true,
        });
      })(FORBIDDEN[i]);
    }
    Object.defineProperty(loc, 'replace', {
      value: function (u) { send(st.__token, 'location', { url: String(u) }); },
      configurable: true,
    });
    Object.defineProperty(loc, 'assign', {
      value: function (u) {
        if (!openerChildSameOrigin(st)) throw secErr('assign');
        send(st.__token, 'location', { url: String(u) });
      },
      configurable: true,
    });
    Object.defineProperty(loc, 'reload', {
      value: function () {
        if (!openerChildSameOrigin(st)) throw secErr('reload');
        send(st.__token, 'reload');
      },
      configurable: true,
    });
    Object.defineProperty(loc, 'toString', {
      value: function () {
        if (!openerChildSameOrigin(st)) throw secErr('toString');
        return st.url || 'about:blank';
      },
      configurable: true,
    });
    return loc;
  }
  function makeFacade(token, nameStr) {
    var st = childState();
    st.__token = token;
    var loc = makeChildLocation(st); // ONE location object per facade — identity stable across accesses
    var facade = {
      name: nameStr,
      // Chrome throws SyntaxError on a non-origin targetOrigin, DataCloneError
      // on non-cloneable payloads — mirrored here before anything is sent
      // (same validation as the child half's postMessage).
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
        send(token, 'post', { message: message, targetOrigin: to });
      },
      focus: function () { send(token, 'focus'); },
      // Script-opened parity: the opener may close a window it script-opened.
      close: function () { send(token, 'close'); },
    };
    Object.defineProperty(facade, 'closed', {
      get: function () { return !!st.closed; },
      configurable: true,
    });
    Object.defineProperty(facade, 'location', {
      get: function () { return loc; },
      set: function (v) { send(token, 'location', { url: String(v) }); },
      configurable: false,
    });
    // Registry handle for applyOpenerChildState — non-enumerable so the
    // facade's JSON/inspect surface stays clean.
    Object.defineProperty(facade, '__terrariumChildState', { value: st, configurable: true });
    return facade;
  }
  window.open = function openerShim(url, name, features) {
    // NATIVE FIRST, always: deny makes it return null, but the CALL is what
    // makes Chromium fire the window-open event the main-process handler
    // turns into a born tab. Never skipped, return never used.
    if (nativeOpen) { try { nativeOpen(url, name, features); } catch (e) {} }
    var token = 'toc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    var nameStr = String(name == null ? '' : name);
    var facade = makeFacade(token, nameStr);
    children.set(token, facade);
    var absUrl = String(url == null ? '' : url);
    try { absUrl = new URL(absUrl, location.href).href; } catch (e) {} // relative → absolute for record matching
    send(token, 'open', { url: absUrl, name: nameStr, features: String(features == null ? '' : features) });
    return facade;
  };
  return 'installed';
}

// Main → page child-state applier (issue #39): tabs.cjs pushes child
// liveness/URL per token over 'chrome:opener-child-state'; this folds it
// into the registry entry so `facade.closed` and `facade.location` answer
// from the latest push. Unknown tokens (registry cleared by navigation, or
// a stale token after the child died before the open envelope matched) are
// ignored — never throw into the push. SELF-CONTAINED.
function applyOpenerChildState(token, closed, url) {
  var reg = window.__terrariumOpenerChildren;
  if (!reg) return;
  var facade = reg.get(String(token));
  var st = facade && facade.__terrariumChildState;
  if (!st) return; // unknown token: ignore
  st.closed = !!closed;
  st.url = String(url || '');
}

// CHILD-half gate (defense in depth): the child facade installs per-view ONLY
// on opener-born tabs — the birth flag passed via
// webPreferences.additionalArguments is the hard OFF switch if it ever
// loaded anywhere else — no child facade, no child envelope listeners, no
// child relay traffic. (The PRELOAD itself loads on every tab since #39; the
// OPENER half below is always-on and needs no gate.)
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

// ---- OPENER half (issue #39) — ALWAYS-ON, no argv gate: any page may open
// popups, so every tab gets the shim + these two channels. ----
runInMainWorld(installOpenerOpenShim);

// Opener-side envelope bridge, same shape-validation posture as the child
// half (marker field, kind whitelist, per-field type checks; everything else
// is page noise). The shim's window.postMessage envelopes carry
// __terrariumOpenerCall — a DIFFERENT marker from the child half's
// __terrariumOpener, so the two listeners can never swallow each other's
// traffic. All kinds carry the registry token.
window.addEventListener('message', (ev) => {
  const d = ev && ev.data;
  if (!d || typeof d !== 'object' || typeof d.__terrariumOpenerCall !== 'string') return;
  if (typeof d.token !== 'string' || !d.token) return;
  const token = d.token.slice(0, 128);
  const kind = d.__terrariumOpenerCall;
  if (kind === 'open') {
    try {
      ipcRenderer.send('chrome:opener-open', {
        call: 'open', token,
        url: typeof d.url === 'string' ? d.url.slice(0, 2048) : '',
        name: typeof d.name === 'string' ? d.name.slice(0, 512) : '',
        features: typeof d.features === 'string' ? d.features.slice(0, 512) : '',
      });
    } catch (e) {}
  } else if (kind === 'post') {
    if (typeof d.targetOrigin !== 'string' || (d.targetOrigin !== '*' && d.targetOrigin !== '/'
      && !/^[a-z][a-z0-9+.-]*:\/\//i.test(d.targetOrigin))) return;
    const m = d.message;
    if (m === null || ['string', 'number', 'boolean'].includes(typeof m) || typeof m === 'object') {
      try { ipcRenderer.send('chrome:opener-open', { call: 'post', token, message: m, targetOrigin: d.targetOrigin }); } catch (e) {}
    }
  } else if (kind === 'location') {
    if (typeof d.url !== 'string' || !d.url) return;
    try { ipcRenderer.send('chrome:opener-open', { call: 'location', token, url: d.url.slice(0, 2048) }); } catch (e) {}
  } else if (kind === 'reload' || kind === 'focus' || kind === 'close') {
    try { ipcRenderer.send('chrome:opener-open', { call: kind, token }); } catch (e) {}
  }
});

// Main → page child-state channel (issue #39): {token, closed, url} pushes
// from tabs.cjs (match result, child navs, child close). Always-on listener —
// the applier itself is the no-op when the registry has no such token.
ipcRenderer.on('chrome:opener-child-state', (_ev, s) => {
  runInMainWorld(applyOpenerChildState, [String((s && s.token) || ''), !!(s && s.closed), String((s && s.url) || '')]);
});
