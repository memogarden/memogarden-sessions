# Spec — local-file open: `toURL` path support + CLI `--mg-url` normalization

Branch: `feat/local-file-open` (worktree `/home/kureshii/.zcode/worktrees/terrarium-localfile/memogarden-sessions`)
Base: `41f03d7` (main @ 0.1.0-33 era). Do NOT merge, push, or bump pkgrel — parent session owns ship flow.

## Mission

`terrarium open <name> <local-path>` must work when a desktop launcher (Dolphin →
KIO `kde-open` → `terrarium.desktop` Exec `terrarium open default %u`) passes a
**bare filesystem path** instead of a `file://` URL. Today that chain dies
silently (window reveal only, no tab). Also: agent `navigate`/`new_tab` with
bare paths must resolve to `file://` instead of mangling into `https://home/…`.

## Root cause (verified live 2026-12-16/17, parent session)

- `xdg-open`/`kde-open` DO launch Terrarium (journal: `Started Terrarium - Web Browser` →
  `forwarded to default`) — the failure is NOT the MIME/desktop hop.
- KIO passes local files to desktop `Exec %u` as a **plain path** (`/home/…/f.html`),
  not a `file://` URI.
- CLI `open` passes it raw as `--mg-url /path` → second-instance forward →
  primary's `extractForwardedUrl` (main.cjs) only accepts scheme-shaped argv
  (URL_SHAPE) → no URL found → `reveal()` only. Silent no-op, exit 0.
  Repro: `terrarium open default /path` while open = no tab (vs `file://` URL = tab).
- Independent second trap: `toURL()` (shell/src/urlnorm.cjs) mangles bare paths
  into `https://home/…` (ERR_NAME_NOT_RESOLVED) — hit by the agent bridge
  (`bridge.cjs:136`), omnibox, and boot if extraction ever let a path through.
- Boot with closed sessions: `startUrl` extraction (main.cjs:49-56) is also
  scheme-shaped-only, so a path would be dropped there too.

## Change set (semantics — mechanics follow house style)

### 1. `shell/src/urlnorm.cjs` — `toURL()` gains path support

- New leading-path rule, evaluated before the scheme/search fallbacks: input
  starting with `/` or `~/` (PATH_SHAPE) is a local path →
  `~/` expands via `os.homedir()`, then `require('url').pathToFileURL(abs).href`.
- `pathToFileURL` failures (should not happen for absolute paths) → return `null`
  (callers treat as no-URL — same as today's empty-input behavior).
- `~` alone or `~user/x` → NOT converted (only `~/` form).
- Relative paths (`./x`, `x.html`) → NOT converted (stay in the existing
  search/https fallbacks — cwd-dependent paths are ambiguous, keep current behavior).
- Everything else unchanged: `file://` passthrough, `localhost` rule, scheme
  passthrough vs https-prefix, search fallback.

### 2. `shell/bin/terrarium.js` — normalize at the single `--mg-url` spawn seam

- The `open` command's spawn args push: `args.push('--mg-url', restArr[0])`
  becomes `args.push('--mg-url', toURL(restArr[0]))`.
- Add the import next to the existing `../src/` requires (`persist.cjs`,
  `session-meta.cjs` around line 332): `const { toURL } = require('../src/urlnorm.cjs');`
- This covers ALL CLI URL entries: desktop `open default %u`, `begin --url`
  (routes to open at line 459), `rehydrate` (= open alias, line 800).
- If `toURL(restArr[0])` returns null (empty input), keep today's behavior
  (don't push --mg-url). `restArr[0]` is guaranteed non-empty when pushed today
  — preserve the `if (restArr[0])` guard exactly.

### 3. Deliberately OUT of scope (do not touch)

- `shell/src/main.cjs` — `startUrl` / `extractForwardedUrl` stay scheme-only:
  every real bare-path entry arrives through the CLI seam (only the CLI spawns
  the shell), so CLI-side normalization covers 100% of entry paths.
- Desktop file, PKGBUILD, package.json (version), daemon python.

## Tests (shell/test/urlnorm.test.mjs)

New pins (describe block "bare local paths"):
- `toURL('/home/x/tmp/f.html')` → `file:///home/x/tmp/f.html`
- `toURL('/dir with space/f.html')` → `file:///dir%20with%20space/f.html`
- `toURL('~/f.html')` → `file://` + `os.homedir()` + `/f.html`
- `toURL('~root/f.html')` → NOT `file:` (stays existing fallback)
- `toURL('relative/path.html')` → NOT `file:` (existing fallback, unchanged)
- `toURL('file:///a.html')`, `'example.com'`, `'localhost:7428'`,
  `'words here'` → all unchanged (regression guards)
- `toURL('')` and `toURL(null)` → null (existing behavior)

Source-scan pin (loose): `bin/terrarium.js` contains `toURL(restArr[0])` at the
`--mg-url` push. Precedent: `test/electron-env.test.mjs` source-scan pins.

## Docs

- `HANDOVER.md`: new section (match existing section style/tone) with the root
  cause narrative above + slice summary. This is the durable record of the
  KIO-passes-bare-paths finding.
- `shell/skill/terrarium/SKILL.md`: update the `new_tab` table row note (currently
  "omnibox semantics — bare hosts get https") to also state absolute paths
  (`/x`, `~/x`) resolve to `file://`; touch the `navigate` row note minimally
  the same way. No other rows.

## Verification (run before reporting)

- `npm test` in `shell/` (worktree; node_modules is a symlink to the primary
  checkout — do NOT run npm install/ci, it would write through the symlink).
  Baseline 227/227 units; new pins on top, all green.
- Do NOT run smokes or any electron spawn (parent owns live verification).

## Deliverables

- Commits on `feat/local-file-open` (match `git log --oneline -10` style).
- Report back: files changed, unit counts, commit hashes, any deviations from
  this spec (deviations beyond spec get reviewed by parent, not silently kept).
