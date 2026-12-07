// Toolbar-fixture service worker: boots an MV3 SW alongside the popup
// fixture (the M8 shape). The RUNTIME badge lives in popup.js — Electron
// 45's native chrome.action in service-worker contexts is a logged no-op
// stub ("not supported in Electron") that never reaches electron-chrome-
// extensions' actionMap (found live 2026-12-07, toolbar slice), so
// SW-side badge calls cannot paint the toolbar; the popup frame is where
// the library shim actually routes.
chrome.runtime.onInstalled.addListener(() => {});
setInterval(() => {}, 1 << 30); // keep-alive: fixtures don't need rigor
