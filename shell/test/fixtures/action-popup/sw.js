// Toolbar-fixture service worker: boots an MV3 SW alongside the popup
// fixture (the M8 shape). The RUNTIME badge lives in popup.js — SW-context
// chrome.action calls (setIcon/setBadgeText) do NOT route into electron-
// chrome-extensions' actionMap (live probe + smoke evidence 2026-12-08;
// calls are lost at the engine layer), while FRAME-context calls do — so
// SW-side badge calls cannot paint the toolbar, and the popup frame is
// where the badge has to be set.
chrome.runtime.onInstalled.addListener(() => {});
// Popup <-> SW messaging probe (smoke asserts the verdict): a synchronous
// ping responder over Electron's native runtime messaging lane.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.ping) { sendResponse({ pong: true }); }
  return false; // synchronous response only
});
setInterval(() => {}, 1 << 30); // keep-alive: fixtures don't need rigor
