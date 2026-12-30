# Opener-side window.open facade — implementation spec (memogarden-sessions#39)

- Repo: `/home/kureshii/.wt/sessions-opener-facade` (awt worktree of
  `~/memogarden/memogarden-sessions`, branch `feat/opener-side-facade`)
- Work only inside this worktree. **Do NOT touch `~/memogarden/memogarden-sessions`
  (the primary checkout), any live Terrarium session, or the operator's
  session `s-20261201011233`.**
- Issue of record: memogarden-sessions#39 (GitHub) — root cause + evidence.
  Read it for context; this spec is the implementation contract.
- Record of record: `notes/opener-side-facade-slice.md` (this file) —
  update it as the slice proceeds, commit as you go.

## 0. Shell discipline (no subagent hooks cover you)

- Run kill/pkill in their OWN invocation, by explicit pid captured in a
  prior command; verify kills in a separate follow-up with
  `ps -eo pid,cmd | grep "[p]attern"`.
- **NO deletions of any kind**: no `rm`, `rm -rf`, `git clean`, `git
  checkout -- <path>`, `git restore`, no file/dir deletion via any tool,
  no worktree removal. If a file must be replaced, overwrite via Write
  (full content) instead.
- No destructive git operations beyond `git add`/`git commit` on your own
  branch. No push — the parent pushes after review.

## 1. Problem (one paragraph, evidence traceable)

Terrarium converts `window.open`/`target=_blank` into in-session tabs by
denying the native window and hand-creating a tab
(`shell/src/tabs.cjs` `setWindowOpenHandler`). Chromium then gives the
OPENER page `null` from its synchronous `window.open()` call, so any
parent page that polls the popup handle (`w.closed`, same-origin
`w.location`) dies with a TypeError and hangs — the DBS renovation-loan
Authentication flow is the live case: its relay page
(`www.dbs.com.sg/iwov-resources/fb/v3/login-redirection.html`) stores the
auth code into `localStorage` on the shared origin and closes ITSELF (no
postMessage, no opener use), so the parent MUST poll the popup handle.

Live repro (2026-12-30, scratch session, fixture mimicking the DBS
pattern — fixtures at
`/home/kureshii/ngjunsiang/dbs-popup-diag-20261230/fixture/`):
- `window.open` → `RETURNED-NULL` (with and without user activation)
- parent poll → `ERR-POLL:TypeError: Cannot read properties of null (reading 'closed')`
- child tab born → stores `LAST_AUTH_CODE` → self-closes within ~800 ms
  (child-side facade works); the stored value IS visible from the parent
  document afterwards (`LAST-LOCAL:TEST-CODE-42`) — partition sharing
  works; ONLY the opener-side handle is severed.

## 2. Design — the opener-side twin (extends the existing #33 facade)

### 2.1 One preload, two halves

`shell/src/opener-facade.preload.cjs` becomes a two-sided facade and is
loaded on EVERY tab (not just opener-born):

- **Child half (argv-gated, semantics UNCHANGED)**: the existing
  `window.opener` facade + `window.close` relay. Gate exactly as today:
  `terrarium-opener-born=1` via `webPreferences.additionalArguments`.
  Its existing tests/smoke must keep passing untouched.
