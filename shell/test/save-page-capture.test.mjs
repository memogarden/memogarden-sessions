// Save-page custody capture (P1) — three-mode orchestration pins against a
// temp session dir + a stubbed webContents (plain node, no electron — the
// DOM/serialization itself is live-scratch covered per the spec's P5).
// Pins: event field contract (custody shape + R4 capture/mode, MINUS the
// retired note key), actor resolution through ONE control-state seam,
// resource enumeration incl. nested dirs, main-before-resources emission
// order, the failure path (no partial event set + cleanup), unique-target
// pre-pick + resources stem from the PICKED target, and pane-tracker parity
// (rows + dup marking via the main-wired onSaveCaptured feed).
import { test, after } from 'node:test';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const { Tabs } = require('../src/tabs.cjs');
const planner = require('../src/save-planner.cjs');
const { sha256File } = require('../src/custody.cjs');
const { createTracker } = require('../src/downloads.cjs');

const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// The stub's mkdtemp downloadsDir is swept at suite exit (no /tmp litter).
const tmpDirs = [];
function tmpDir(prefix = 'save-capture-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function fakeLog() {
  const events = [];
  return {
    events,
    // JSON round-trip = EventLog.emit's serialization contract (undefined
    // keys — e.g. annotations when none given — drop from the record, so
    // the pins below see the REAL on-disk shape).
    emit(ev, fields) { events.push({ event: ev, fields: JSON.parse(JSON.stringify(fields)) }); },
    caps() { return events.filter((e) => e.event === 'download_captured').map((e) => e.fields); },
    one(kind) { return events.find((e) => e.event === kind); },
  };
}

function newTabs(downloadsDir, log) {
  return new Tabs({
    win: { on() {} },
    surface: {},
    log,
    sessionName: 'scratch',
    machine: 'testmach',
    downloadsDir,
  });
}

/** Inject a stub tab record shaped like tabs.cjs create() leaves it — only
 *  what savePage reads: the webContents getURL/savePage pair + title, plus
 *  optional control state (the actor seam's input). */
function stubTab(tabs, { id = 1, url = 'https://example.com/page', title = 'Example Page', control = null, save } = {}) {
  const wc = { id: 900 + id, getURL: () => url, savePage: save };
  tabs.views.set(id, { id, view: { webContents: wc }, title, loading: false, pendingVisit: null });
  if (control) tabs.controls.set(id, { control });
  tabs.activeId = id;
  return tabs.views.get(id);
}

/** Chromium-imitating savePage stub: records (target, savePageMode), writes
 *  the main file, and for HTMLComplete bundles writes the `<stem>_files`
 *  dir (resources = [relPath, content] pairs, relPath may nest). rejectWith
 *  simulates a failed serialization (optionally after leaving a partial
 *  main file and/or an empty nested resources dir). */
function stubSavePage({ bytes = '<html>saved page</html>', resources = null, rejectWith = null } = {}) {
  const calls = [];
  async function impl(target, savePageMode) {
    calls.push({ target, savePageMode });
    if (rejectWith) {
      if (rejectWith.writePartial) fs.writeFileSync(target, 'partial');
      if (rejectWith.writeEmptyResources) {
        const stem = path.basename(target, path.extname(target));
        fs.mkdirSync(path.join(path.dirname(target), stem + '_files', 'nested'), { recursive: true });
      }
      throw rejectWith.error;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
    if (resources) {
      const stem = path.basename(target, path.extname(target));
      const resDir = path.join(path.dirname(target), stem + '_files');
      for (const [rel, content] of resources) {
        const p = path.join(resDir, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
      }
    }
  }
  return { calls, impl };
}

const PAGE_URL = 'https://example.com/page';

// ---- MHTML: one event, mode mhtml, mime multipart/related ----

test('mhtml: single download_captured with the custody shape + R4 fields, MINUS note', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const { calls, impl } = stubSavePage();
  stubTab(tabs, { save: impl });

  const res = await tabs.savePage({ name: 'Page One.mhtml', mode: 'mhtml' });

  assert.equal(calls.length, 1, 'exactly one webContents.savePage call');
  assert.equal(calls[0].savePageMode, 'MHTML');
  assert.equal(path.basename(calls[0].target), 'Page One.mhtml');

  const caps = log.caps();
  assert.equal(caps.length, 1, 'MHTML → one event (R3)');
  const f = caps[0];
  assert.equal(f.capture, 'save_page');
  assert.equal(f.mode, 'mhtml');
  assert.equal(f.mime, 'multipart/related');
  assert.equal(f.content_type, 'multipart/related');
  assert.equal(f.filename, 'Page One.mhtml');
  assert.equal(f.url, PAGE_URL);
  assert.equal(f.actor, 'operator');
  assert.equal(f.session, 'scratch');
  assert.equal(f.machine, 'testmach');
  assert.equal(f.size, Buffer.byteLength('<html>saved page</html>'));
  assert.equal(f.sha256, await sha256File(path.join(dir, 'Page One.mhtml')));
  assert.match(f.sha256, /^[0-9a-f]{64}$/);
  assert.ok(f.captured_at, 'captured_at present');
  assert.ok(!('note' in f), 'R4 retires the note key');
  assert.ok(!('annotations' in f), 'no annotations key when none given');
  assert.ok(!('resource' in f), 'the main event is not a resource');
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'mhtml');
  assert.deepEqual(res.filenames, ['Page One.mhtml']);
  assert.equal(res.resources, 0);
});

