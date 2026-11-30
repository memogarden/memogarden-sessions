'use strict';
// Plain-Chrome User-Agent derivation. Electron injects `<appname>/<version>`
// where Chrome's own UA has nothing and appends `Electron/<version>` at the
// tail; UA-sniffing sites (WhatsApp Web, live 2026-11-30) gate on the
// unknown tokens with their "Chrome 100+" interstitial even though the
// embedded Chromium is far newer. Pure string logic — plain-node testable.

module.exports = {
  // "Mozilla/5.0 … (KHTML, like Gecko) memogarden-terrarium/0.1.0
  //  Chrome/156.0.8078.109 Electron/45.5.0 Safari/537.36"
  //   → "Mozilla/5.0 … (KHTML, like Gecko) Chrome/156.0.8078.109 Safari/537.36"
  plainChromeUa(ua) {
    if (typeof ua !== 'string') return ua;
    return ua
      .replace(/\s+Electron\/[\d.]+/, '')                 // drop the Electron token
      .replace(/\s+[\w.-]+\/[\d.]+(?=\s+Chrome\/)/, '');  // drop the app-name token
  },
};
