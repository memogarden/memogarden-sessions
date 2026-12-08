# Extension `globalThis.browser` Namespace & Tab-Tracking Design

**Status:** Shipped in `memogarden-sessions` (`4aa6953`, 2026-12-01) · **Scope:** Terrarium Electron shell (`shell/src/adapter/extension-browser-ns.preload.cjs`, `shell/src/adapter/surface.cjs`, `shell/src/extensions.cjs`, `shell/src/tabs.cjs`) · **Companion to:** [`architecture-electron-shell.html`](architecture-electron-shell.html) (§6, §11, §12).

This document explains why MV3 extensions such as 1Password crashed at service-worker startup on Electron 45 + `electron-chrome-extensions@4.10.0`, how Chromium's `chrome` vs. `browser` namespace separation works, how Terrarium bridges it generically inside the adapter seam, and when this workaround can be retired.

---

## 1. Background: `globalThis.chrome` vs. `globalThis.browser`

WebExtensions expose two global API namespaces with distinct historical contracts:

| Namespace | Origin | Call convention | Pre-Chromium-148 Chrome behavior |
|---|---|---|---|
| `chrome.*` | Chrome's proprietary extension API (~2010) | Historically callback-style (`api.fn(args, cb)` + `runtime.lastError`); MV3 also returns Promises when no callback is passed | The only namespace exposed natively |
| `browser.*` | Mozilla WebExtensions / W3C WebExtensions standard | Promise-based (`await api.fn(args)`) | **Absent** — cross-browser extensions bundled Mozilla's `webextension-polyfill`, which detects `globalThis.browser` missing and wraps `chrome` in a Promise-returning `Proxy` |

### What Chromium intended (`kExtensionBrowserNamespaceAndPolyfillSupport`)

Starting in Chromium 148 (Electron 42), Chromium enabled `kExtensionBrowserNamespaceAndPolyfillSupport` by default; in Chromium 152+ (Electron 44–45) the feature graduated unconditionally. In every extension context (service workers and extension pages), `NativeExtensionBindingsSystem::UpdateBindingsForContext` creates a native `globalThis.browser` object **separate from `globalThis.chrome`** (`browser !== chrome`) and attaches Chromium's extension API bindings to both:

1. **Standard WebExtensions without a polyfill:** Extensions authored against `browser.*` run directly on Chromium.
2. **Automatic polyfill bypass:** `webextension-polyfill` (and extension bootstrap guards like `self.browser || (self.browser = polyfill())`) explicitly short-circuit whenever `globalThis.browser?.runtime?.id` already exists.
3. **Preserving `chrome` compatibility:** Keeping `browser` as a separate top-level object lets Chromium preserve `chrome`'s legacy contract while standardizing `browser`.

In full Chrome this works because Chromium's engine populates the complete extension API surface on **both** objects.

---

## 2. Why Electron 45 + `electron-chrome-extensions@4.10.0` broke

In Terrarium's Electron 45.5.0 stack, the API surface is split across two layers:

