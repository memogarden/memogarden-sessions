// Popup-loaded sentinel for the toolbar smoke (data attribute survives the
// window's tiny preferred-size dance; a DOM probe keys off it) + the
// RUNTIME badge: setBadgeText from this FRAME context rides the
// electron-chrome-extensions shim into actionMap, and the toolbar node
// repaints via the browserAction.update push loop.
chrome.action.setBadgeText({ text: '3' });
chrome.action.setBadgeBackgroundColor({ color: '#4a7dbe' });
document.documentElement.setAttribute('data-ext-popup', 'loaded');
