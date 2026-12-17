import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const planner = require('../src/save-planner.cjs');
const { MODES, hostishFrom, sanitizeStem, planName, planTarget, ensureExt } = planner;

// Every suite run used to leak its mkdtemp dir into /tmp (custody suite
// convention) — collect and sweep.
const tmpDirs = [];
function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'save-planner-test-'));
  tmpDirs.push(dir);
  return dir;
}
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const NOW = new Date('2026-12-17T09:30:15Z');

test('MODES: exact R2/R3 map (savePage type, mime, ext, resources marker)', () => {
  assert.deepEqual(MODES.mhtml, { savePageMode: 'MHTML', mime: 'multipart/related', ext: '.mhtml' });
  assert.deepEqual(MODES.html, { savePageMode: 'HTMLOnly', mime: 'text/html', ext: '.html' });
  assert.deepEqual(MODES['html+assets'], { savePageMode: 'HTMLComplete', mime: 'text/html', ext: '.html', resources: true });
  assert.deepEqual(Object.keys(MODES).sort(), ['html', 'html+assets', 'mhtml']);
});

test('sanitizeStem: strips disallowed chars, keeps [A-Za-z0-9._ -], 60-char cap', () => {
  assert.equal(sanitizeStem('My <Page> "Here"!', 'https://x.io/a'), 'My Page Here');
  assert.equal(sanitizeStem('a'.repeat(80), 'https://x.io/a'), 'a'.repeat(60));
  assert.equal(sanitizeStem('Quarterly Report 2026_v2.final', null), 'Quarterly Report 2026_v2.final');
  assert.equal(sanitizeStem('ünïcode—removed', 'https://x.io/a'), 'ncoderemoved');
});

test('sanitizeStem: title-or-host fallbacks (hostish, www-strip, page)', () => {
  assert.equal(sanitizeStem(null, 'https://www.example.com/some/path'), 'example.com');
  assert.equal(sanitizeStem('', 'http://deep.sub.host.io/'), 'deep.sub.host.io');
  assert.equal(sanitizeStem(null, 'not a url'), 'page');
  assert.equal(sanitizeStem(null, null), 'page');
  // a title that sanitizes to nothing falls back to hostish
  assert.equal(sanitizeStem('<<<>>>', 'https://www.example.com/a'), 'example.com');
});

test('hostishFrom: www stripped; unusable URL → page', () => {
  assert.equal(hostishFrom('https://www.example.com/a?b=c'), 'example.com');
  // hostless-but-parseable URLs (file:) yield '' — tabs.cjs parity; the
  // 'page' fallback fires through the sanitizeStem chain below
  assert.equal(hostishFrom('file:///home/x/page.html'), '');
  assert.equal(sanitizeStem(null, 'file:///home/x/page.html'), 'page');
  assert.equal(hostishFrom(null), 'page');
});

test('planName: sanitize + stamp + extension per mode (fixed clock pins the name)', () => {
  assert.equal(planName('My Page!', 'https://www.example.com/a', 'mhtml', NOW), 'My Page-20261217T093015.mhtml');
  assert.equal(planName('Docs', 'https://a.io/b', 'html', NOW), 'Docs-20261217T093015.html');
  assert.equal(planName('Docs', 'https://a.io/b', 'html+assets', NOW), 'Docs-20261217T093015.html');
  // fallback chain rides the same stem → stamp → ext shape
  assert.equal(planName(null, 'not a url', 'mhtml', NOW), 'page-20261217T093015.mhtml');
});

test('planName: unknown mode throws (mode ids are the public contract)', () => {
  assert.throws(() => planName('x', null, 'mhtmlx', NOW), TypeError);
});

test('planTarget: fresh name → direct target + <stem>_files glob', () => {
  const dir = tmpDir();
  const t = planTarget(dir, 'Rep.html');
  assert.equal(t.target, path.join(dir, 'Rep.html'));
  assert.equal(t.resourcesGlob, 'Rep_files');
});

test('planTarget: occupied name (or live .part) → (1) suffix; glob stem follows the PICKED target', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'Rep.html'), 'x');
  let t = planTarget(dir, 'Rep.html');
  assert.equal(t.target, path.join(dir, 'Rep (1).html'));
  assert.equal(t.resourcesGlob, 'Rep (1)_files');
  // a final name whose .part staging file exists counts as occupied
  fs.writeFileSync(path.join(dir, 'Rep (1).html.part'), 'x');
  t = planTarget(dir, 'Rep.html');
  assert.equal(t.target, path.join(dir, 'Rep (2).html'));
  assert.equal(t.resourcesGlob, 'Rep (2)_files');
});

test('planTarget: pre-pick happens against the REAL dir (no file created by planning)', () => {
  const dir = tmpDir();
  planTarget(dir, 'Fresh.mhtml');
  assert.deepEqual(fs.readdirSync(dir), [], 'planning never writes');
});

test('ensureExt: user-typed name made mode-correct', () => {
  assert.equal(ensureExt('My Page', 'mhtml'), 'My Page.mhtml');
  assert.equal(ensureExt('My Page.mhtml', 'mhtml'), 'My Page.mhtml');
  assert.equal(ensureExt('My Page', 'html'), 'My Page.html');
  assert.equal(ensureExt('My Page', 'html+assets'), 'My Page.html');
  assert.equal(ensureExt('My Page.html', 'mhtml'), 'My Page.html.mhtml'); // never clobbers typed text
  assert.equal(ensureExt('   ', 'mhtml'), '');
  assert.equal(ensureExt(null, 'mhtml'), '');
});

// ---- P1 additions: the orchestration's pure helpers ----

test('modeFor: exported lookup — the MODES entry or a throw (orchestration contract)', () => {
  assert.equal(planner.modeFor('mhtml'), MODES.mhtml);
  assert.equal(planner.modeFor('html'), MODES.html);
  assert.equal(planner.modeFor('html+assets'), MODES['html+assets']);
  assert.throws(() => planner.modeFor('mhtmlx'), TypeError);
  assert.throws(() => planner.modeFor(undefined), TypeError);
});

test('listResourceFiles: recursive walk (Chromium nests subdirs), deterministic order', () => {
  const dir = tmpDir();
  const resDir = path.join(dir, 'Page_files');
  fs.mkdirSync(path.join(resDir, 'img', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(resDir, 'b.css'), 'b');
  fs.writeFileSync(path.join(resDir, 'img', 'a.png'), 'a');
  fs.writeFileSync(path.join(resDir, 'img', 'sub', 'c.js'), 'c');
  assert.deepEqual(planner.listResourceFiles(resDir).map((p) => path.relative(resDir, p)),
    ['b.css', path.join('img', 'a.png'), path.join('img', 'sub', 'c.js')]);
});

test('listResourceFiles: a page with no resources is EMPTY, never an error (ENOENT/ENOTDIR)', () => {
  const dir = tmpDir();
  // a resource-less HTMLComplete save wrote no dir at all
  assert.deepEqual(planner.listResourceFiles(path.join(dir, 'Plain_files')), []);
  // a same-named FILE (junk) reads as no resources too
  fs.writeFileSync(path.join(dir, 'Odd_files'), 'junk');
  assert.deepEqual(planner.listResourceFiles(path.join(dir, 'Odd_files')), []);
});