// ---- HTMLOnly: one event, mode html; no resource enumeration ----

test('html: single event mode html, mime text/html; a stray _files dir is NOT enumerated', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const { calls, impl } = stubSavePage();
  stubTab(tabs, { save: impl, title: 'Plain Doc' });
  fs.writeFileSync(path.join(dir, 'Plain Doc.html_files'), 'junk'); // pre-existing junk

  const res = await tabs.savePage({ name: 'Plain Doc.html', mode: 'html' });

  assert.equal(calls[0].savePageMode, 'HTMLOnly');
  const caps = log.caps();
  assert.equal(caps.length, 1, 'HTMLOnly → one event (R3)');
  assert.equal(caps[0].mode, 'html');
  assert.equal(caps[0].mime, 'text/html');
  assert.equal(caps[0].content_type, 'text/html');
  assert.equal(res.resources, 0);
});

// ---- HTMLComplete: main first, then one event per resource (nested walk) ----

test('html+assets: main event + one per resource; ORDER main before resources; nested dirs walked', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const resources = [
    ['b.css', 'body { color: red }'],
    ['img/a.png', 'PNGBYTES'],
    ['img/sub/c.js', 'console.log(1)'],
  ];
  const { impl } = stubSavePage({ resources });
  stubTab(tabs, { save: impl });

  const hook = [];
  tabs.onSaveCaptured = (e) => hook.push(e);

  const res = await tabs.savePage({ name: 'Example Page.html', mode: 'html+assets' });

  assert.equal(res.resources, 3);
  assert.deepEqual(res.filenames, ['Example Page.html', 'b.css', 'a.png', 'c.js']);

  const caps = log.caps();
  assert.equal(caps.length, 4, 'main + three resources');
  // ORDER pin (drain matching depends on it): the main is FIRST.
  const main = caps[0];
  assert.equal(main.filename, 'Example Page.html');
  assert.ok(!('resource' in main));
  assert.equal(main.mode, 'html+assets');
  assert.equal(main.mime, 'text/html');
  assert.equal(main.capture, 'save_page');
  const resEvents = caps.slice(1);
  for (const f of resEvents) {
    assert.equal(f.resource, true, 'identifiable as a resource');
    assert.equal(f.capture, 'save_page');
    assert.equal(f.mode, 'html+assets');
    assert.equal(f.url, PAGE_URL, 'resources carry the PAGE url (R4: no per-resource URL)');
    assert.equal(f.actor, main.actor);
    assert.equal(f.session, main.session);
    assert.equal(f.machine, main.machine);
    assert.equal(f.captured_at, main.captured_at, 'one capture, one stamp');
    assert.ok(!('note' in f));
  }
  // deterministic walk order: b.css, img/a.png, img/sub/c.js — relative to downloads/
  assert.deepEqual(resEvents.map((f) => f.filename), ['b.css', 'a.png', 'c.js']);
  assert.deepEqual(resEvents.map((f) => f.path), [
    'Example Page_files/b.css',
    'Example Page_files/img/a.png',
    'Example Page_files/img/sub/c.js',
  ]);
  assert.equal(resEvents[0].sha256, await sha256File(path.join(dir, 'Example Page_files', 'b.css')));
  assert.equal(resEvents[1].size, Buffer.byteLength('PNGBYTES'));
  assert.equal(resEvents[1].content_type, 'image/png', 'mime guessed per file');
  assert.equal(resEvents[2].content_type, null, 'unknown extension guesses null (house style)');

  assert.equal(hook.length, 4, 'tracker/broadcast hook fires once per emitted capture');
  assert.deepEqual(hook.map((e) => e.resource), [false, true, true, true]);
});

