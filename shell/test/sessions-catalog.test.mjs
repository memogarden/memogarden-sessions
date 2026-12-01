// sessions-catalog.cjs — unit tests for session scanning, stale-open PID
// reconciliation, tab preview extraction (dehydrated + culled), recency
// sorting, relative times, and multi-token search across label/scope/ID/tabs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const {
  extractTabPreviews,
  formatTabPreview,
  relativeTime,
  listSessions,
  matchesQuery,
} = require('../src/sessions-catalog.cjs');

function writeSession(root, name, manifest) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ name, ...manifest }, null, 2));
}

test('extractTabPreviews handles both dehydrated entry stacks and culled flat rows', () => {
  const dehydrated = extractTabPreviews([
    {
      index: 1,
      entries: [
        { url: 'https://www.stashaway.sg/login', title: 'Login' },
        { url: 'https://app.stashaway.sg/portfolio', title: 'StashAway' },
      ],
    },
    { index: 0, entries: [{ url: 'https://wise.com/home', title: '' }] },
    { index: 0, entries: [] },
  ]);
  assert.equal(dehydrated.length, 2);
  assert.deepEqual(dehydrated[0], {
    title: 'StashAway',
    url: 'https://app.stashaway.sg/portfolio',
    host: 'app.stashaway.sg',
  });
  assert.equal(dehydrated[1].title, 'wise.com');
  assert.equal(dehydrated[1].host, 'wise.com');

  const culled = extractTabPreviews([
    { url: 'https://www.dbs.com.sg/', title: 'DBS' },
    { url: null, title: null },
  ]);
  assert.equal(culled.length, 1);
  assert.equal(culled[0].title, 'DBS');
  assert.equal(culled[0].host, 'dbs.com.sg');

  assert.equal(formatTabPreview(dehydrated), 'StashAway · wise.com');
});

test('listSessions reconciles stale-open PIDs and sorts Open → Parked → Culled by recency', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-catalog-'));
  try {
    // non-session dir and loose file ignored
    fs.mkdirSync(path.join(root, 'dbs'));
    fs.writeFileSync(path.join(root, 'daemon.pid'), '123');

    writeSession(root, 'old-parked', {
      state: 'dehydrated',
      scope: 'Household',
      last_opened_at: '2026-11-28T10:00:00+00:00',
      tabs: [],
    });
    writeSession(root, 'stale-open', {
      state: 'open',
      pid: 999999, // dead → treated as dehydrated
      scope: 'Finances',
      last_opened_at: '2026-12-01T08:00:00+00:00',
      tabs: [{ index: 0, entries: [{ url: 'https://app.stashaway.sg/', title: 'StashAway' }] }],
    });
    writeSession(root, 'live-open', {
      state: 'open',
      pid: 42,
      label: 'Daily',
      keep: true,
      last_opened_at: '2026-12-01T07:00:00+00:00',
      tabs: [],
    });
    writeSession(root, 'archived', {
      state: 'culled',
      culled_at: '2026-11-30T00:00:00+00:00',
      last_opened_at: '2026-11-20T00:00:00+00:00',
      tabs: [{ url: 'https://example.org', title: 'Old' }],
    });

    const sessions = listSessions(root, {
      nowMs: Date.parse('2026-12-01T09:00:00+00:00'),
      isPidAlive: (pid) => pid === 42,
    });
    assert.deepEqual(
      sessions.map((s) => [s.name, s.state]),
      [
        ['live-open', 'open'],
        ['stale-open', 'dehydrated'],
        ['old-parked', 'dehydrated'],
        ['archived', 'culled'],
      ]
    );
    assert.equal(sessions[0].keep, true);
    assert.equal(sessions[0].relativeTime, '2h ago');
    assert.equal(sessions[1].tabPreview, 'StashAway');
    assert.equal(sessions[1].relativeTime, '1h ago');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('matchesQuery filters multi-token across label, scope, session ID, and saved tab titles/URLs', () => {
  const s = {
    name: 's-20261201011233',
    label: null,
    scope: 'Finances',
    state: 'dehydrated',
    keep: false,
    tabs: [
      { title: 'StashAway', url: 'https://app.stashaway.sg/log-in', host: 'app.stashaway.sg' },
      { title: 'Wise: International', url: 'https://wise.com/', host: 'wise.com' },
    ],
  };
  assert.equal(matchesQuery(s, ''), true);
  assert.equal(matchesQuery(s, 'finances stash'), true);
  assert.equal(matchesQuery(s, 'wise.com'), true);
  assert.equal(matchesQuery(s, '20261201011233'), true);
  assert.equal(matchesQuery(s, 'finances household'), false);
  assert.equal(matchesQuery({ ...s, scope: null }, 'unscoped'), true);
});

test('relativeTime formats seconds, minutes, hours, days cleanly', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  assert.equal(relativeTime('2026-12-01T11:59:30Z', now), 'just now');
  assert.equal(relativeTime('2026-12-01T11:45:00Z', now), '15m ago');
  assert.equal(relativeTime('2026-12-01T09:00:00Z', now), '3h ago');
  assert.equal(relativeTime('2026-11-26T12:00:00Z', now), '5d ago');
});
