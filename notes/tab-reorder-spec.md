# Tab reorder spec — strip drag + move-tab hotkeys (v1)

Date: 2026-12-28 · Branch `feat/tab-reorder` · Worktree `/home/kureshii/.wt/sessions-tab-reorder`
(off `main` `8be406b`). Operator request: enable tab reordering with click-and-drag,
plus Ctrl+Shift+PgUp/PgDn hotkeys to move the tab left/right (Chrome's own Linux
binding — operator named it).

Features:
1. **Click-and-drag reorder** of tabs in the chrome tab strip (Chrome parity: the
   dragged tab follows the pointer and siblings shift live).
2. **move_tab_left / move_tab_right accelerators**, default
   `Ctrl+Shift+PageUp` / `Ctrl+Shift+PageDown`, riding the existing keymap registry
   so user rebinds via `~/.config/terrarium/keymap.json` work with zero extra code.

## Environment facts (pinned)

- Worktree `/home/kureshii/.wt/sessions-tab-reorder`, branch `feat/tab-reorder`.
  `shell/node_modules` is ALREADY symlinked to the primary checkout's
  (the standard JS-worktree recipe — do not `npm ci`).
- Raw JS (CommonJS `.cjs`), node:test unit runner (`npm test` from `shell/`),
  e2e smokes spawn real Electron via Playwright `_electron` from `shell/`.
- Repo conventions live in `HANDOVER.md` (read it first) and the sibling smokes.
- Commands from the worktree's `shell/`: `npm test` (full unit suite);
  `npm run smoke:tab-reorder` (NEW, you create it); regression set you must keep
  green: `npm run smoke:tabstrip`, `npm run smoke:held-hotkeys`, `npm run smoke:fence`,
  `npm run smoke:background-open`.
- Real-keymap gotcha: smokes read the operator's REAL
  `~/.config/terrarium/keymap.json` unless `TERRARIUM_KEYMAP` is pinned
  (`main.cjs:240` loads it from that env first). Check what `smoke:tabstrip` and
  `smoke:held-hotkeys` do about keymap isolation and follow their lead.
- Load constraint: e2e smokes starve under load ≳30 (documented); the 5-attempt
  spawn-retry pattern exists in the smoke corpus for spawn wedges — reuse it if
  you hit one.
- **Bash discipline (subagents have NO hooks — embed):** kills run in their OWN
  invocation with nothing after them; verify in a SEPARATE follow-up via
  `ps -eo pid,cmd | grep "[p]attern"`; never pkill by module/binary name; absolute
  literal paths for any recursive operation. **DELETIONS BANNED outright** — no
  `rm -rf` of anything (including `.playwright-mcp`; live incident 12-24). Do not
  touch `~/.wt/sessions-hotkey-gate` (another agent's registered worktree). Do not
  restart the bridge daemon or any live session. **No git commit/push — the parent
  reviews and commits.**

## Rulings (operator-requested + parent judgment — do not relitigate)

- Binding strings use the Electron accelerator grammar exactly like
  `next_tab`/`prev_tab` already do: `move_tab_left: ['Ctrl+Shift+PageUp']`,
  `move_tab_right: ['Ctrl+Shift+PageDown']`. The registry's canonicalization
  (`ACCEL_KEY_ALIASES`/`DOM_KEY_ALIASES`, keymap.cjs ~215) already maps
  PageUp/PageDown ⇄ PgUp/PgDn, so the shield gate matches physical PgUp/PgDn
  with no new alias work.
- `MENU_SECTIONS`: extend the `['next_tab', 'prev_tab']` section with the two new
  actions (Chrome groups move-commands with switch-commands).
- `LABELS`: `move_tab_left: 'Move tab left'`, `move_tab_right: 'Move tab right'`.
- `HELD_TAB_POLICY`: **both new actions = 'allow'** — parent ruling: moving a tab
  is strip management, view-level, and does not mutate or interfere with a held
  tab's content or lifecycle (consistent with `next_tab`/`prev_tab`/`tab_N` being
  allow). The coverage pin in `test/keymap.test.mjs` keeps the table in lockstep
  with `DEFAULT_KEYMAP` — adding the actions without classifying them will fail
  tests, by design.
- `RUNNERS` (main.cjs ~818): `move_tab_left: () => tabs.moveActive(-1)`,
  `move_tab_right: () => tabs.moveActive(+1)`.