1. **Electron's native Chromium bindings** expose only a **14-API subset** on both `chrome` and `browser`:
   `action`, `alarms`, `declarativeNetRequest`, `dom`, `extension`, `i18n`, `idle`, `management`, `permissions`, `runtime`, `scripting`, `storage`, `tabs`, `webRequest`.
   *(Verified live on Electron 45.5.0: for APIs untouched by the shim such as `alarms`, `browser.alarms === chrome.alarms` — both objects initially share Chromium's underlying bindings.)*
2. **`electron-chrome-extensions@4.10.0`** supplies the missing namespaces (`windows` including `WINDOW_ID_NONE` / `WINDOW_ID_CURRENT`, `webNavigation`, `commands`, `contextMenus`, `cookies`, `downloads`, `notifications`, `privacy`, `topSites`) and augments partial namespaces (`action`, `runtime`, `storage`, `tabs`, etc.) via its preload script (`dist/chrome-extension-api.preload.js`), **patching and calling `Object.freeze(chrome)` on `globalThis.chrome` only**. It never references `globalThis.browser`.

### Failure mode (1Password 8.12.46.29 and similar extensions)

Because Chromium populates `globalThis.browser.runtime.id` natively, `globalThis.browser` looks genuine to polyfill detectors while missing every API supplied by `electron-chrome-extensions`:

1. 1Password's MV3 module service worker (`background/background.js:88`) runs `self.browser || (self.browser = PQ())` (`PQ` = bundled `webextension-polyfill`, which also short-circuits if `globalThis.browser?.runtime?.id` exists).
2. Immediately afterward (`background/background.js:88:546755`), module init evaluates `TBe = browser.windows.WINDOW_ID_NONE`.
3. `chrome.windows.WINDOW_ID_NONE` is `-1` (patched by `electron-chrome-extensions`), but `browser.windows` is `undefined`.
4. Result: `Uncaught TypeError: Cannot read properties of undefined (reading 'WINDOW_ID_NONE')` → `Service worker registration failed. Status code: 15` → the extension loads into Electron but its service worker dies at birth and stays dead.

The exact same failure affects any extension preferring `globalThis.browser` or relying on `webextension-polyfill` (including uBlock Origin 1.75+ and Plasmo-based extensions).

- **Upstream tracking:** [`samuelmaddock/electron-browser-shell#189`](https://github.com/samuelmaddock/electron-browser-shell/issues/189) (issue), [`samuelmaddock/electron-browser-shell#190`](https://github.com/samuelmaddock/electron-browser-shell/pull/190) (open PR aliasing `globalThis.browser` to patched `chrome`), and identical 1Password reproduction in [`nuphos/nuphos#1637`](https://github.com/nuphos/nuphos/issues/1637) / [`#1638`](https://github.com/nuphos/nuphos/pull/1638).

---

## 3. Terrarium's Solution (Generic, Adapter-Seam Owned)

Rather than patching individual extensions at harvest time, Terrarium resolves the integration gap generically inside the single Electron adapter seam (`shell/src/adapter/`).

### 3.1 Execution order guarantee (Electron 45)

Electron 45 (`shell/renderer/electron_sandboxed_renderer_client.cc`, `shell/renderer/preload_environment.cc`) guarantees a deterministic, race-free startup sequence for every extension service worker (both classic and `"type": "module"`):

1. Chromium's `extensions::Dispatcher::WillEvaluateServiceWorkerOnWorkerThread` runs `NativeExtensionBindingsSystem::UpdateBindingsForContext`, creating `globalThis.chrome` and `globalThis.browser`.
2. Electron creates the isolated `PreloadRealmGlobalScope` (`process.type === 'service-worker'`, `process.contextIsolated === true`) and runs all registered `service-worker` preloads **synchronously in registration order**.
3. Only after all preloads finish does Blink evaluate the extension's service worker script or ES module graph.

The same sequential registration order applies to `type: 'frame'` preloads in extension pages (e.g., `popup/index.html`, options pages).

> **Note:** Service-worker preloads require the renderer sandbox to be enabled (`electron/electron#54322`); Terrarium always runs sandboxed.

### 3.2 Preload registration & behavior

Inside `shell/src/adapter/surface.cjs` (`extensions.host(opts)`), immediately after `new ElectronChromeExtensions(...)` registers `crx-mv2-preload` (`frame`) and `crx-mv3-preload` (`service-worker`), Terrarium registers `shell/src/adapter/extension-browser-ns.preload.cjs` for both contexts:

- `id: 'terrarium-crx-browser-ns-frame'`, `type: 'frame'`, `matches: ['chrome-extension://*/*']`
- `id: 'terrarium-crx-browser-ns-sw'`, `type: 'service-worker'`, `matches: ['chrome-extension://*/*']`
- Legacy fallback: appends to `session.setPreloads(...)` if `registerPreloadScript` is absent.

Inside the extension's main world (via `contextBridge.executeInMainWorld`, with `webFrame.executeJavaScript` / direct-call fallbacks), `syncBrowserNamespace()`:

1. **Extension-only guard:** verifies `location.href.startsWith('chrome-extension://')` so regular web pages and web service workers are never touched even without URL matching.
2. **Idempotence guard:** exits immediately if `chrome` or `browser` is absent, or if `browser === chrome`.
3. **Alias (primary, matches upstream PR `#190`):** redefines `globalThis.browser` to reference the patched `globalThis.chrome` (`enumerable: true, configurable: true, writable: true`).
4. **In-place mirror (defensive fallback):** if a future Chromium makes `globalThis.browser` non-configurable, copies each own property from `chrome` onto `browser` in place.

### 3.3 Semantic trade-off of `browser === chrome`

Aliasing `browser` to `chrome` collapses the separate-object boundary for shimmed APIs. In practice both calling conventions remain intact:

- **Shimmed APIs (`electron-chrome-extensions`):** every wrapped method rides `invokeExtension`, which is an `async` function that pops a trailing function argument as a callback if supplied (calling `callback(result)` and returning `undefined`) and otherwise returns a `Promise<result>`. Both `chrome.windows.getCurrent({}, cb)` (callback style) and `await browser.windows.getCurrent()` (Promise style) work cleanly.
- **Native MV3 APIs (Chromium 156 / Electron 45):** Chromium's MV3 `chrome.*` bindings already support both callbacks and Promises.
- **Native `globalThis.browser` absent (older Electron):** the preload does nothing, leaving `webextension-polyfill` free to install itself normally.

### 3.4 Retirement condition

Once `electron-chrome-extensions` merges and releases [`samuelmaddock/electron-browser-shell#190`](https://github.com/samuelmaddock/electron-browser-shell/pull/190) (setting `globalThis.browser = chrome` inside `chrome-extension-api.preload.js`) and Terrarium bumps past that version:

- `syncBrowserNamespace()` automatically becomes a harmless no-op (`browser === chrome`).
- At that bump, delete `shell/src/adapter/extension-browser-ns.preload.cjs`, remove its `registerPreloadScript` block in `shell/src/adapter/surface.cjs`, and drop the preload-specific unit tests (keeping the MV3 module SW fixture in `smoke.extensions.e2e.mjs` as a permanent behavioral bump gate).

---

## 4. Extension Tab & Window Store Tracking (`extensions.cjs` ↔ `tabs.cjs`)

A secondary integration bug surfaced immediately once 1Password booted past `browser.windows.WINDOW_ID_NONE`:

- `shell/src/tabs.cjs` called `this.ext.addTab(wc, this.win)`, `this.ext.selectTab(wc)`, and `this.ext.removeTab(wc)` inside `try { ... } catch {}`, but `Extensions` (`shell/src/extensions.cjs`) did not expose those forwarding methods.
- `ElectronChromeExtensions`'s internal `ExtensionStore` therefore tracked 0 windows and 0 tabs, causing `chrome.windows.getCurrent()` / `browser.windows.getCurrent()` to return `null` (throwing `Cannot read properties of null (reading 'id')` inside 1Password's startup).

### Re-entrancy invariant

`ElectronChromeExtensions` invokes host `impl` callbacks **synchronously** during store mutations:

- `host.addTab(wc, win)` calls `impl.selectTab(wc)` when the window has no active tab yet.
- `host.removeTab(wc)` calls `impl.removeTab(wc)` unconditionally.

Because `Extensions`' `impl` hooks route back into `tabs.activate(id)` and `tabs.close(id)`, naïve forwarding from `Tabs` into `host` would recurse back into `Tabs`. Terrarium prevents re-entrancy at both ends:

1. `Extensions` maintains a `WeakSet` (`this._syncing`) around `addTab`, `selectTab`, and `removeTab`; `impl.selectTab` and `impl.removeTab` return early while `this._syncing.has(wc)`.
2. `Tabs.close(id)` deletes `id` from `this.views` and `this.controls` **before** calling `this.ext.removeTab(wc)`.
3. Extension-originated `chrome.tabs.update({ active: true })` and `chrome.tabs.remove(tabId)` arrive outside `this._syncing`, so they still drive `tabs.activate` and `tabs.close` normally.
4. `Extensions.init()` also seeds any pre-existing tabs in `this.tabs.views` right after creating `this.host`, keeping startup order resilient.

---

## 5. Regression Gates & Upstream Watchlist

### Automated coverage (§12 bump gates)

- **Unit tests (`shell/test/extensions.test.mjs`):**
  - `syncBrowserNamespace`: aliasing in `chrome-extension://` contexts, idempotence, non-extension URL exclusion (`https://`, `http://`, `file://`, empty), absent-namespace no-ops, and non-configurable `globalThis.browser` in-place mirror fallback.
  - `Extensions`: safe pre-init no-ops, seeding existing tabs, shell→host forwarding without re-entrancy loops, and extension→shell `impl` callback delivery.
- **Functional E2E smoke (`shell/test/smoke.extensions.e2e.mjs`):**
  - Loads both `shell/test/fixtures/visit-marker/` (classic SW + content script) and `shell/test/fixtures/browser-ns-module/` (MV3 `"type": "module"` SW that throws at registration if `browser.windows.WINDOW_ID_NONE !== -1`).
  - Asserts both SWs are running in `session.serviceWorkers.getAllRunning()` and `ExtensionStore` tracks `{ tabs >= 1, windows >= 1 }`.

### Upstream issues to watch in future M8 slices

- [`samuelmaddock/electron-browser-shell#181`](https://github.com/samuelmaddock/electron-browser-shell/pull/181) (open PR): `electron-chrome-extensions` replaces `chrome.runtime` with a shallow spread `{ ...base, ... }` rather than patching in place, which can affect native `onMessage`/`onConnect` identity.
- [`samuelmaddock/electron-browser-shell#185`](https://github.com/samuelmaddock/electron-browser-shell/issues/185) (open issue): nested `chrome-extension://` `web_accessible_resource` iframes embedded inside HTTPS pages can lose their service-worker controller on Electron 41+ — relevant when exercising inline autofill popovers.

### Living API inventory

For the full method/event-level inventory of Chrome Extension APIs implemented, stubbed, or missing across Electron 45.5, `electron-chrome-extensions@4.10.0`, and Terrarium's shell architecture (including per-session isolation and Wayland overlay constraints), see [`memogarden/memogarden-sessions#32`](https://github.com/memogarden/memogarden-sessions/issues/32).
