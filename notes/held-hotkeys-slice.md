# Held-tab hotkeys — slice note (design of record)

Branch `feat/agent-held-hotkeys`, worktree `~/.wt/sessions-hotkey-gate`.
Operator report 2026-12-28: Ctrl+T is dead while the active tab is
agent-held; hotkeys that do not affect the agent's tab state should work.
Three deliverables: (1) inventory + classification, (2) registry-driven
gate so future hotkeys need no gate wiring, (3) UI indication of blocked
hotkeys.

## Mechanism (verified against main @ 3995916)

- The fence = transparent shield WebContentsView + focus move:
  `syncShield` (shell/src/tabs.cjs:561-593) stacks the shield topmost over
  the page area, bounds it (`Tabs.pageBoundsFor`, strip + toolbar stay
  unfenced) and takes focus (`this.shield.webContents.focus()`, :586).
- The blanket consume: the shield's `before-input-event` calls
  `input.preventDefault()` on EVERY event (tabs.cjs:567-569). With the
  shield holding focus, every physical key dies at the shield's webContents
  layer — before Electron consults the hidden application-menu accelerator
  table. find.cjs:13-16 documents the consequence as intentional ("the
  fence is absolute for operator input"); docs/keymap.md:96-97 repeats it
  for `find`.
- Hotkeys ride the hidden menu built from the keymap registry:
  keymap.cjs (pure) → `buildMenuSpec` → main.cjs `rebuildCommandMenu()`
  (main.cjs:782-858) with per-item accelerators and a `RUNNERS` table
  (action → main-process handler). Menu accelerators fire from the
  renderer-UNHANDLED callback — they do NOT intercept before page input
  (corrected 2026-12-30, issue #38: the original premise in this bullet
  was false; a page-level keydown preventDefault guard — held.html's
  shield guard — eats them). There is NO renderer keydown
  shortcut path and NO other before-input-event on operator input paths.
- No registry-level gate exists anywhere: keymap.cjs and `RUNNERS` are
  control-blind; the only control-state gates in the shell police AGENT
  dispatch (bridge.cjs gate/gateClose, control.cjs canDispatch).
- Adjacent hole (in scope here, coherence): the omnibox Enter sends
  `invoke('navigate', {input})` (chrome/renderer.js:450-462) → main.cjs
  chrome:invoke fallthrough → `tabs.handle('navigate')` (tabs.cjs:497) →
  `tabs.navigate()` (tabs.cjs:478-485) — ungated by control state. The
  strip/toolbar is NOT fenced, so today the operator can click-focus the
  omnibox on an agent-held tab and navigate the agent's tab with the mouse
  path. Blocking Ctrl+L (below) while leaving this open would be
  incoherent; the gate lands here too, flagged for operator lookover.

## Deliverable 1 — classification (policy)

Rule (operator's): block iff the action mutates or interferes with the
agent-held ACTIVE tab; everything else passes. Enumerate exact action ids
from DEFAULT_KEYMAP at implementation time; inventory (keymap.cjs:13-45,
labels :110-120):

BLOCK (mutates/interferes with the held tab):
- back, forward — navigate the held tab
- reload, hard_reload — reload it
- close_tab — destroys the held tab (the agent's session on it)
- focus_omnibox — the omnibox targets the active tab; its submit navigates
  the held tab (paired with the omnibox gate below)
- zoom_in, zoom_out, zoom_reset — mutate the held tab's view state
  (persisted per-origin in the profile)
- devtools, devtools_console, inspect_element — debugger attach; agent CDP
  verbs (set_files, screenshot) fail honestly while DevTools holds the tab
  (documented shell-level limitation)

ALLOW (read-only for the held tab, or session/window-scoped):
- new_tab — creates a new OPERATOR tab; the held tab is untouched
- reopen_closed — session-level tab creation
- next_tab, prev_tab, tab_1..tab_8, last_tab — active-tab switching is
  view-only; the agent keeps working on its background held tab
- new_session, switch_session — process/window level
- fullscreen — window level
- save_page — read-only custody capture (webContents.savePage)
- find — find highlights are renderer-internal, invisible to agent
  automation (snapshot/query/content)
- print — native print dialog, read-only

Judgment calls, flagged for the operator (each is a one-line policy flip):
find/save_page/print/fullscreen ruled non-mutating; zoom ruled mutating.
Unknown/extension-command accelerators stay consumed silently (fail-safe,
noted limitation). Ctrl+wheel zoom is page input — already inert under the
shield; not a registry action.

## Deliverable 2 — registry-driven gate

1. **`HELD_TAB_POLICY` in keymap.cjs** — explicit map, EVERY action id →
   `'block' | 'allow'` (comments carry the table above). Fail-safe:
   `heldTabPolicyOf(action)` returns 'block' for anything missing. Purity
   doctrine holds: no electron import.
2. **`resolveKeymapInput(effectiveMap, input)` in keymap.cjs** — pure
   resolver: a `before-input-event`-shaped input `{type, key, ctrl, alt,
   meta, shift, isAutoRepeat}` → the action id whose binding matches, or
   null. Must normalize DOM key names to the registry's accelerator
   grammar (ArrowLeft→Left, PageDown→PgDn, letter case under Shift,
   digits, F-keys, the exact strings DEFAULT_KEYMAP uses for zoom — read
   them from source). Matches ANY binding of an action (buildMenuSpec
   makes every binding a live accelerator — verify the spec shape).
   User rebinding via keymap.json must be honored (the effective map is
   what resolves); unbound actions have no accelerator → their keys are
   raw input → consumed.
3. **`shieldKeyDecision(input, action)` in keymap.cjs** — pure decision
   for the shield handler: keyUp → consume; keyDown + null action →
   consume; keyDown + action + allow → pass; keyDown + action + block →
   consume (+ indicate unless isAutoRepeat). Truth-table unit-tested.
   (ALLOW → pass was SUPERSEDED 2026-12-30 by the #38 fix below: allow →
   'dispatch' — preventDefault + invoke the runner.)
4. **Shield handler becomes thin glue (tabs.cjs)** — resolve → decide →
   pass = do NOT preventDefault (the accelerator fires — menu intercepts
   before page input, held.html's DOM guard stays as belt) | consume |
   consume + push `chrome:hotkey-blocked {action, label, binding}` to the
   chrome webContents via the established push lane (label from keymap
   LABELS, binding = the matched accelerator string). The effective
   keymap map reaches Tabs from main.cjs (which already loads it at :786
   for the menu — single load, pass it through the Tabs construction
   seam; NO second loadKeymap call). (The allow leg was SUPERSEDED
   2026-12-30 by the #38 fix below: the glue consumes allow keys and
   dispatches via the `shieldDispatch` seam — the accelerator path is
   unreachable behind held.html's DOM guard.)
5. **Toolbar chip (chrome UI)** — preload channel whitelist
   (chrome-preload.cjs) + a small pill element in index.html (absolute,
   pointer-events:none, never steals focus, aria-live polite) + renderer
   subscription: text `{binding} — {label} is blocked while the agent
   holds this tab` (shape pinned; exact copy is a lookover item), visible
   ~2.6 s with the timer restarted on re-trigger (the #downloads
   has-captured flash pattern, renderer.js:428-448). Hide must not touch
   the grab/release/close visibility rules (tabstrip.test.mjs scanner).
6. **Omnibox gate (coherence, flagged)** — in main.cjs chrome:invoke,
   intercept action `'navigate'` BEFORE the tabs.handle fallthrough: if
   the active tab's control is 'agent', refuse with
   `{ok: false, blocked: 'agent-held'}` and push the same chip
   (navigation-shaped text). Actor-aware placement: the AGENT's own
   bridge navigate path (bridge.cjs, its own gate) is untouched — the
   agent may navigate its own held tab. Gate lives at the
   operator-initiated seam (chrome:invoke), not inside tabs.navigate.
7. **Future hotkeys work automatically**: the menu already builds from the
   registry, so a new action + runner + one HELD_TAB_POLICY entry gives
   correct gate behavior on held tabs with zero gate wiring. Runtime
   fail-safe ('block' when unclassified) + a coverage pin (below) make
   forgetting the classification loud in tests and safe at runtime.

## Scope fences

Pointer fencing unchanged; held.html untouched; agent-side gates
(bridge.gate, canDispatch) untouched; keymap.cjs stays pure/no-electron;
no new dependencies; no renderer keydown shortcut path (accelerator path
stays); ELECTRON_RUN_AS_NODE hygiene untouched; no `&` in native menu
labels; do not change RUNNERS semantics or existing bindings.

## Tests

- keymap.test.mjs: (a) coverage pin — DEFAULT_KEYMAP keys ===
  HELD_TAB_POLICY keys exactly, values ∈ {block, allow}; (b) registry
  self-consistency — generated from the registry itself: for EVERY action
  × EVERY binding, the synthetic input event matching that binding
  resolves to that action, and perturbations (drop a modifier, add Shift
  where the binding has none, swap digit) resolve to null or a different
  action; (c) explicit tricky pairs: Ctrl+R vs Ctrl+Shift+R vs Ctrl+F5,
  Ctrl+T vs Ctrl+Shift+T, Alt+Left from ArrowLeft, PgDn, F5, digits,
  zoom's exact key strings; (d) user-rebound map honored (replace +
  unbind shapes).
- shieldKeyDecision truth table (keymap.test.mjs or a new
  held-hotkeys.test.mjs).
- held-hotkeys.test.mjs source-scan pins (tabstrip.test.mjs discipline):
  the shield's before-input-event handler resolves BEFORE consuming (no
  unconditional first-line preventDefault), keyUp consumed, autoRepeat
  suppresses the indication push; preload whitelist has the new channel;
  chip element + timer + no-focus-steal in renderer.js; main.cjs navigate
  intercept present.
- New `npm run smoke:held-hotkeys` (boot pattern mirrors smoke:fence:
  spawnSync CLI begin --no-open, playwright _electron.launch with
  --mg-session/--mg-root, setControl agent via app.evaluate). Assert: menu
  artifact carries the accelerators while held; the chip shows with
  binding+label on the blocked path and auto-hides; a runner-level allowed
  action (tabs.create via __terrariumTabs) works while held. Probe
  whether synthetic `win.keyboard` input reaches the shield's
  before-input-event — if yes, drive the full path through it; if no
  (smoke.find header precedent: synthetic input cannot fire menu
  accelerators), pin the artifact + decision levels and note that the
  physical-key path rides the operator lookover. State honestly in the
  smoke header what each assertion proves.
- Update whatever pins the old absolute-fence behavior: smoke:fence /
  smoke:find, find.cjs:13-16 comment (find now opens on a fenced tab),
  docs/keymap.md:96-97.

## Docs

- shell/docs/keymap.md: new section "On agent-held tabs" (block list with
  reasons, allow list, unknown/extension keys stay fenced, omnibox note);
  update the find row; fix the 28-vs-29 actions drift with README.md if
  trivial.
- shell/README.md keymap section: a line pointing at the new behavior.
- shell/src/find.cjs:13-16 comment rewritten (no longer absolute).
- SKILL.md untouched (agent-facing fence text stays true).

## Verification gates

Full `npm test` from the worktree (suite was 319 pre-slice) + smokes:
fence, find, held-hotkeys, save-page, tabstrip. Scratch-session boot
sanity from the worktree build. Physical-key confirmation (real Ctrl+T on
a held tab) + chip copy lookover ride the operator's lookover — agents
cannot inject physical keys on Wayland; say so plainly in the handoff.

## #38 FIX — the shield glue is the dispatcher (Option A, 2026-12-30)

The 12-29 physical-key lookover found the allow class silently dead on
fenced tabs (issue #38): only the block class worked. Research
(~/ngjunsiang/terrarium-issue38-probe-20261229/, REPORT.md + REPORT-2.md,
all claims recounted from raw JSONL; ruling recorded on the issue,
comment 8192940800) MEASURED the root cause: **Linux menu accelerators
fire from the renderer-UNHANDLED callback**, and `held.html:36`
blanket-`preventDefault`s every keyDown at DOM level — so this file's
original allow design ("pass = the accelerator takes it; accelerators
intercept before page input") could never execute. The gate LOOKED
half-alive because the block leg's main-side preventDefault works (it
suppresses accelerators AND page delivery for every shape).

Operator-ruled fix (Option A, via AUQ): **the shield's
before-input-event glue becomes the dispatcher for allow-class keys** —

- `shieldKeyDecision` allow verdict `'pass'` → `'dispatch'` (keymap.cjs);
- the glue (tabs.cjs) consumes the key synchronously FIRST (the
  before-input-event contract), then invokes the action's own runner via
  `tabs.shieldDispatch` — a seam built in main.cjs right after the
  `RUNNERS` table (`tabs.shieldDispatch = (action) => { const run =
  RUNNERS[action]; if (run) run(); }`, defensive lookup: a runner-less
  action stays a dead key);
- **held.html's DOM guard STAYS as the belt** — fail-safe direction: if
  the glue ever faults before consuming, the guard still eats the key (a
  dead key, never a stray keystroke into the held page);
- **the R4 mount race is closed by construction**: dispatch works from
  shield-mount time, before held.html loads (the race was the measured
  explanation for the issue's one-off Ctrl+Alt+N survivor — allow keys
  fired in the shield-mount → held.html-load window because the DOM guard
  wasn't loaded yet).

Why A over B (option B = delete the held.html guard, also validated in
R3): A keeps the fence's fail-safe belt, keeps extension-command
accelerators consumed on fenced tabs (B would have let them fire), and
does not depend on renderer load state.

Bug-pinning assertions flipped into effect-asserting tests:
- `test/held-hotkeys.test.mjs` truth table: allow rows now assert
  `{verdict: 'dispatch'}`; the source-scan pins now require the dispatch
  branch (consume BEFORE runner invocation, seam-guarded call) and a new
  pin requires the main.cjs seam to close over RUNNERS;
- `test/smoke.held-hotkeys.e2e.mjs`: the synthetic Ctrl+T on the shield
  MUST create a tab (pre-fix smoke enshrined the bug: asserted no tab);
  the allow leg also proves the fence-lift-on-switch and restores the
  one-tab held state for the later legs.

False premise corrected everywhere it lived: tabs.cjs glue comment,
main.cjs (×2), find.cjs, smoke.find header (the "synthetic input cannot
fire menu accelerators AT ALL" doctrine — measured false: sendInputEvent
fires accelerators fine on a non-consuming page), docs/keymap.md §4,
this file. Verification gates for the fix: unit suite + smokes
held-hotkeys / fence / find from the worktree; **physical-key operator
lookover remains the final gate** (same checklist as the 12-29 pass:
blocked class chips, allow class acts).