- `tabs.cjs` model method (name it `moveTab(id, delta)` with a `moveActive(delta)`
  convenience, or equivalent): reorder ONLY the `views` Map insertion order —
  never recreate or destroy views/webContents; never touch per-tab objects
  (control state is keyed by id and survives), never change the active id; delta
  clamped at both ends; no-op when a single tab; `push()` afterwards.
- **Persistence is free via Map order**: `serialize()` (tabs.cjs:1658) iterates
  `this.views.values()` and the boot restore loop (main.cjs:547,
  `for (const t of m.tabs) tabs.create(null, t)`) rebuilds in stored order — so
  Map insertion order IS the persisted order. Do not add a separate order array
  or manifest field. Verify with a test.
- No custody/trajectory event for reorder (consistent with tab open/close emitting
  no dedicated events; reorder is chrome state). No agent/bridge verb — reorder is
  operator chrome. Out of scope: edge auto-scroll during drag, Esc-to-cancel drag,
  multi-tab (range) drag, pinned-zone concepts — v1 ships without them.

## Renderer drag design (invariants pinned; mechanics are yours)

Pointer-event drag on `.tab` elements in the strip (`renderer.js` `render()` ~57,
elements carry the tab id). NOT on the per-tab control buttons (×, ⬅ grab, ⮕
release, use-ask) — their handlers win. No HTML5 drag-and-drop APIs.

- Engage only past a small threshold (~5px) so plain clicks still activate
  (`el.onclick = invoke('activate')` stays the click path); suppress the
  trailing click-activation after a real drag without breaking plain clicks.
- Live reorder while dragging (Chrome parity). Use the existing state-push
  pipeline for truth: a new invoke channel (`reorder_tab` with `{id, index}` —
  main-side clamps and applies to the Map, then `push()` re-renders the strip).
- **Drag must survive concurrent state pushes** — pushes fire on every loading
  flip/title change, so a push landing mid-drag must not drop the drag, teleport
  the dragged tab, or resurrect the pre-drag order. `render()` rebuilding nodes
  mid-drag is the known hazard: design for it (e.g. the dragged element re-keyed
  by tab id across re-renders, local transform following the pointer between
  swaps, final order always taken from the last main-side push).
- Post-drag: no leftover transform/classes; subsequent clicks behave normally.
- The strip is operator chrome and NEVER fenced — drag works while any tab is
  held (moving a held tab in the strip is the operator's sovereignty; content
  input stays fenced independently).

## File-by-file (expected touch set)

- `shell/src/keymap.cjs` — DEFAULT_KEYMAP, MENU_SECTIONS, LABELS, HELD_TAB_POLICY.
- `shell/src/main.cjs` — RUNNERS entries.
- `shell/src/tabs.cjs` — moveTab/moveActive + any push() integration.
- `shell/src/chrome/renderer.js` + `shell/src/chrome/index.html` — drag + strip CSS.
- NEW `shell/test/tab-reorder.test.mjs` — unit pins (see Acceptance).
- NEW `shell/test/smoke.tab-reorder.e2e.mjs` + `package.json` scripts entry
  (`smoke:tab-reorder`).
- `docs/keymap.md` — the two actions + held-policy classification.
- `HANDOVER.md` — slice entry.

## Acceptance

- Full unit suite green (`npm test`) including new `test/tab-reorder.test.mjs`:
  - keymap pins: the two bindings parse/canonicalize on BOTH sides (accelerator
    string ⇄ DOM `PageUp`/`PageDown`), labels correct, `HELD_TAB_POLICY`
    classification present; the coverage pin still passes.
  - reorder-model pins (source-scan and/or behavior pins like
    `background-open.test.mjs`'s create()-seam precedent): moveTab clamps,
    no-ops on single tab, never changes active id, only reorders the Map
    (no view destruction), serialize order follows Map order.
- `npm run smoke:tab-reorder` green: REAL pointer drag (Playwright mouse
  down/move/up with steps) swaps two tabs; a mid-drag forced state push does not
  drop the drag; post-drag plain click still activates; both menu items exist in
  `Menu.getApplicationMenu()` with the right accelerators (synthetic input cannot
  fire menu accelerators — pinned E45 limitation; physical-key check is the
  operator lookover item, same gate held-hotkeys passed).
- Regression smokes green: `smoke:tabstrip`, `smoke:held-hotkeys`, `smoke:fence`,
  `smoke:background-open`.
- Report back: files touched, test/smoke results verbatim (counts), any deviation
  from this spec (deviations need parent ratification — scope drift beyond the
  spec gets ratify-by-diff, never silent).
