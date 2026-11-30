import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { toURL, visitable, URL_SHAPE } = require('../src/urlnorm.cjs');

test('explicit scheme passes through', () => {
  assert.equal(toURL('https://pib.uob.com.sg/auth/'), 'https://pib.uob.com.sg/auth/');
  assert.equal(toURL('file:///tmp/a.html'), 'file:///tmp/a.html');
  assert.equal(toURL('http://127.0.0.1:7428/'), 'http://127.0.0.1:7428/');
});

test('bare host gets https', () => {
  assert.equal(toURL('example.com'), 'https://example.com');
  assert.equal(toURL('example.com/path?q=1'), 'https://example.com/path?q=1');
});

test('localhost gets http (dev servers)', () => {
  assert.equal(toURL('localhost:7428'), 'http://localhost:7428');
  assert.equal(toURL('localhost/readly/'), 'http://localhost/readly/');
});

test('non-URL text becomes a search', () => {
  assert.equal(toURL('senoko energy bill'), 'https://duckduckgo.com/?q=' + encodeURIComponent('senoko energy bill'));
  assert.equal(toURL('what is a terrarium'), 'https://duckduckgo.com/?q=' + encodeURIComponent('what is a terrarium'));
});

test('empty input is null', () => {
  assert.equal(toURL('   '), null);
  assert.equal(toURL(''), null);
  assert.equal(toURL(null), null);
});

test('edge policy: internal pages are never visitable', () => {
  assert.equal(visitable('chrome://settings'), false);
  assert.equal(visitable('about:blank'), false);
  assert.equal(visitable('chrome-error://chromewebdata'), false);
  assert.equal(visitable('devtools://devtools/bundled/inspector.html'), false);
  assert.equal(visitable('view-source:https://example.com'), false);
  assert.equal(visitable('edge://flags'), false);
  assert.equal(visitable('chrome-extension://abcdef/popup.html'), false);
});

test('edge policy: real pages are visitable', () => {
  assert.equal(visitable('https://pib.uob.com.sg/auth/'), true);
  assert.equal(visitable('file:///tmp/fixture.html'), true);
  assert.equal(visitable('http://localhost:7428/'), true);
});

test('URL shape: scheme-bearing strings look like URLs (issue #13)', () => {
  assert.equal(URL_SHAPE.test('https://example.com'), true);
  assert.equal(URL_SHAPE.test('file:///tmp/a.html'), true);
  assert.equal(URL_SHAPE.test('data:text/html,<h1>ok</h1>'), true);
  assert.equal(URL_SHAPE.test('data:text/plain,hello'), true);
  assert.equal(URL_SHAPE.test('mailto:x@example.com'), true);
});

test('URL shape: non-URLs do not pass', () => {
  assert.equal(URL_SHAPE.test('--mg-url'), false);
  assert.equal(URL_SHAPE.test('--class=terrarium'), false);
  assert.equal(URL_SHAPE.test('/home/user/sessions'), false);
  assert.equal(URL_SHAPE.test('s-20261130021738'), false);
  assert.equal(URL_SHAPE.test('plain text here'), false);
  assert.equal(URL_SHAPE.test('123:456'), false);
});
