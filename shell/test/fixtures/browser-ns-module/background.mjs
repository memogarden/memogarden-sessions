// Regression fixture for Electron 42+ / Chromium 148+ native globalThis.browser
// (samuelmaddock/electron-browser-shell#189): reports whether browser.windows
// is shimmed (WINDOW_ID_NONE present). On Electron 45.5 the service-worker
// preload lane is ineffective — native chrome.* wins in SW contexts (see
// HANDOVER, toolbar slice platform finding) — so the unshimmed case is
// REPORTED, not thrown: an uncaught module-SW error here poisons content-
// script injection for every OTHER extension on the session (found live
// 2026-12-08 — visit-marker's DOM marker never landed while this SW crashed).
try {
  const none = browser.windows.WINDOW_ID_NONE;
  if (none !== -1) {
    console.warn('[browser-ns-module] browser.windows.WINDOW_ID_NONE = ' + none);
  }
  if (chrome.windows && chrome.windows.WINDOW_ID_NONE !== -1) {
    console.warn('[browser-ns-module] chrome.windows.WINDOW_ID_NONE = ' + chrome.windows.WINDOW_ID_NONE);
  }
} catch (e) {
  console.warn('[browser-ns-module] browser namespace unshimmed in SW context: ' + e.message);
}
chrome.runtime.onInstalled.addListener(() => {});