- **Opener half (always-on)**: shim `window.open` in the page's MAIN
  world. Idempotent (marker guard, e.g. `window.__terrariumOpenerOpenShim`).
  On `window.open(url, name, features)`:
  1. **Call the native window.open FIRST** (`const native = window.open
     .bind(window)` captured at install time) — the native call is what
     makes Chromium fire the window-open event that the main-process
     handler turns into a born tab. Do NOT skip or replace the native
     call. Discard its return value (null under deny).
  2. Build the facade object, register it in a main-world registry under
     a fresh random token (e.g. `window.__terrariumOpenerChildren =
     Map(token → facade)`), send the open envelope
     (`{__terrariumOpenerCall: 'open', token, url, name, features}` via
     window.postMessage → isolated world → `ipcRenderer.send('chrome:opener-open', env)`),
     and **return the facade synchronously**.
  3. Facade surface (main world, plain object — v1 fidelity limits
     documented in the code):
     - `closed` getter → latest pushed child liveness (false until a push
       says otherwise; if the token never matches a born tab, the main
       process sends a `closed:true` push after a short TTL so polls
       terminate — divergence from Chrome's null+throw, documented).
     - `location` — origin-aware against the last pushed child URL
       compared to `location.origin` AT ACCESS TIME:
       - same-origin: `href` getter returns the child's URL; `href`
         setter, `replace(u)`, `assign(u)` → relay (envelope → main
         navigates the CHILD tab); `reload()` → relay reload;
         `toString()` → child URL.
       - cross-origin: reads (href getter, toString, search/host/…)
         throw `SecurityError` (Chrome parity); the href SETTER,
         `replace()` stay allowed (Chrome allows cross-origin navigation
         of a script-opened window).
     - `postMessage(message, targetOrigin)` → validate like the existing
       child-side postMessage (SyntaxError on bad origin, DataCloneError
       on non-cloneable — mirror opener-facade.preload.cjs's existing
       validation), then envelope → main delivers into the CHILD's main
       world as a synthetic MessageEvent with `origin` = the OPENER's
       origin and `source: null` (v1 limit, matches the child-side
       relay's fidelity notes). Reuse the delivery-JS builder
       (`Tabs.buildOpenerDeliverJs`) in reverse.
     - `focus()` → envelope → main activates the child tab; respects the
       background never-map contract like the existing 'focus' relay
       does (mirror the existing focus branch in handleOpenerRelay).
     - `close()` → envelope → main closes the CHILD tab (script-opened
       parity: the opener may close a window it script-opened).
     - `name` → the string passed as the second window.open argument.
     - NOT supported (documented): `document` (no document.write-into-
       popup flows), `self/top/parent` identity, real WindowProxy identity
       (`w instanceof Window` false — v1 divergence).
  4. The shim must remain a plain `function` (not an arrow) — pages may
     invoke it via `window.open.call(...)` or read it as a value;
     preserve call-shape compatibility.
  5. Main→page child-state channel: the preload's isolated world listens
     on `ipcRenderer.on('chrome:opener-child-state', (ev, s) => …)` and
     applies `{token, closed, url}` into the main-world registry via the
     existing `runInMainWorld` injection (new applier function, e.g.
     `applyOpenerChildState(token, closed, url)` — must handle unknown
     tokens gracefully (no registry entry → ignore).

### 2.2 Main-process side (shell/src/tabs.cjs + main.cjs)

- `setWindowOpenHandler` keeps its current birth behavior EXACTLY (deny +
  create with openerId; disposition handling unchanged) and ADDITIONALLY
  records a per-tabs-instance FIFO of recent opens:
  `{senderWcId, url, disposition, bornTabId, ts, claimed: false}` — cap
  ~8 entries, TTL ~5s, only unclaimed entries matchable.
- New ipc `chrome:opener-open` (main.cjs wires it exactly like
  `chrome:opener-relay`, with `e.sender` identity):
  `Tabs.handleOpenerOpen(senderWc, env)`:
  - sender must be a live tab (idOfWc resolves); any tab qualifies (NOT
    opener-born-gated — any page may open popups).
  - match `env.token` to the oldest unclaimed record for this sender wc
    (URL equality when both env.url and record.url are non-blank;
    about:blank / empty-string urls match anything; claimed records are
    skipped). No match → mark the token dead: send the opener page
    `chrome:opener-child-state {token, closed: true}` so its facade
    terminates (documented divergence; prevents eternal polls).
  - On match: claim the record, register `token → {openerTabId,
    childTabId, lastUrl: childURL}` in a per-tabs-instance map, and
    immediately reconcile: if the child tab is ALREADY closed (the
    envelope can arrive after an 800ms-lived child died — this race is
    REAL, it happened in the repro), send `{token, closed: true}` right
    away. Otherwise push `{token, closed: false, url}`.
  - Result objects (facts, not exceptions) like handleOpenerRelay:
    `{ok, matched, closed?}`.
- Child-state pushes to opener facades:
  - On child MAIN-frame navigation (`onNav` of the child tab): for each
    token mapped to that childTabId → `chrome:opener-child-state
    {token, closed: false, url}`.
  - On child tab close (`Tabs.close`): for each token mapped to that
    childTabId → `{token, closed: true}`; purge those tokens.
  - On OPENER tab close: purge tokens registered against that opener
    (children keep their child-side facade; its `opener.closed` will
    already reflect via syncOpenerState).
  - Deliver via `t.view.webContents.send('chrome:opener-child-state', …)`
    to the OPENER tab's webContents. Best-effort, never throws.
  - Cheap gate: skip entirely when the token map is empty (push() fires
    on every state change — the empty-map fast path keeps it free).
- `syncOpenerState` (child side) stays as-is.

### 2.3 Loading the preload on every tab

`Tabs.create()` passes the facade preload path for ALL births (the
`opts.preload` spread in `shell/src/adapter/surface.cjs` already
plumbs it); keep `additionalArguments: ['terrarium-opener-born=1']` ONLY
for opener-born tabs (the child half's gate). `promoteOnscreen` already
re-creates via `create()` — no extra work. Panes/bubbles/status-bubble
don't go through `Tabs.create` — unaffected.

## 3. Tests

### 3.1 New smoke (the DBS regression case)

New fixtures under `shell/test/fixtures/opener-relay/` (adapt from
`/home/kureshii/ngjunsiang/dbs-popup-diag-20261230/fixture/` — copy the
MECHANICS, naming per repo convention, self-contained, no external
resources):
- `parent-closed-poll.html`: opens `child-close-store.html` via
  `window.open(childUrl, 'dbsdiag-child', 'width=480,height=640')` (the
  features argument matters — disposition 'new-popup'), polls `w.closed`
  at 250ms, on closed reads `localStorage.getItem('LAST_AUTH_CODE')`,
  renders `CODE:<value|MISSING>` into `#result`; ALSO renders the
  window.open return classification
  (`RETURNED-NULL|RETURNED-UNDEFINED|RETURNED-OBJECT`) into `#open-ret`
  after the open (assert-worthy: must be RETURNED-OBJECT).
  Auto-opens at 400ms (Electron has no popup blocker — the existing
  smoke's parent auto-open births children, proven 12-30 repro seq 4).
- `child-close-store.html`: stores `localStorage.setItem('LAST_AUTH_CODE',
  'TEST-CODE-42')` then `window.close()` after ~800ms; renders its state
  for debugging.
- New `shell/test/smoke.opener-side.e2e.mjs` (structure-copy
  `smoke.opener.e2e.mjs`): scratch --root mkdtemp, parent fixture URL,
  poll the parent's `#result` for `CODE:TEST-CODE-42` (the child's
  store→close→poll→read chain is the whole regression), assert `#open-ret`
  classification = RETURNED-OBJECT, and (mid-flight or by design) the
  child tab closed itself leaving the opener active — same closing
  assertions as the existing opener smoke. Add `smoke:opener-side` to
  package.json scripts. Scratch roots only; never operator sessions.

### 3.2 Unit tests (plain-node, follow opener-facade.test.mjs's eval precedent)

- Record matching: FIFO order, URL equality vs about:blank matching, TTL
  expiry, claim-on-match, cap behavior. Make the matcher a small static
  or pure helper (e.g. `Tabs.matchOpenerOpenRecord(records, {senderWcId,
  url})` or a free function in tabs.cjs) so plain-node tests can pin it
  without Electron.
- Facade applier: `applyOpenerChildState(token, closed, url)` updates the
  registry entry; unknown token ignored. Eval-shape test like the
  existing facade test does (serialize + eval in node with a stub
  window).
- Suite must stay green: `cd shell && npm test` (400 passing today; the
  new units add to it). `npm run smoke:opener` must stay green (child
  half untouched).

### 3.3 Live verification in a scratch session (parent will drive this too)

- `terrarium begin` in a scratch root, then boot the REPO shell against
  it (this is how the NEW code runs without packaging): from
  `<wt>/shell/`, `node_modules/.bin/electron . --mg-session <name>
  --mg-root <abs-scratch-root> --mg-url file://…/parent-closed-poll.html`
  (the installed `/usr/bin/terrarium` boots the OLD build — fine for
  creating the session dir, but the window must be the repo build;
  argv shape per `/home/kureshii/ngjunsiang/dbs-popup-diag-20261230/sessions-root/dbsdiag/shell-argv.log`).
  Drive verdicts via the bridge_direct.py driver; assert: open-ret =
  RETURNED-OBJECT, result = `CODE:TEST-CODE-42`,
  last-local parity, child self-close leaves 1 tab. Note results in this
  file's Landed section.

## 4. Conventions

- Comments: match the repo's documentation-dense comment style (the
  facade files are heavily commented — explain WHY, cite issues/dates).
- Commit message style: long descriptive body, ends with the lane tag
  `[opener-side-facade]`. Commit as you go (spec first, then code+tests
  in coherent chunks). NO push.
- Comment-referenced issues: #39 (this fix), #33/#34 (the original
  facade + disposition work).

## 5. Environment facts (pinned)

- Worktree: `/home/kureshii/.wt/sessions-opener-facade` (branch
  `feat/opener-side-facade`). Shell dir: `<wt>/shell/`.
- Node: `node` on PATH (v22+ needed by node:test smokes); npm available.
- Tests: `cd shell && npm test` (node --test); single file:
  `node --test --test-force-exit test/opener-facade.test.mjs`; smokes:
  `npm run smoke:opener` / new `npm run smoke:opener-side`. Smokes boot
  electron and MAP a window on this desktop (existing smokes do this —
  the operator may see scratch windows flash; that is normal).
- Python (only if a bridge drive is wanted): the daemon-side agent lives
  at `~/memogarden/memogarden-api/.venv/bin/python -m
  memogarden_sessions.bridge_agent` with
  `PYTHONPATH=~/memogarden/memogarden-sessions` (the PRIMARY checkout,
  not the worktree — daemon-side is unchanged by this slice). For
  driving a scratch session directly over shell.sock, a working driver
  exists at `/home/kureshii/ngjunsiang/dbs-popup-diag-20261230/bridge_direct.py`
  (monkeypatches `memogarden_sessions.bridge_daemon.ROOT` then
  `BridgeConnection.request`) — reuse it read-only; do not modify it.
- The repro fixtures live at
  `/home/kureshii/ngjunsiang/dbs-popup-diag-20261230/fixture/`.

## 6. Deliverables / non-goals

- Deliverables: implementation (preload two-halves + tabs.cjs records/
  matching/pushes + main.cjs ipc wiring), fixtures + smoke
  `smoke:opener-side`, unit tests, this notes file updated with a Landed
  section (test counts, deviations), coherent commits on
  `feat/opener-side-facade` (no push — parent pushes).
- Non-goals (do NOT do): build/install the package (parent does after
  review), touching the daemon (memogarden_sessions python), touching
  the child-side facade semantics, any live operator session, the
  primary checkout, or deleting anything.

## Landed — 2026-12-30

All deliverables are on `feat/opener-side-facade` (worktree
`/home/kureshii/.wt/sessions-opener-facade`), committed as coherent
chunks, **not pushed** (parent pushes after review).

### Per-file changes

- `shell/src/opener-facade.preload.cjs` — two-sided facade. CHILD half
  byte-identical (installOpenerFacade / applyOpenerState / argv gate /
  chrome:opener-relay envelopes). NEW always-on OPENER half:
  `installOpenerOpenShim` (marker-guarded, plain-function shim, native-call
  FIRST, synchronous facade `{closed, location, postMessage, focus, close,
  name}` under a fresh token in `window.__terrariumOpenerChildren`),
  `openerChildSameOrigin` (access-time origin check; about:blank/never-pushed
  inherits the opener origin), `applyOpenerChildState` (registry applier,
  unknown tokens ignored), `__terrariumOpenerCall` envelope listener
  (marker disjoint from the child half's `__terrariumOpener`) → ipc
  `chrome:opener-open`, and the `chrome:opener-child-state` push listener.
  Location: same-origin reads answer from the last pushed URL; cross-origin
  reads/assign/reload/sub-property-writes throw SecurityError (CrossOriginProperties
  parity), href-set + replace relay; sub-property writes throw in BOTH modes
  (v1 limit, documented).
- `shell/src/tabs.cjs` — `create()` loads the facade preload on EVERY birth
  (argv birth flag still opener-born-only); setWindowOpenHandler birth
  behavior unchanged + `recordOpenerOpen` (FIFO, cap 8 / TTL 5s, claimed +
  expired pruned at write time); pure static `Tabs.matchOpenerOpenRecord`;
  async `Tabs.handleOpenerOpen` (open/post/location/reload/focus/close;
  sender-identity, NOT opener-born-gated) + `matchOpenerToken`
  (claim-and-link, immediate already-closed reconcile, dead-token
  closed:true push on no match); `sendOpenerChildState` /
  `pushOpenerChildUrls` (child nav, behind the empty-map fast path);
  close() purges/pushes in either role. `syncOpenerState` untouched.
- `shell/src/main.cjs` — `chrome:opener-open` wired exactly like
  `chrome:opener-relay` (e.sender identity).
- `shell/test/fixtures/opener-relay/parent-closed-poll.html` +
  `child-close-store.html` — the DBS regression pattern (features-string
  open, 250ms closed-poll, head-inline localStorage store, ~800ms
  self-close, no opener use).
- `shell/test/smoke.opener-side.e2e.mjs` — structure-copy of
  smoke.opener.e2e.mjs; asserts RETURNED-OBJECT, CODE:TEST-CODE-42,
  mid-flight openerId wiring, child self-close leaves the opener active.
- `shell/package.json` — `smoke:opener-side` script.
- `shell/test/opener-side.test.mjs` — 24 plain-node tests: pure matcher
  pins, write-time cap/TTL pruning through a real Tabs instance,
  handleOpenerOpen routing (incl. the already-closed race and listener-
  capturing fakes driving did-navigate), and the shim/facade MAIN-WORLD
  surface eval-shape tests (functions lifted from the preload source onto a
  stub window).
- `shell/test/opener-facade.test.mjs` — ONE structural test updated (see
  deviations).

### Test counts

- `cd shell && npm test` → **424/424 pass** (400 baseline + 24 new; 0 fail).
- `npm run smoke:opener` → **PASS** (child half untouched).
- `npm run smoke:opener-side` → **PASS** (RETURNED-OBJECT + CODE:TEST-CODE-42
  + birth wiring + self-close, first run).

### Deviations from spec (with reasons)

1. `opener-facade.test.mjs`'s 'window.open-born tabs are marked
   opener-born' test asserted normal tabs load NO facade preload — that
   contradicts the #39 design (preload on EVERY tab). Updated to pin the new
   structure: preload everywhere, `additionalArguments` birth flag
   opener-born-only (the child-half gating invariant survives as the flag
   assertion). The spec's "existing tests must keep passing untouched"
   holds for the child-half BEHAVIOR tests (all 14 opener-facade tests
   still pass; one was structurally superseded).
2. `shell/test/fixtures/opener-relay/parent.html`'s message filter now
   ignores BOTH shell envelope markers — the shim's `__terrariumOpenerCall`
   envelopes are new noise on the old smoke's parent, which broke its poll
   on the first GOT (test plumbing only; child-half semantics untouched).
3. `node_modules` was missing in the worktree (two library-provenance tests
   ENOENT'd at baseline); `npm install` run — additive only.
4. Sub-property location WRITES throw in BOTH modes (impl aligned to its
   own documented v1 limit — an earlier draft silently no-op'd same-origin).
   The spec pins same-origin only for href/replace/assign/reload, so this
   is inside the documented-v1-limit latitude.
5. Open-record field name `senderWcId` stores the TAB id `idOfWc` resolves
   for the sender (the tabs-model identity; spec's field name kept, meaning
   documented in code).

### Live verification (§3.3, scratch session)

- Scratch root `/tmp/opener-side-live/root` (mkdtemp-style scratch — left in
  place; no deletions per §0), session `s-opener-live` created with the
  REPO CLI (`node bin/terrarium.js begin --no-open --root …`), window booted
  as the REPO build: from `<wt>/shell/`,
  `node_modules/.bin/electron . --mg-session s-opener-live --mg-root
  /tmp/opener-side-live/root --class=terrarium --mg-url
  file://…/shell/test/fixtures/opener-relay/parent-closed-poll.html`
  (argv shape per the 12-30 shell-argv.log). Verdicts driven via a
  `bridge_direct.py`-modeled driver over shell.sock (`bridge_live.py` in
  /tmp/opener-side-live/ — the original driver untouched), `query` verb on
  the parent tab + `tabs` verb:

  ```
  #open-ret   → RETURNED-OBJECT
  #result     → CODE:TEST-CODE-42
  #last-local → LAST-LOCAL:TEST-CODE-42   (partition-sharing parity)
  tabs        → 1 tab (the opener), id 1, active: true   (child self-closed)
  ```

  All four §3.3 assertions hold in the live repo build. Scratch electron
  killed by explicit pid (verify-by-separate-grep clean); session parked
  ("not open" on close — already down).

### Notes for review

- The `chrome:opener-open` post lane swaps checkTargetOrigin's parameter
  roles (calling script = OPENER, receiving = CHILD) — mirrored from the
  child→opener lane; '/' means caller-origin, unit-pinned.
- Dead-token behavior is the documented divergence: a token that matches no
  birth record gets ONE closed:true push so its facade's poll terminates
  (Chrome would have thrown at window.open; we return a facade that closes).
- `/tmp/opener-side-live/` (scratch root + driver + electron.log) is
  disposable; sweep at leisure.
