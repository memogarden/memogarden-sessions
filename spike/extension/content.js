// Bridge: the daemon sets the control state on the page (main world, via
// CDP) as a DOM attribute; this content script (isolated world) reads the
// shared DOM and reports changes to the service worker, which owns the
// tab-group APIs. Polling a DOM attribute is the only channel that
// crosses the isolated-world boundary without native messaging.
(() => {
  let last = null;
  setInterval(() => {
    const state = document.documentElement.getAttribute('data-mg-control') || 'operator';
    if (state !== last) {
      last = state;
      try { chrome.runtime.sendMessage({ mgControl: state }); } catch (e) {}
    }
  }, 250);
})();
