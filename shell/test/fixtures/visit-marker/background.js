// Smoke-fixture service worker: registering listeners on the namespaces
// the shim supplies is the point — pre-shim, this SW died at registration
// on absent namespaces (exactly how 1Password crashed on webNavigation).
chrome.runtime.onInstalled.addListener(() => {});
chrome.tabs.onUpdated.addListener((_tabId, _info, _tab) => {});
