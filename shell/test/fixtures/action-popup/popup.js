// Popup-loaded sentinel for the toolbar smoke (data attribute survives the
// window's tiny preferred-size dance; a DOM probe keys off it) + the
// RUNTIME badge: setBadgeText from this FRAME context rides the
// electron-chrome-extensions shim into actionMap, and the toolbar node
// repaints via the browserAction.update push loop.
chrome.action.setBadgeText({ text: '3' });
chrome.action.setBadgeBackgroundColor({ color: '#4a7dbe' });
// Pong round-trip: settles whether popup-frame -> background-SW
// chrome.runtime messaging functions in the shell (1Password's vault
// bootstrap rides this lane). ok / fail / timeout land as data-pong for
// the smoke to assert — the diagnostic signal, not just pass/fail.
try {
  const pongTimer = setTimeout(() => {
    document.documentElement.setAttribute('data-pong', 'timeout');
  }, 3000);
  chrome.runtime.sendMessage({ ping: true }, (res) => {
    clearTimeout(pongTimer);
    document.documentElement.setAttribute('data-pong', res && res.pong ? 'ok' : 'fail');
  });
} catch (e) {
  document.documentElement.setAttribute('data-pong', 'fail');
}
document.documentElement.setAttribute('data-ext-popup', 'loaded');
