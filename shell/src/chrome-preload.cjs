'use strict';
// Chrome-UI preload (renderer context — exempt from the seam rule: in a
// renderer, require('electron') is the sanctioned API). Exposes only the
// tab-strip contract; page content gets window.mg.* in the integration
// slice, never this. The vendored browser-action component below needs
// webFrame too (executeInMainWorld fallback path).
const { contextBridge, ipcRenderer, webFrame } = require('electron');

contextBridge.exposeInMainWorld('terrarium', {
  state: (cb) => ipcRenderer.on('chrome:state', (_e, s) => cb(s)),
  focusOmni: (cb) => ipcRenderer.on('chrome:focus-omni', () => cb()),
  grabNote: (cb) => ipcRenderer.on('chrome:grab-note', (_e, id) => cb(id)),
  renameSession: (cb) => ipcRenderer.on('chrome:rename-session', (_e, data) => cb(data)),
  downloads: (cb) => ipcRenderer.on('chrome:downloads', (_e, d) => cb(d)),
  // Find in page (Ctrl+F): the main-process FindController pushes the open
  // signal (accelerator runner), the found-in-page counters, and the hide
  // signal (bar closed or the find tab switched away).
  findOpen: (cb) => ipcRenderer.on('chrome:find-open', (_e, data) => cb(data)),
  findResult: (cb) => ipcRenderer.on('chrome:find-result', (_e, d) => cb(d)),
  findHide: (cb) => ipcRenderer.on('chrome:find-hide', () => cb()),
  // Blocked-hotkey chip (held-hotkeys slice): main pushes when a blocked
  // hotkey (shield gate) or an omnibox navigate (agent-held active tab)
  // is refused — the renderer shows the toolbar pill for ~2.6s.
  hotkeyBlocked: (cb) => ipcRenderer.on('chrome:hotkey-blocked', (_e, d) => cb(d)),
  invoke: (action, args) => ipcRenderer.invoke('chrome:invoke', action, args),
});

