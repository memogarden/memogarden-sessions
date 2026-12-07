// Regression fixture for Electron 42+ / Chromium 148+ native globalThis.browser
// (samuelmaddock/electron-browser-shell#189): MV3 module SW fails registration
// immediately if browser.windows is unshimmed or WINDOW_ID_NONE is missing —
// exactly how 1Password crashed pre-shim. This throw is the shim's regression
// tripwire: the service-worker preload lane DOES evaluate (live probe
// 2026-12-08 — 1Password + Bitwarden SWs run on the worktree build; 1P's
// module-scope browser.windows.WINDOW_ID_NONE read crashes without it), so a
// throw here means the shim regressed — investigate, never weaken.
const none = browser.windows.WINDOW_ID_NONE;
if (none !== -1) {
  throw new Error('expected browser.windows.WINDOW_ID_NONE === -1, got ' + none);
}
if (chrome.windows.WINDOW_ID_NONE !== -1) {
  throw new Error('expected chrome.windows.WINDOW_ID_NONE === -1');
}
chrome.runtime.onInstalled.addListener(() => {});
