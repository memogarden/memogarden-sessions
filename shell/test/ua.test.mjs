import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { plainChromeUa } = require('../src/ua.cjs');

// The live Terrarium UA, captured 2026-11-30 (ifconfig.me/ua in a scratch
// session): WhatsApp Web served its "Chrome 100+" interstitial for exactly
// this string even though the embedded Chromium is 156.
const terrarium = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) memogarden-terrarium/0.1.0 Chrome/156.0.8078.109 Electron/45.5.0 Safari/537.36';
const chrome = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.109 Safari/537.36';

test('plainChromeUa strips the Electron and app-name tokens', () => {
  assert.equal(plainChromeUa(terrarium), chrome);
});

test('plainChromeUa no-ops on a real Chrome UA and is idempotent', () => {
  assert.equal(plainChromeUa(chrome), chrome);
  assert.equal(plainChromeUa(plainChromeUa(terrarium)), chrome);
});

test('plainChromeUa tolerates a missing app-name or Electron token', () => {
  const noAppName = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Electron/31.0.0 Safari/537.36';
  assert.equal(plainChromeUa(noAppName),
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
  assert.equal(plainChromeUa('not a ua at all'), 'not a ua at all');
});
