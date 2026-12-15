# Spec: reserve the `default` session name + harden the link-handoff contract

Repo: memogarden-sessions. Worktree: `~/.wt/terrarium-default-handoff`
(branch `feat/default-session-link-handoff`, off main `b12a5e7`). All
anchors below are verified against that commit.

## Why (one paragraph)

Terrarium is the system default browser. The desktop entry
(`shell/packaging/terrarium.desktop:7`) hardcodes
`Exec=/usr/bin/terrarium open default %u` — every external link click
targets the session named `default` (lowercase). The operator keeps a
standing unscoped session named `default` (label "Operator Console",
`keep: true`). Today nothing in the code treats that name as special: a
future `create`/`begin` could mint near-shadows (JS names are
case-sensitive, so `Default` would mint a separate dir that the Python
store's `NAME_RE` would then reject — inconsistent halves), the
auto-create path mints it without `keep` (sweep-eligible), and `cull`
would happily destroy it. This slice formalizes the reservation.

## Contract after this slice

1. The name `default` is RESERVED, case-insensitively, for session
   creation: `create` and `begin --name` refuse any case-variant
   (`default`, `Default`, `DEFAULT`) with a clear error. Addressing the
   existing session (`open/close/label/scope/cull/items default`) keeps
   working — the guard lives in the creation verbs, NOT in `sdir`.
2. `open` treats the reserved name as an alias: `open Default <url>`
   normalizes to the reserved session `default` (stderr note), never
   mints an uppercase-shadow dir. Exact-lowercase behavior unchanged.
3. `open`'s auto-create branch (the "link-opening must never demand a
   prior create" convenience) mints the reserved session with
   `keep: true`, so `cull --expired` can never sweep the standing
   session.
4. `cull default` refuses without `--force` (message explains the
   reserved role + the `--force` escape); `cull --expired` skips the
   reserved session outright, regardless of age/keep.
5. Python-side parity: `memogarden_sessions/store.py` refuses
   `default` at session creation (its `NAME_RE` is already
   lowercase-only).
6. The desktop `Exec=` line does NOT change (it already targets
   `default`); a comment documents the contract.

## Touchpoints (verified anchors)

- `shell/bin/terrarium.js`
  - `sdir(name)` :283-286 — charset guard `[A-Za-z0-9._-]+`,
    case-sensitive. Do not add the reservation here.
  - `create(name, opts)` :329-357 — collision die :332;
    `opts.keep` → manifest `keep` :338,354; called from `begin` :410
    (`{quiet:true, keep:!!flags['keep']}`) and from `open` auto-create
    :517-522 (`{quiet:true}`).
  - `begin(name, rest)` :366-425 — explicit name resolution :373;
    auto-name `s-<ts>` (+ `-2`/`-3` suffix) :374-378; collision die
    :380-382.
  - `open(name, rest, opts)` :511-565 — auto-create :517-522
    ("Browser convenience: link-opening must never demand a prior
    create"); forwarding detection :524-532; spawn :554-561.
  - `cullOne(sessionName, flags, sweepNote)` :207-260 — guards: open
    :211, `--yes` :216, undrained artifacts + `--force` :217-225,
    events + `--force` :226-232. Explicit cull entry: `cull` verb
    :499-509.
  - `cullExpired(flags)` :262-281 — skips open/culled :272, skips
    `keep` :273-275.
- `memogarden_sessions/store.py` — `NAME_RE` :26
  (`^[a-z0-9][a-z0-9-]{0,63}$`), `Session.__init__` :95-101, existing
  collision raise :110-113.
- `shell/packaging/terrarium.desktop` — Exec line :7 (unchanged);
  `#` comment lines are valid desktop-file syntax.
- Docs: `shell/README.md`, `shell/skill/terrarium/SKILL.md`
  (§ "Session lifecycle"), `HANDOVER.md` (append per existing format).
- Session Manager (`shell/src/sessions-picker.cjs`) needs NO change:
  its rename is label-only; it mints no session names.

## Changes

### JS CLI (`shell/bin/terrarium.js`)

1. Constant + helper near `sdir`: reserved session name `'default'`
   and `isReservedDefault(name)` = case-insensitive equality. Brief
   rationale comment citing the desktop-file contract
   (`terrarium.desktop` Exec → link handoff) — match the file's
   comment density.
2. `create`: refuse `isReservedDefault(name)` unless the call passes an
   explicit allow-reserved option (needed by `open`'s auto-create).
   Error text: `'default' is reserved for the link-handoff session
   (terrarium open default <url>) — pick another name`.
3. `begin`: same refusal for the resolved explicit name (auto-names
   never collide, so only the explicit path checks). Same error text.
4. `open`: if the requested name is a case-variant of the reserved
   name, normalize it to `default` before `sdir` and note the
   normalization on stderr (the verb already uses stderr for
   convenience notes). Keep the auto-create branch working for exact
   `default` and pass the allow-reserved flag plus `keep: true` so the
   minted manifest has `keep: true`.
5. `cullOne`: before the existing guards, refuse the reserved session
   unless `flags.force` — message explains that culling breaks external
   link opens until the next click auto-recreates, and names `--force`
   as the escape. (`sweepNote` callers never reach this because
   `cullExpired` skips first.)
6. `cullExpired`: skip `isReservedDefault(name)` before the state
   check, with a one-line comment (belt for keep-less legacy copies of
   the session).

### Python store (`memogarden_sessions/store.py`)

7. Refuse `default` at session creation with a message mirroring the
   CLI (creation only — addressing existing sessions must keep
   working). Follow the file's existing error style
   (`SessionError`).

### Packaging + docs

8. `shell/packaging/terrarium.desktop`: one comment line above the
   Exec noting `default` is the reserved link-handoff session. No
   Exec/other change.
9. `shell/README.md`: short "Reserved default session" section — the
   contract points above, phrased for users.
10. `shell/skill/terrarium/SKILL.md`: one line in § "Session
    lifecycle" — `default` is reserved (external link handoff);
    begin/create refuse it, don't task it.
11. `HANDOVER.md`: append an entry per the file's existing format.

### Tests

12. JS (`shell/test/` — follow the existing spawn-based patterns in
    `lifecycle.test.mjs`; it uses temp sessions roots; reuse its
    fixtures/helpers):
    - `create default` and `create Default` → nonzero exit, stderr
      mentions "reserved".
    - `begin --name default` and `begin --name Default` → refused
      (with `--no-open` so nothing boots).
    - `open Default` on a root that has a `default` fixture →
      normalized: no `Default/` dir created, stderr notes the
      normalization. (Assert pre-spawn or stub the electron path the
      way existing tests do — do not boot a real shell.)
    - Auto-create keeps: exercise `open default` on an empty root the
      same way existing tests exercise `open` (if no precedent exists,
      test the create-option plumbing directly instead and note it in
      the report) → manifest has `keep: true` and `name: 'default'`.
    - `cull default` (dehydrated fixture) without `--force` → refused,
      message mentions reserved; with `--yes --force` → culled.
    - `cull --expired N --yes` skips a dehydrated, aged `default`
      fixture (hand-written session.json like other fixtures) → still
      present after the sweep; an aged non-reserved control fixture IS
      culled by the same run.
    - Keep the new tests in `lifecycle.test.mjs` unless a separate
      file matches existing structure better.
13. Python (`tests/test_store.py`): creation of `default` raises with
    the reserved message; creating and addressing any other name is
    unaffected (one control case).
14. Full suites must pass from the worktree:
    - `cd shell && npm test`
    - `PYTHONPATH=<worktree> ~/memogarden/memogarden-api/.venv/bin/python -m pytest tests/ -q`

## Environment pins

- Work in `~/.wt/terrarium-default-handoff` ONLY. Never touch the
  operator's live sessions root (`~/.local/share/memogarden/sessions/`)
  — no live runs, no daemon restarts; live verification happens later
  in the parent session.
- `shell/node_modules` is absent in the worktree: create it as a
  symlink to the main checkout
  (`ln -s ~/memogarden/memogarden-sessions/shell/node_modules
  shell/node_modules`). Do NOT run `npm ci` (heavy; electron download).
- Do not run `electron`-dependent e2e smokes; unit suites only.
- Commit in conventional style matching the repo
  (`feat(cli): …`, `test(shell): …`, `docs: …` are existing shapes);
  commit the spec file
  (`notes/default-session-reservation-spec.md`) first. Do NOT push —
  the parent handles merge/push/pkgrel.
- No repo version bump here (the pkgrel bump rides the sysadmin
  PKGBUILD after merge).

## Addendum (2026-12-15, operator ruling): `rename` verb

Operator ruling: the link lane moves by PAIRED RENAME — the kept session
`s-20261210232538` (label "Default") becomes literally named `default`,
and the current `default` session (label "Operator Console") is renamed
away. Session names are the Core natural key
(`{source: 'memogarden-sessions', session, machine}`), so rename is a
deliberate, guarded operation. The swap itself is run by the parent on
the operator's live root — the subagent implements the verb + tests
only.

### `terrarium rename <old> <new>` (JS CLI)

1. Guards, in order: `old` exists (`die('no such session: ' + old)`);
   `new` does not (`die('session exists: ' + new)`); `old !== new`;
   both pass `sdir`; NEITHER session may be open — refuse with the
   existing "session is open — dehydrate first" wording when
   `state === 'open' && pidReallyAlive(pid)` (the shell owns the
   manifest and bakes paths into the running process).
2. Reservation interplay: rename BYPASSES `isReservedDefault` in both
   directions — claiming `default` (the operator's swap target) and
   releasing it are legitimate. The reservation guards MINTING
   (create/begin) only; say so in a one-line comment. The cull guards
   on the reserved name still apply afterwards.
3. Mechanics: `fs.renameSync` the directory, then update the manifest
   `name` field to the new name (atomic write via existing
   `writeManifest`). Everything else (label, scope, task, keep, tabs,
   events.jsonl, shell-argv.log) rides along untouched.
4. Output: `renamed <old> -> <new>` plus a one-line natural-key note:
   the Core Session entity under the old name persists; future drains
   resolve under the new name.
5. Tests (spawn-based, `lifecycle.test.mjs` patterns; no electron
   spawn involved):
   - round-trip on dehydrated fixtures: dir + manifest name swapped,
     old dir gone, other manifest fields unchanged;
   - refusals: old missing, new exists, old === new, either open (use
     the same open-fixture pattern the cull tests use);
   - reservation bypass both ways: `rename s-x default` and
     `rename default s-y` both succeed on fixtures;
   - `create`/`begin` still refuse `default` after a rename released
     the name (guard is on minting, not on the name's existence).
6. Docs: one line in the README "Reserved default session" section
   (rename claims/releases the reserved name; natural-key caveat);
   SKILL.md lifecycle bullet gets `rename <old> <new>` with the same
   caveat; HANDOVER entry extended.

Parent-side follow-ups (NOT for the subagent): merge, pkgrel bump,
install, then the live swap — close the open console session
(`default`), `rename default operator-console`, `rename
s-20261210232538 default`, reopen the console session. No Core-side
surgery: per the operator's accepted trade-off, the old Core Session
entity keeps its name and the renamed sessions' future drains resolve
by the new names.

## Shell discipline (mandatory — hooks do not cover subagents)

- Run kill/pkill in their OWN invocation — nothing after them in the
  same command. Kill by explicit pid captured in a prior command.
- Verify kills in a separate follow-up command
  (`ps -eo pid,cmd | grep "[p]attern"` — pgrep -f matches its own
  wrapper).
- Recursive deletes use ABSOLUTE literal paths, never relative/glob.
  Never end a compound command inside a directory a later step
  deletes.