// ---- VENDORED: electron-chrome-extensions@4.10.0 dist/cjs/browser-action.js (MIT) ----
// Source: node_modules/electron-chrome-extensions/dist/cjs/browser-action.js
// Vendored because sandboxed preloads cannot require() non-builtin modules. Re-vendor
// (copy the file body, drop the CJS export boilerplate) when bumping the library; a
// drift-guard test (test/extension-toolbar.test.mjs) pins the IPC surface.
// Local deltas from upstream: `import_electron.ipcRenderer/contextBridge/webFrame`
// resolved to the preload's own requires (above); the CJS export scaffolding
// (__defProp/__export/module.exports) is dropped. Everything else is upstream
// verbatim (the MAIN-world custom element definitions run through
// contextBridge.executeInMainWorld, Electron 45).
var injectBrowserAction = () => {
  const actionMap = /* @__PURE__ */ new Map();
  const observerCounts = /* @__PURE__ */ new Map();
  const internalEmitter = process;
  const invoke = (name, partition, ...args) => {
    return ipcRenderer.invoke("crx-msg-remote", partition, name, ...args);
  };
  const __browserAction__ = {
    addEventListener(name, listener) {
      internalEmitter.addListener(`-actions-${name}`, listener);
    },
    removeEventListener(name, listener) {
      internalEmitter.removeListener(`-actions-${name}`, listener);
    },
    getAction(extensionId) {
      return actionMap.get(extensionId);
    },
    async getState(partition) {
      const state = await invoke("browserAction.getState", partition);
      for (const action of state.actions) {
        actionMap.set(action.id, action);
      }
      queueMicrotask(() => internalEmitter.emit("-actions-update", state));
      return state;
    },
    activate: (partition, details) => {
      return invoke("browserAction.activate", partition, details);
    },
    addObserver(partition) {
      let count = observerCounts.has(partition) ? observerCounts.get(partition) : 0;
      count = count + 1;
      observerCounts.set(partition, count);
      if (count === 1) {
        invoke("browserAction.addObserver", partition);
      }
    },
    removeObserver(partition) {
      let count = observerCounts.has(partition) ? observerCounts.get(partition) : 0;
      count = Math.max(count - 1, 0);
      observerCounts.set(partition, count);
      if (count === 0) {
        invoke("browserAction.removeObserver", partition);
        observerCounts.delete(partition);
      }
    }
  };
  ipcRenderer.on("browserAction.update", () => {
    for (const partition of observerCounts.keys()) {
      __browserAction__.getState(partition);
    }
  });
  function mainWorldScript() {
    const DEFAULT_PARTITION = "_self";
    const browserAction = globalThis.browserAction || __browserAction__;
    class BrowserActionElement extends HTMLButtonElement {
      get id() {
        return this.getAttribute("id") || "";
      }
      set id(id) {
        this.setAttribute("id", id);
      }
      get tab() {
        const tabId = parseInt(this.getAttribute("tab") || "", 10);
        return typeof tabId === "number" && !isNaN(tabId) ? tabId : -1;
      }
      set tab(tab) {
        this.setAttribute("tab", `${tab}`);
      }
      get partition() {
        return this.getAttribute("partition");
      }
      set partition(partition) {
        if (partition) {
          this.setAttribute("partition", partition);
        } else {
          this.removeAttribute("partition");
        }
      }
      get alignment() {
        return this.getAttribute("alignment") || "";
      }
      set alignment(alignment) {
        this.setAttribute("alignment", alignment);
      }
      static get observedAttributes() {
        return ["id", "tab", "partition", "alignment"];
      }
      constructor() {
        super();
        this.addEventListener("click", this.onClick.bind(this));
        this.addEventListener("contextmenu", this.onContextMenu.bind(this));
      }
      connectedCallback() {
        if (this.isConnected) {
          this.update();
        }
      }
      disconnectedCallback() {
        if (this.updateId) {
          cancelAnimationFrame(this.updateId);
          this.updateId = void 0;
        }
        if (this.pendingIcon) {
          this.pendingIcon = void 0;
        }
      }
      attributeChangedCallback() {
        if (this.isConnected) {
          this.update();
        }
      }
      activate(event) {
        const rect = this.getBoundingClientRect();
        browserAction.activate(this.partition || DEFAULT_PARTITION, {
          eventType: event.type,
          extensionId: this.id,
          tabId: this.tab,
          alignment: this.alignment,
          anchorRect: {
            x: rect.left,
            y: rect.top,
            width: rect.width,
            height: rect.height
          }
        });
      }
      onClick(event) {
        this.activate(event);
      }
      onContextMenu(event) {
        event.stopImmediatePropagation();
        event.preventDefault();
        this.activate(event);
      }
      getBadge() {
        let badge = this.badge;
        if (!badge) {
          this.badge = badge = document.createElement("div");
          badge.className = "badge";
          badge.part = "badge";
          this.appendChild(badge);
        }
        return badge;
      }
      update() {
        if (this.updateId) return;
        this.updateId = requestAnimationFrame(this.updateCallback.bind(this));
      }
      updateIcon(info) {
        const iconSize = 32;
        const resizeType = 2;
        const searchParams = new URLSearchParams({
          tabId: `${this.tab}`,
          partition: `${this.partition || DEFAULT_PARTITION}`
        });
        if (info.iconModified) {
          searchParams.append("t", info.iconModified);
        }
        const iconUrl = `crx://extension-icon/${this.id}/${iconSize}/${resizeType}?${searchParams.toString()}`;
        const bgImage = `url(${iconUrl})`;
        if (this.pendingIcon) {
          this.pendingIcon.onload = this.pendingIcon.onerror = () => {
          };
          this.pendingIcon = void 0;
        }
        const img = this.pendingIcon = new Image();
        img.onerror = () => {
          if (this.isConnected) {
            this.classList.toggle("no-icon", true);
            if (this.title) {
              this.dataset.letter = this.title.charAt(0);
            }
            this.pendingIcon = void 0;
          }
        };
        img.onload = () => {
          if (this.isConnected) {
            this.classList.toggle("no-icon", false);
            this.style.backgroundImage = bgImage;
            this.pendingIcon = void 0;
          }
        };
        img.src = iconUrl;
      }
      updateCallback() {
        this.updateId = void 0;
        const action = browserAction.getAction(this.id);
        const activeTabId = this.tab;
        const tabInfo = activeTabId > -1 ? action.tabs[activeTabId] : {};
        const info = { ...tabInfo, ...action };
        this.title = typeof info.title === "string" ? info.title : "";
        this.updateIcon(info);
        if (info.text) {
          const badge = this.getBadge();
          badge.textContent = info.text;
          badge.style.color = "#fff";
          badge.style.backgroundColor = info.color;
        } else if (this.badge) {
          this.badge.remove();
          this.badge = void 0;
        }
      }
    }
    customElements.define("browser-action", BrowserActionElement, { extends: "button" });
    class BrowserActionListElement extends HTMLElement {
      constructor() {
        super();
        this.observing = false;
        this.fetchState = async () => {
          try {
            await browserAction.getState(this.partition || DEFAULT_PARTITION);
          } catch {
            console.error(
              `browser-action-list failed to update [tab: ${this.tab}, partition: '${this.partition}']`
            );
          }
        };
        this.update = (state) => {
          const tabId = typeof this.tab === "number" && this.tab >= 0 ? this.tab : state.activeTabId || -1;
          for (const action of state.actions) {
            let browserActionNode = this.shadowRoot?.querySelector(
              `[id=${action.id}]`
            );
            if (!browserActionNode) {
              const node = document.createElement("button", {
                is: "browser-action"
              });
              node.id = action.id;
              node.className = "action";
              node.alignment = this.alignment;
              node.part = "action";
              browserActionNode = node;
              this.shadowRoot?.appendChild(browserActionNode);
            }
            if (this.partition) browserActionNode.partition = this.partition;
            if (this.alignment) browserActionNode.alignment = this.alignment;
            browserActionNode.tab = tabId;
          }
          const actionNodes = Array.from(
            this.shadowRoot?.querySelectorAll(".action")
          );
          for (const actionNode of actionNodes) {
            if (!state.actions.some((action) => action.id === actionNode.id)) {
              actionNode.remove();
            }
          }
        };
        const shadowRoot = this.attachShadow({ mode: "open" });
        const style = document.createElement("style");
        style.textContent = `
:host {
  display: flex;
  flex-direction: row;
  gap: 5px;
}

.action {
  width: 28px;
  height: 28px;
  background-color: transparent;
  background-position: center;
  background-repeat: no-repeat;
  background-size: 70%;
  border: none;
  border-radius: 4px;
  padding: 0;
  position: relative;
  outline: none;
}

.action:hover {
  background-color: var(--browser-action-hover-bg, rgba(255, 255, 255, 0.3));
}

.action.no-icon::after {
  content: attr(data-letter);
  text-transform: uppercase;
  font-size: .7rem;
  background-color: #757575;
  color: white;
  border-radius: 4px;
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 80%;
  height: 80%;
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
}

.badge {
  box-shadow: 0px 0px 1px 1px var(--browser-action-badge-outline, #444);
  box-sizing: border-box;
  max-width: 100%;
  height: 12px;
  padding: 0 2px;
  border-radius: 2px;
  position: absolute;
  bottom: 1px;
  right: 0;
  pointer-events: none;
  line-height: 1.5;
  font-size: 9px;
  font-weight: 400;
  overflow: hidden;
  white-space: nowrap;
}`;
        shadowRoot.appendChild(style);
      }
      get tab() {
        const tabId = parseInt(this.getAttribute("tab") || "", 10);
        return typeof tabId === "number" && !isNaN(tabId) ? tabId : null;
      }
      set tab(tab) {
        if (typeof tab === "number") {
          this.setAttribute("tab", `${tab}`);
        } else {
          this.removeAttribute("tab");
        }
      }
      get partition() {
        return this.getAttribute("partition");
      }
      set partition(partition) {
        if (partition) {
          this.setAttribute("partition", partition);
        } else {
          this.removeAttribute("partition");
        }
      }
      get alignment() {
        return this.getAttribute("alignment") || "";
      }
      set alignment(alignment) {
        this.setAttribute("alignment", alignment);
      }
      static get observedAttributes() {
        return ["tab", "partition", "alignment"];
      }
      connectedCallback() {
        if (this.isConnected) {
          this.startObserving();
          this.fetchState();
        }
      }
      disconnectedCallback() {
        this.stopObserving();
      }
      attributeChangedCallback(name, oldValue, newValue) {
        if (oldValue === newValue) return;
        if (this.isConnected) {
          this.fetchState();
        }
      }
      startObserving() {
        if (this.observing) return;
        browserAction.addEventListener("update", this.update);
        browserAction.addObserver(this.partition || DEFAULT_PARTITION);
        this.observing = true;
      }
      stopObserving() {
        if (!this.observing) return;
        browserAction.removeEventListener("update", this.update);
        browserAction.removeObserver(this.partition || DEFAULT_PARTITION);
        this.observing = false;
      }
    }
    customElements.define("browser-action-list", BrowserActionListElement);
  }
  if (process.contextIsolated) {
    contextBridge.exposeInMainWorld("browserAction", __browserAction__);
    if ("executeInMainWorld" in contextBridge) {
      contextBridge.executeInMainWorld({
        func: mainWorldScript
      });
    } else {
      webFrame.executeJavaScript(`(${mainWorldScript}());`);
    }
  } else {
    mainWorldScript();
  }
};