// ---- actor: ONE resolver through tab control state (R4, #31) ----

test('actor: agent-held active tab stamps agent — same field on main and resources', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const { impl } = stubSavePage({ resources: [['x.css', 'x']] });
  stubTab(tabs, { save: impl, control: 'agent' });

  await tabs.savePage({ name: 'Held.html', mode: 'html+assets' });

  const caps = log.caps();
  assert.equal(caps.length, 2);
  assert.equal(caps[0].actor, 'agent');
  assert.equal(caps[1].actor, 'agent');
});

test('actor: an OPEN active tab stamps operator (no hardcoded second path)', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const { impl } = stubSavePage();
  stubTab(tabs, { save: impl }); // no control entry → controlOf 'open'

  await tabs.savePage({ name: 'Open.html', mode: 'html' });
  assert.equal(log.caps()[0].actor, 'operator');
});

test('actor: explicit opts.tab (the P2 verb path) resolves THAT tab through the same seam', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const openSave = stubSavePage();
  const heldSave = stubSavePage();
  stubTab(tabs, { id: 1, save: openSave.impl }); // active + open
  stubTab(tabs, { id: 2, save: heldSave.impl, control: 'agent' });
  tabs.activeId = 1;

  await tabs.savePage({ tab: 2, name: 'Agent Grab.html', mode: 'html' });

  assert.equal(openSave.calls.length, 0, 'the ACTIVE tab is never touched');
  assert.equal(heldSave.calls.length, 1);
  assert.equal(log.caps()[0].actor, 'agent');
  assert.equal(log.caps()[0].url, 'https://example.com/page', 'url from the SAVED tab');
});

// ---- annotations passthrough ----

test('annotations: verb-path payload rides the event verbatim (absent when not given)', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const { impl } = stubSavePage();
  stubTab(tabs, { save: impl, control: 'agent' });

  await tabs.savePage({ name: 'Ann.html', mode: 'html', annotations: { wa_chat_jid: '4915111@c.us' } });
  assert.deepEqual(log.caps()[0].annotations, { wa_chat_jid: '4915111@c.us' });
});

// ---- unique-target pre-pick + resources stem from the PICKED target ----

test('unique-target pre-pick: occupied name → (1) target; resources enumerate the PICKED stem', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  fs.writeFileSync(path.join(dir, 'Rep.html'), 'earlier capture');
  const { calls, impl } = stubSavePage({ resources: [['x.css', 'x']] });
  stubTab(tabs, { save: impl });

  const res = await tabs.savePage({ name: 'Rep.html', mode: 'html+assets' });

  assert.equal(path.basename(calls[0].target), 'Rep (1).html', 'pre-picked unique target BEFORE savePage');
  assert.equal(calls[0].savePageMode, 'HTMLComplete');
  assert.equal(res.filename, 'Rep (1).html');
  const resEvents = log.caps().filter((f) => f.resource);
  assert.deepEqual(resEvents.map((f) => f.path), ['Rep (1)_files/x.css'],
    'the (1) suffix is part of the bundle stem');
});

test('extensionless name → ensureExt at the entry (Chromium appends the type ext to an extensionless savePage target — P5.3 live find)', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const { calls, impl } = stubSavePage({});
  stubTab(tabs, { save: impl });

  const res = await tabs.savePage({ name: 'Verb Bundled', mode: 'html' });

  assert.equal(path.basename(calls[0].target), 'Verb Bundled.html',
    'the target handed to savePage carries the mode extension');
  assert.equal(res.filename, 'Verb Bundled.html');
  assert.equal(log.caps()[0].filename, 'Verb Bundled.html',
    'event filename == the staged basename (drain match key)');
});

// ---- no-name fallback: planner.planName from the tab title/url ----

test('no name given: planned from title-or-host + stamp + mode extension', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const { calls, impl } = stubSavePage();
  stubTab(tabs, { save: impl, title: 'Quarterly <Report>' });

  await tabs.savePage({ mode: 'html' });

  assert.match(path.basename(calls[0].target), /^Quarterly Report-\d{8}T\d{6}\.html$/);
});

// ---- mode validation ----

