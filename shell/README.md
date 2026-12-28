# Terrarium — the memogarden-sessions session shell

A sealed, observable, self-contained browsing compartment per session.
Named for the garden metaphor: a terrarium is a living ecosystem in its own
glass — own storage, own atmosphere, observable from outside. (Name is a
proposal; rename is a 5-file grep.)

Slice 1 of the accepted shell plan: **the entire browser + custody +
trajectory + fact-proposal output, sans memogarden integration.** No
daemon, no daemon.sock, no Core — the memogarden items this session *would*
create are rendered to stdout/file for evaluation instead.

Design of record: `docs/architecture-electron-shell.html` (root of this
repo). Invariants: RFC-013 §5 + §12. Evidence base: agent memory
`memogarden-electron-shell-feasibility`.

## Run

```bash
cd shell
npm install                       # electron pinned exact; playwright is test-only
node bin/terrarium.js create finance
node bin/terrarium.js open finance            # spawns the shell, returns immediately
# ... browse, download things, close tabs ...
node bin/terrarium.js close finance           # SIGTERM → graceful save + cache purge
node bin/terrarium.js items finance           # memogarden item proposals (JSONL to stdout)
node bin/terrarium.js items finance --out /tmp/proposals.jsonl
node bin/terrarium.js list
npm test                           # node:test units
npm run smoke                      # playwright _electron end-to-end (flashes a window)
```

Root: `$MEMOGARDEN_SESSIONS_ROOT` or `~/.local/share/memogarden/sessions`
(same root as the Python daemon — layouts are compatible by design).

## Reserved default session

The name `default` is reserved, case-insensitively: the desktop entry
(`packaging/terrarium.desktop`) hands every external link click to
`terrarium open default <url>`, so that session is the link-handoff
contract, not a user-choosable label.

- `create default` / `begin --name default` (any case variant) are refused —
  pick another name.
- `open Default <url>` normalizes onto the standing `default` session (a
  stderr note says so); it never mints an uppercase-shadow session.
- If `default` doesn't exist yet, a link click auto-creates it with
  `keep: true` — `cull --expired` can never sweep it.
- `cull default` refuses without `--force` (culling breaks external link
  opens until the next click auto-recreates the session);
  `cull --expired` skips it regardless of age.
- `terrarium rename <old> <new>` legally claims or releases the reserved
  name (the paired-rename lane swap): rename is guarded (both sessions
  parked), and the Core Session entity keeps its old name — future drains
  resolve under the new one.
- Addressing it (`open`/`close`/`label`/`scope`/`items default`) works as
  for any session. The Python store refuses creating it too (its name
  charset is lowercase-only anyway).

## Keyboard shortcuts (Chromium-standard set)

| Keys | Action |
|---|---|
| Alt+← / Alt+→ | Back / Forward |
| F5 / Ctrl+R | Reload |
| Ctrl+Shift+R | Hard reload (ignore cache) |
| Ctrl+T / Ctrl+W | New tab / Close tab |
| Ctrl+Shift+T | Reopen last closed tab (in-memory; dies with the shell) |
| Ctrl+Tab / Ctrl+Shift+Tab / Ctrl+PgDn / Ctrl+PgUp | Next / previous tab |
| Ctrl+1 … Ctrl+8 | Switch to tab 1–8 |
| Ctrl+9 | Switch to last tab |
| Ctrl+L / F6 / Alt+D | Focus omnibox |
| Ctrl+F | Find in page (toolbar find row; Enter next / Shift+Enter previous / Esc close — the match stays selected for copying) |
| Ctrl+= / Ctrl+− / Ctrl+0 | Zoom in / out / actual size (Ctrl+wheel works too) |
| F11 | Fullscreen |
| Ctrl+P | Print page |
| **Ctrl+S** | Save page… (opens the save modal; also the ≡ toolbar menu) → drains as an Attachment fact |
| F12 / Ctrl+Shift+I | Page DevTools (detached) |
| Ctrl+Shift+J | Page DevTools (console) |
| Ctrl+Shift+C | Inspect element (view center) |
| Ctrl+Enter (in omnibox) | Complete to www.<host>.com and go |

Not wired (deliberate): Esc-as-stop (would steal Esc from pages — forms,
dialogs), bookmarks/downloads/history surfaces.

**On an agent-held tab (🤖):** shortcuts that don't touch the held tab
still work — new tab, tab switching, reopen closed, new/switch session,
fullscreen, save page, find, print. Steering the held tab is blocked with
a toolbar chip (reload, back/forward, close, omnibox, zoom, DevTools);
raw typing stays fenced. Classification table: `HELD_TAB_POLICY` in
`src/keymap.cjs`, documented in [docs/keymap.md §4](docs/keymap.md).

### Rebinding — no rebuild required

