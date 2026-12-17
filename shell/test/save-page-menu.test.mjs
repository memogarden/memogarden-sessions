import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const keymap = require(path.join(shellDir, 'src', 'keymap.cjs'));
const src = (p) => fs.readFileSync(path.join(shellDir, p), 'utf8');

// ---- keymap pins (R9 + R1) ----

test('save_page: ACTION id unchanged, shipped binding unchanged (no rebinding churn)', () => {
  assert.deepEqual(keymap.DEFAULT_KEYMAP.save_page, ['CmdOrCtrl+S']);
});

test('R9 label: "Save page…" — ellipsis signals modal; find ellipsis precedent untouched', () => {
  assert.equal(keymap.LABELS.save_page, 'Save page…');
  assert.equal(keymap.labelFor('save_page'), 'Save page…');
  assert.equal(keymap.LABELS.find, 'Find in page…');
});

test('MENU_SECTIONS placement unchanged: save_page stays in the print/fullscreen section', () => {
  assert.ok(
    keymap.MENU_SECTIONS.some((entry) => Array.isArray(entry)
      && JSON.stringify(entry) === JSON.stringify(['print', 'save_page', 'fullscreen'])),
    'print/save_page/fullscreen section intact'
  );
});

test('hidden application menu spec: save_page item carries the new label + accelerator', () => {
  const items = keymap.buildMenuSpec(keymap.DEFAULT_KEYMAP).filter((i) => i.action === 'save_page');
  assert.equal(items.length, 1);
  assert.equal(items[0].label, 'Save page…');
  assert.deepEqual(items[0].accelerators, ['CmdOrCtrl+S']);
});

test('≡ page menu spec: one item, effective accelerator shown, structure admits future items', () => {
  const spec = keymap.buildPageMenuSpec(keymap.DEFAULT_KEYMAP.save_page);
  assert.ok(Array.isArray(spec));
  assert.equal(spec.length, 1);
  assert.equal(spec[0].id, 'save_page');
  assert.equal(spec[0].label, 'Save page…');
  assert.equal(spec[0].accelerator, 'CmdOrCtrl+S');
  // a USER REBIND shows on the menu (the effective binding rides in)
  const rebound = keymap.buildPageMenuSpec(['Ctrl+Alt+S']);
  assert.equal(rebound[0].accelerator, 'Ctrl+Alt+S');
  // unbound ([]): item stays, no accelerator key
  const unbound = keymap.buildPageMenuSpec([]);
  assert.equal(unbound.length, 1);
  assert.ok(!('accelerator' in unbound[0]));
});

// ---- wiring pins (source scans — the extension-toolbar idiom) ----

test('chrome toolbar: static ≡ button AFTER the session pill, text glyph U+2261', () => {
  const html = src('src/chrome/index.html');
  const pillIdx = html.indexOf('id="session-pill"');
  const menuIdx = html.indexOf('id="page-menu"');
  assert.ok(pillIdx >= 0, 'session pill present');
  assert.ok(menuIdx > pillIdx, '≡ button sits after the session pill');
  assert.match(html, /<button id="page-menu" title="Page menu">≡<\/button>/);
});

test('chrome renderer: ≡ click invokes open_page_menu with the button rect (pill precedent)', () => {
  const rendererSrc = src('src/chrome/renderer.js');
  assert.match(rendererSrc, /invoke\('open_page_menu'/);
  assert.match(rendererSrc, /getBoundingClientRect\(\)/);
});

test('main: RUNNERS.save_page opens the modal; NO bare instant-save caller remains', () => {
  const mainSrc = src('src/main.cjs');
  assert.match(mainSrc, /save_page: \(\) => openSaveModal\(\)/);
  assert.ok(!mainSrc.includes('tabs.savePage()'), 'the instant Ctrl+S path is removed');
  // modal Save is the only tabs.savePage caller (P0 scaffold pass-through)
  assert.match(mainSrc, /tabs\.savePage\(\{ name, mode \}\)/);
});

test('main: ≡ native menu wired via the pure spec + anchored popup; modal confirm/cancel handlers', () => {
  const mainSrc = src('src/main.cjs');
  assert.match(mainSrc, /open_page_menu/);
  assert.match(mainSrc, /keymap\.buildPageMenuSpec\(km\.map\.save_page\)/);
  assert.match(mainSrc, /surface\.menu\.popup\(surface\.menu\.build\(template\), win, args\)/);
  assert.match(mainSrc, /save_modal_confirm/);
  assert.match(mainSrc, /save_modal_cancel/);
  assert.match(mainSrc, /SaveModal\.modeFor\(/);
});

test('main: close contract wired (window-resize hook + tab-switch chain)', () => {
  const mainSrc = src('src/main.cjs');
  assert.match(mainSrc, /onWindowResize = \(\) => saveModal\.hide\(\{ reason: 'resize' \}\)/);
  assert.match(mainSrc, /saveModal\.hide\(\{ reason: 'tab-switch' \}\)/);
  assert.match(mainSrc, /tabs\.onLayout = \(\) => \{ pane\.syncBounds\(\); saveModal\.syncBounds\(\); \}/);
});

test('tabs: resize hook fires the onWindowResize hook; savePage scaffold honors a modal name', () => {
  const tabsSrc = src('src/tabs.cjs');
  assert.match(tabsSrc, /this\.onWindowResize = null;/);
  assert.match(tabsSrc, /if \(this\.onWindowResize\) \{ try \{ this\.onWindowResize\(\); \} catch \{\} \}/);
  assert.match(tabsSrc, /savePage\(opts = \{\}\)/);
  assert.match(tabsSrc, /planTarget\(this\.downloadsDir, opts\.name\)\.target/);
});

test('save-modal.html: R2 contents exactly (labels, defaults, Save/Cancel)', () => {
  const modalSrc = src('src/chrome/save-modal.html');
  assert.ok(modalSrc.includes('>Save page</b>'), 'title "Save page"');
  assert.ok(modalSrc.includes('id="save-name"'), 'editable name field');
  assert.match(modalSrc, /id="mode-mhtml" checked/, 'Bundle into single HTML DEFAULT SELECTED');
  assert.ok(modalSrc.includes('Bundle into single HTML'));
  assert.ok(/> ?Save HTML</.test(modalSrc), 'visible label is exactly "Save HTML"');
  assert.ok(!/> ?HTML only\s*</.test(modalSrc), 'never "HTML only"');
  assert.ok(modalSrc.includes('include page assets'), 'assets sub-checkbox');
  assert.match(modalSrc, /id="mode-assets" disabled/, 'assets sub-checkbox DEFAULT UNCHECKED + disabled');
  assert.ok(modalSrc.includes('>Save</button>'), 'Save button');
  assert.ok(modalSrc.includes('>Cancel</button>'), 'Cancel button');
});

test('savemodal-preload.cjs: exposes init/confirm/cancel (pane-preload idiom)', () => {
  const preloadSrc = src('src/chrome/savemodal-preload.cjs');
  assert.match(preloadSrc, /exposeInMainWorld\('terrariumSaveModal'/);
  assert.match(preloadSrc, /savemodal:init/);
  assert.match(preloadSrc, /'save_modal_confirm'/);
  assert.match(preloadSrc, /'save_modal_cancel'/);
});
