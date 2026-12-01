// Regression fixture for Electron 42+ / Chromium 148+ native globalThis.browser
// (samuelmaddock/electron-browser-shell#189): MV3 module SW fails registration
// immediately if browser.windows is unshimmed or WINDOW_ID_NONE is missing.
const none = browser.windows.WINDOW_ID_NONE;
if (none !== -1) {
  throw new Error('expected browser.windows.WINDOW_ID_NONE === -1, got ' + none);
}
if (chrome.windows.WINDOW_ID_NONE !== -1) {
  throw new Error('expected chrome.windows.WINDOW_ID_NONE === -1');
}
chrome.runtime.onInstalled.addListener(() => {});