Shortcuts are data, not code: edit
`~/.config/terrarium/keymap.json`, restart the session — done. Full
reference (all 31 actions with shipped defaults, semantics, recipes,
overrides): **[docs/keymap.md](docs/keymap.md)**. Quick example:

```json
{
  "shortcuts": {
    "back": ["Alt+Left", "Ctrl+B"],      // keep default, add one
    "devtools": null                     // unbind entirely
  }
}
```

`TERRARIUM_KEYMAP` overrides the config path (tests / alternate profiles).
Only brand-new functionality (a verb that doesn't exist) needs a rebuild.

### Scoped sessions — the scope picker

The task-manager context menu has two begin actions: **Begin New Session**
(plain, drains to triage) and **Begin New Scoped Session** — a
pick-a-profile-style dialog (`src/picker.cjs`, spawned by
`terrarium begin --pick-scope`). Pick a configured label, type a new one,
or take the "(no scope — triage)" card; Esc/close cancels and **no session
is created**. The label list lives in `~/.config/terrarium/scopes.json`
(`{"scopes": ["Personal", …]}` — edit + done; `terrarium scopes` shows the
effective list). Scope semantics: facts from the session are born into the
scope at drain time (SG-7); an ungranted label fails the drain loudly —
never a silent triage fall. `TERRARIUM_PICKER_BIN` overrides the picker
electron binary (test hook).

## Session layout (custody parity with the composition stage)

```
<root>/<session>/
  profile/          Electron userData (= the dehydrated state)
  downloads/        custody captures (will-download; no Downloads dir exists)
  screenshots/      reserved (unwired in slice 1)
  events.jsonl      arbiter-envelope-compatible event log (seq persists)
  session.json      custody manifest (NOT PIS truth — store.py posture)
```

## What slice 1 includes

- Tab model (WebContentsView per tab, native tab strip + omnibox, accelerators)
- Restore: `navigationHistory` save/restore per tab + `persist:main` partition
  (cookies/LS/IndexedDB on disk under `profile/`); cache globs purged at close
- Custody: `will-download` → `downloads/`, sha256, `download_captured` events
- Trajectory: main-frame `did-navigate` / `did-navigate-in-page` →
  `page_visited` (edge policy parity: chrome://, chrome-error://, about:,
  devtools://, view-source:, edge: skipped; SPA routes count; reloads kept)
- Event log envelope-compatible with `arbiter.emit` (`{ts, seq, event, ...}`);
  seq continues across restarts via the manifest
- Extensions: best-effort `loadExtension` from
  `~/.local/share/memogarden/extensions` (no `electron-chrome-extensions`
  polyfills yet — that lands with integration)
- `terrarium items` — the evaluation seam: Attachment / PageVisit /
  SessionEvent fact proposals + one Session entity upsert, field-for-field
  the shapes `sessions_importer.importer` would yield

## What slice 1 deliberately excludes (integration slice)

> HISTORICAL — slice-1 scope statement, kept for the record. Most of this
> has since LANDED: co-control + agent dispatch verbs (slice 3a, since
> extended with navigate/press_key/set_files) and the input-fencing soft
> lock (field-review fence, 2026-11-29). Current state: HANDOVER.md at the
> repo root; agent-facing surface: skill/terrarium/SKILL.md.

- daemon.sock verb API, bridge pipe, arbiter (co-control: grant/commandeer),
  agent dispatch verbs, trusted-input gauntlet (M3), soft lock, signaling
  groups (no agent exists yet — every tab is operator-held), window.mg.*
  page bridge, screenshots capture, `electron-chrome-extensions`, HACM
  credential bridge

## Differences flagged for slice-2 evaluation

1. `download_captured` carries additions the daemon never recorded:
   `sha256` (computed at capture), `mime` (engine-reported, vs
   `content_type` guessed from filename — both present), `url_chain`
   (redirect chain). Invisible to the current drain (download_captured is
   EVENTS_SKIP; only named fields feed Attachment metadata) — candidates.
2. `page_visited` carries `in_page: true` for SPA same-document routes —
   a candidate fact enrichment.
3. `session_opened` / `session_closed` lifecycle events are NEW event kinds
   (the daemon never emitted them); they would drain as SessionEvent facts.
4. `drained_at` is `null` in proposals (it is a drain-time stamp);
   `storage_root` is the default store path (drain config could override).
5. `content_path` is the computed store residence
   `<h2>/<h2>/<sha256><ext>` — the drain recomputes it from the real store.

## Seam discipline

`src/adapter/surface.cjs` is the only main-process module that imports
electron (lint-enforced by `test/seam.test.mjs`; `chrome-preload.cjs` is a
renderer-context preload where electron require is the sanctioned API).
Everything version-conditioned lives in the seam.
