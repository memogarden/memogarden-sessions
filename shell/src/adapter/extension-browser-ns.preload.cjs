'use strict';
// Bridge Chromium's native globalThis.browser namespace (Chromium 148+ /
// Electron 42+, unconditionally created in Chromium 152+ / Electron 44-45)
// to the patched globalThis.chrome surface installed by
// electron-chrome-extensions (<=4.10.0 only patches chrome, leaving browser
// with Electron's unshimmed subset — breaking 1Password's
// browser.windows.WINDOW_ID_NONE read and any extension using browser.* or
// webextension-polyfill). Upstream: samuelmaddock/electron-browser-shell#189,
// PR #190. Idempotent no-op once upstream aliases browser === chrome.

function syncBrowserNamespace(g = globalThis) {
  // Only touch genuine extension contexts (never web pages or web SWs).
  const href = g.location && typeof g.location.href === 'string' ? g.location.href : '';
  if (!href.startsWith('chrome-extension://')) return false;
  const chrome = g.chrome;
  const browser = g.browser;
  if (!chrome || typeof chrome !== 'object') return false;
  if (!browser || typeof browser !== 'object' || browser === chrome) return false;

  // Match upstream PR #190: alias globalThis.browser to the patched chrome.
  try {
    Object.defineProperty(g, 'browser', {
      value: chrome,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    if (g.browser === chrome) return true;
  } catch {}

  // Fallback if a future engine makes globalThis.browser non-configurable:
  // mirror every own namespace from chrome onto browser in place.
  let copied = false;
  for (const key of Object.getOwnPropertyNames(chrome)) {
    try {
      const val = chrome[key];
      if (browser[key] === val) continue;
      Object.defineProperty(browser, key, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      copied = true;
    } catch {}
  }
  return copied;
}

function install(electronMod) {
  const isSw = typeof process !== 'undefined' && process.type === 'service-worker';
  const isExtFrame = typeof location !== 'undefined'
    && typeof location.href === 'string'
    && location.href.startsWith('chrome-extension://');
  if (!isSw && !isExtFrame) return;

  if (typeof process === 'undefined' || !process.contextIsolated) {
    syncBrowserNamespace(globalThis);
    return;
  }
  const { contextBridge, webFrame } = electronMod || {};
  if (contextBridge && typeof contextBridge.executeInMainWorld === 'function') {
    try {
      contextBridge.executeInMainWorld({ func: syncBrowserNamespace });
      return;
    } catch (e) {
      console.error('[terrarium] extension browser-ns sync failed:', e);
    }
  }
  if (webFrame && typeof webFrame.executeJavaScript === 'function') {
    try {
      webFrame.executeJavaScript(`(${syncBrowserNamespace.toString()})(globalThis);`);
    } catch (e) {
      console.error('[terrarium] extension browser-ns frame sync failed:', e);
    }
  }
}

if (typeof process !== 'undefined' && process.versions && process.versions.electron) {
  install(require('electron'));
}

if (typeof module !== 'undefined') {
  module.exports = { syncBrowserNamespace, install };
}