// ---- Terrarium glue (extension toolbar slice, M8) ----
// The vendored code defines <browser-action-list> in the MAIN world
// (contextBridge.executeInMainWorld); the custom-element registry is
// per-JS-world, so the host element is ALSO created in the main world —
// an element created from this isolated world would never upgrade. DOM
// nodes are shared across worlds, so nothing else is needed: the element
// upgrades at insertion, and chrome UI CSS can style its parts.
try {
  injectBrowserAction(); // must run before any element creation
} catch (e) { console.warn('[ext-toolbar] component init failed:', e); }

// NO `tab` attribute sync from the chrome:state push here: the shell's
// activeId is a nextId counter, while the library's tab id space is
// webContents ids (store.getTabById) — an attribute in the wrong id space
// makes every toolbar click throw "Unable to get active tab" in the main
// process. The element already follows the active tab via the
// state.activeTabId field of browserAction.getState (webContents id,
// tracked by host.selectTab forwarding) — verified against 4.10.0.
try {
  const insertList = () => {
    if (document.getElementById('ext-actions')) return true;
    const toolbar = document.getElementById('toolbar');
    if (!toolbar) return false;
    const el = document.createElement('browser-action-list');
    el.id = 'ext-actions';
    // 'persist:main' = the extensions session (the chrome UI displays on
    // the default one). LOAD-BEARING: the component defaults to "_self"
    // (wrong session) without the attribute.
    el.setAttribute('partition', 'persist:main');
    toolbar.insertBefore(el, document.getElementById('session-pill'));
    return true;
  };
  const runInMainWorld = (fn) => {
    if (typeof contextBridge.executeInMainWorld === 'function') {
      return contextBridge.executeInMainWorld({ func: fn });
    }
    return webFrame.executeJavaScript('(' + fn.toString() + ')();');
  };
  document.addEventListener('DOMContentLoaded', () => {
    try {
      runInMainWorld(insertList);
    } catch (e) { console.warn('[ext-toolbar] toolbar insert failed:', e); }
  });
} catch (e) { console.warn('[ext-toolbar] glue init failed:', e); }