test('unknown mode: rejects (TypeError) with NOTHING emitted and nothing created', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const { calls, impl } = stubSavePage();
  stubTab(tabs, { save: impl });

  await assert.rejects(tabs.savePage({ name: 'x.html', mode: 'mhtmlx' }), TypeError);
  assert.equal(calls.length, 0, 'never reaches webContents.savePage');
  assert.equal(log.events.length, 0, 'no events at all');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('no such tab: rejects cleanly, no events', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log); // no tabs injected
  await assert.rejects(tabs.savePage({ tab: 42, name: 'x.html', mode: 'html' }), /no such tab/);
  assert.equal(log.events.length, 0);
});

// ---- failure path: NO partial event set + cleanup ----

test('savePage rejection: zero download_captured, save_page_failed logged, partial main cleaned', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const fed = [];
  tabs.onSaveCaptured = (e) => fed.push(e); // would be the tracker feed in main
  const { impl } = stubSavePage({
    rejectWith: { error: new Error('SERIALIZATION FAILED'), writePartial: true },
  });
  stubTab(tabs, { save: impl });

  await assert.rejects(tabs.savePage({ name: 'Broken.html', mode: 'mhtml' }), /save_page failed.*SERIALIZATION FAILED/);

  assert.equal(log.caps().length, 0, 'a failed save leaves NO download_captured');
  const fail = log.one('save_page_failed');
  assert.ok(fail, 'load_failed-grade event, retagged for the save path');
  assert.equal(fail.fields.url, PAGE_URL);
  assert.equal(fail.fields.mode, 'mhtml');
  assert.equal(fail.fields.actor, 'operator');
  assert.match(fail.fields.error, /SERIALIZATION FAILED/);
  assert.equal(fs.existsSync(path.join(dir, 'Broken.html')), false, 'partial main file unlinked');
  assert.equal(fed.length, 0, 'failed captures never feed tracker success rows');
});

test('savePage rejection: an empty/near-empty resources dir is removed (retry gets a fresh target)', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const { impl } = stubSavePage({
    rejectWith: { error: new Error('boom'), writePartial: true, writeEmptyResources: true },
  });
  stubTab(tabs, { save: impl });

  await assert.rejects(tabs.savePage({ name: 'Empty.html', mode: 'html+assets' }));

  assert.equal(fs.existsSync(path.join(dir, 'Empty.html')), false);
  assert.equal(fs.existsSync(path.join(dir, 'Empty.html_files')), false,
    'empty resources dir (nested-empty-dirs only) removed');
});

test('savePage rejection boundary: resources dir with REAL files is never destroyed', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const keep = path.join(dir, 'Part.html_files', 'real.css');
  const { impl } = stubSavePage({
    rejectWith: {
      error: new Error('boom'),
      writePartial: true,
      // the stub writes only on success paths — leave the real file here
      // before the call instead: pre-create via rejectWith side effect
    },
  });
  fs.mkdirSync(path.dirname(keep), { recursive: true });
  fs.writeFileSync(keep, 'real bytes');
  stubTab(tabs, { save: impl });

  await assert.rejects(tabs.savePage({ name: 'Part.html', mode: 'html+assets' }));

  assert.equal(fs.existsSync(keep), true, 'real resource bytes survive a failed save');
  assert.equal(fs.existsSync(path.join(dir, 'Part.html')), false, 'partial main still cleaned');
});

test('enumeration error: zero download_captured AT ALL (main included) + cleanup, then rejection', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const { calls, impl } = stubSavePage({ resources: [['x.css', 'x']] });
  stubTab(tabs, { save: impl });
  const fed = [];
  tabs.onSaveCaptured = (e) => fed.push(e);

  const realWalk = planner.listResourceFiles;
  planner.listResourceFiles = () => { throw new Error('EACCES simulated'); };
  try {
    await assert.rejects(
      tabs.savePage({ name: 'Assets.html', mode: 'html+assets' }),
      /enumeration failed.*EACCES simulated/,
    );
  } finally {
    planner.listResourceFiles = realWalk;
  }

  assert.equal(log.caps().length, 0, 'no main, no resources — no partial event set');
  assert.ok(log.one('save_page_failed'));
  assert.equal(fs.existsSync(path.join(dir, 'Assets.html')), false,
    'the saved main is unlinked: a file without its event would drain eventless');
  assert.equal(fed.length, 0);
  assert.equal(calls.length, 1, 'savePage itself succeeded — the failure is enumeration');
});

// ---- slice 3: save_page result enrichment (handoff #8, FG-7) ----

test('save_page result enrichment: the verb return carries size/total_size/duration_ms/path (source pin)', () => {
  const tabsSrc = fs.readFileSync(path.join(shellDir, 'src', 'tabs.cjs'), 'utf8');
  assert.match(tabsSrc,
    /return \{[^}]*\bsize\b[^}]*total_size: totalSize[^}]*duration_ms: durationMs[^}]*path: target[^}]*\}/,
    'the savePage return literal must carry size, total_size, duration_ms and path',
  );
});

test('save_page result enrichment: sizes and staging path ride the return (FG-7 — the 12-28 lane wrote 1,655.7 MB blind)', async () => {
  const dir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const resources = [['b.css', 'body { color: red }'], ['img/a.png', 'PNGBYTES']];
  const { impl } = stubSavePage({ resources });
  stubTab(tabs, { save: impl });

  const res = await tabs.savePage({ name: 'Sized.html', mode: 'html+assets' });

  const mainBytes = Buffer.byteLength('<html>saved page</html>');
  assert.equal(res.size, mainBytes, 'size = main file bytes');
  assert.equal(res.total_size, mainBytes + Buffer.byteLength('body { color: red }') + Buffer.byteLength('PNGBYTES'),
    'total_size = main + ALL enumerated resource files');
  assert.equal(res.path, path.join(dir, 'Sized.html'), 'path = absolute staging path of the main file');
  assert.ok(Number.isInteger(res.duration_ms) && res.duration_ms >= 0,
    'duration_ms present (wraps the awaited savePage call)');

  // mhtml (nothing enumerated): total_size == size
  const solo = stubSavePage();
  stubTab(tabs, { id: 2, save: solo.impl });
  const res2 = await tabs.savePage({ tab: 2, name: 'Solo.mhtml', mode: 'mhtml' });
  assert.equal(res2.size, mainBytes);
  assert.equal(res2.total_size, mainBytes, 'mhtml: total_size == size (zero enumerated resources)');
});

// ---- pane-tracker parity (the main.cjs wiring shape) ----

test('tracker parity: rows appear via the main-wired feed; re-save of the same bytes marks dup', async () => {
  const dir = tmpDir();
  const sessionDir = tmpDir();
  const log = fakeLog();
  const tabs = newTabs(dir, log);
  const tracker = createTracker({ sessionDir }); // hydration tail: no events yet
  const broadcasts = [];
  // EXACTLY the main.cjs wiring (minus pane auto-open — saves never auto-open)
  tabs.onSaveCaptured = (e) => {
    tracker.done(e);
    broadcasts.push({ type: 'event', event: 'download_captured' });
  };
  const { impl } = stubSavePage({ bytes: '<html>same bytes</html>' });
  stubTab(tabs, { save: impl });

  await tabs.savePage({ name: 'Twice.html', mode: 'html' });   // → Twice.html
  await tabs.savePage({ name: 'Twice.html', mode: 'html' });   // → Twice (1).html, same bytes

  const snap = tracker.snapshot();
  assert.equal(snap.completed.length, 2, 'instant rows — one per emitted capture');
  // completed sort: most recent first → the second save (the dup) leads
  assert.equal(snap.completed[0].filename, 'Twice (1).html');
  assert.equal(snap.completed[0].dup, true, 'dup marking via the tracker capturedShas');
  assert.equal(snap.completed[1].dup, false, 'first capture was fresh');
  assert.equal(snap.completed[1].actor, 'operator');
  assert.equal(snap.completed[0].size, Buffer.byteLength('<html>same bytes</html>'));
  const sha = await sha256File(path.join(dir, 'Twice.html'));
  assert.equal(tracker.capturedShas.has(sha), true, 'save shas land in dup detection');
  assert.equal(broadcasts.length, 2, 'daemon broadcast mirror per emitted capture');
  assert.deepEqual(broadcasts[0], { type: 'event', event: 'download_captured' }, 'custody frame shape');
});

test('tracker parity: failed saves never create success rows (source of the main.cjs wiring)', () => {
  const mainSrc = fs.readFileSync(path.join(shellDir, 'src', 'main.cjs'), 'utf8');
  const hookBody = mainSrc.slice(mainSrc.indexOf('tabs.onSaveCaptured'), mainSrc.indexOf('// Save modal (save-page slice)'));
  assert.ok(!hookBody.includes('tracker.failed'), 'no failure row for saves: the modal is the error surface');
  assert.ok(!hookBody.includes('pane.autoOpen'), 'saves never auto-open the pane (provisional 2026-12-17)');
});
