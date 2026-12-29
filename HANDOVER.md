# HANDOVER — browser session host (rolling; last updated: hotkey shield-dispatch fix, 2026-12-30)

## Issue #38 fix — the shield glue dispatches allow-class hotkeys (2026-12-30, feat/hotkey-shield-dispatch)

The 12-29 physical-key lookover found the hotkey gate's ALLOW class
silently dead on agent-held tabs (issue #38; only the block class
worked — every permitted key was a dead key, every blocked key a loud
chip). Root cause MEASURED (research record
~/ngjunsiang/terrarium-issue38-probe-20261229/, REPORT.md + REPORT-2.md;
ruling comment 8192940800 on the issue): Linux menu accelerators fire
from the renderer-UNHANDLED callback, and held.html's blanket DOM keydown
guard eats exactly those — so the gate's "allow → pass to the
accelerator path" design could never execute, and the suite enshrined
the bug (the held-hotkeys smoke asserted synthetic Ctrl+T creates NO
tab; the truth table pinned allow → pass).

Fix (operator-ruled Option A, 2026-12-30): the shield's
before-input-event glue is now the dispatcher — allow-class keyDowns are
preventDefault'd FIRST, then invoked through a new main.cjs seam
(`tabs.shieldDispatch` → the same RUNNERS handlers the menu clicks run;
defensive lookup, a runner-less action stays a dead key);
`shieldKeyDecision`'s allow verdict renamed 'pass' → 'dispatch';
held.html's DOM guard STAYS as the fail-safe belt; the shield-mount race
is closed by construction (dispatch works from shield-mount time, before
held.html loads). The false "accelerators intercept before page input"
premise is corrected everywhere it lived (tabs.cjs glue, main.cjs ×2,
find.cjs, smoke.find header, docs/keymap.md §4,
notes/held-hotkeys-slice.md).

Verification: unit suite 400/400 (includes the flipped truth table +
source-scan pins); smokes held-hotkeys / fence / find PASS — the flipped
smoke assertion proves the allow path END TO END with synthetic input
(Ctrl+T on the shield creates a tab, fence lifts on the switch, held
state restored for the later legs). Pending gates: **physical-key
operator lookover (final gate — same checklist as 12-29: blocked class
chips, allow class acts)**, then merge + pkgrel build + install. Record
of record: notes/held-hotkeys-slice.md §"#38 FIX".

## Agent-surface lane #2 (2026-12-29)

Executed the 2026-12-28 surface-analysis handoff
(~/ngjunsiang/terrarium-surface-analysis-20261228/handoff.md — FG-1..FG-14
footgun catalog + improvement list; per-slice specs spec-slice{1..7}-*.md
live beside it) plus the operator's horizontal-drag addendum. Seven slices,
ALL MERGED to main (da08032):

1. 14ed418 — horizontal-only tab drag (operator addendum; followDrag Y term 0).
2. e51885e + 3b8f724 — docs-day SKILL.md contract + daemon log hygiene
   (e51885e missed the docs half; 3b8f724 is the repaired merge — incident
   recorded in notes/agent-surface-2-slice.md).
3. 63a2a50 — sessions verb ROOT-scan union (FG-14 listing half) + save_page
   result enrichment: size/total_size/duration_ms/path (FG-7).
4. 6c342a8 — drain_status verb + structured trigger_drain return (FG-4+FG-5;
   staged files = the fact-minted confirmation channel).
5. da08032 — batch-aware download annotations: per-tab FIFO queue, cap 16,
   arm-order attribution (FG-2); pattern-matching arm PARKED.
6. e5ab687 (ROOT repo) — importer auto File→PageVisit originated_from at
   import (FG-8; resources get the edge too).
7. f6a5ec1 (api) + 5f43d22 (system) + c10bd8c (client) — /mg query read
   plane (FG-1): limit/offset aliases canonical-wins, cap 100→500,
   uuid-DESC tiebreak (entity + fact + delta paths).

Verification: the parent re-ran each slice's gates (py/js suites, smokes)
before every merge. Go-live: slices 6+7 wait for the api restart; shell JS +
SKILL arrive at the next natural dehydrate/rehydrate or the -40 install.
Record of record: notes/agent-surface-2-slice.md (recon re-scopes, ratified
deviations, missed-commit incident; parked: #9 fetch binary mode, #10 L
minting surface, #11 lazy-load helpers, trigger-key read-grant widening,
composite (type,created_at,uuid) index, annotation pattern-matching arm).

## Constant tab width + post-resize interaction guard (2026-12-28, feat/constant-tab-width — shell/src/chrome/{index.html,renderer.js} + shell/test/{tabstrip.test.mjs,smoke.tabstrip.e2e.mjs}; spec of record: notes/constant-tab-width-spec.md (committed 51ed4af — rulings pinned there); MERGED as 17357dd (2026-12-29, agent-surface lane #2 — supersedes this section's original "NO git commit — the parent reviews + commits; operator lookover (strip look at boot/after resize + guard feel) + pkgrel bump → build → byte-verify → install + merge are the pending gates" status; merge done, shell JS install rides the next pkgrel bump)

Operator report: tab sizes are unstable — they resize as tab status changes
(title arrival, custody flips, hover), shifting × close buttons under a
stationary cursor. The old CSS sized tabs by TITLE CONTENT (`flex: 0 1
auto; max-width: 220px; min-width: 64px` + a 96px min-width rule for
`.active/.agent-held/.op-held/.queued-ask` + a hover-grow rule) — six
instability sources catalogued in the spec. Replaced by ONE uniform width.

- **Model (renderer.js):** every tab shares `W = clamp(96, 220,
  floor((tabsEl.clientWidth − (n−1)·2 − 1) / n))` — TAB_W_MIN=96,
  TAB_W_MAX=220, TAB_GAP=2; a pure function of (tab count, strip width)
  and NOTHING else. Applied via a `--tab-w` custom property on #tabs; CSS
  `.tab { width: var(--tab-w, 96px); flex: 0 0 var(--tab-w, 96px); }` (the
  96px fallback covers first paint). Recompute triggers — the COMPLETE
  list: render()'s top-of-function `applyTabWidth()` (memo key
  `'n|clientWidth'` makes state pushes W-neutral: title/custody/loading
  recompute at the same key and no-op) + a 150ms-debounced window resize
  listener (applyTabWidth + updateFades — replaces the bare
  `addEventListener('resize', updateFades)` wiring). Same-W recomputes do
  nothing. No animation (pinned): width snaps. Past the 96 floor the
  scroll strip (wheel conversion + edge fades, 0.1.0-30) takes over;
  reveal-on-switch and the drag code are untouched.
- **Guard (operator addendum):** any ACTUAL W change engages a 500ms
  (RESIZE_GUARD_MS) pointer-interaction guard — `#tabs.resize-guard .tab {
  pointer-events: none; }` kills activation click, ×, ⬅ grab, ⮕ release,
  📌 (reveal + click) and drag engagement (the drag pointerdown resolves
  `closest('.tab')`, null under pointer-events:none). Rationale: a click
  in flight or aimed from muscle memory must not land on a close button
  that just moved — 500ms ≈ visual-reaction latency (~200-250ms) +
  in-flight click (~150-250ms). Restart-safe timer (continuous resizes
  keep the guard fresh until the LAST move). Keyboard accelerators are
  main-process and NOT affected; the `+` newtab button is deliberately not
  guarded (creating a tab is recoverable, × is destructive).
- **SPEC BUG FOUND LIVE — #tabwrap flex-grow 1 is load-bearing:** the spec
  assumed `tabsEl.clientWidth` is content-independent ("the #tabs
  viewport"), but `#tabwrap { flex: 0 1 auto }` HUGS CONTENT whenever tabs
  fit — probe showed clientWidth tracking content exactly (16 tabs at the
  floor → clientWidth 1566 = 16·96+15·2), so W could NEVER leave the 96px
  floor, the guard was dead code, and the measure→relayout loop the slice
  kills came back. Fix: `#tabwrap { flex: 1 1 auto }` (overflow still
  shrinks it; `min-width: 0` stays) — the viewport is now the AVAILABLE
  strip width (Chrome's own model: tabs fill the strip, capped at max).
  Flagged for the parent: the spec's implementation plan does not list
  this one-word CSS change, but its formula + smoke §6 are unachievable
  without it.
- **SECOND LIVE FIND — first application never guards:** the first
  `applyTabWidth()` at boot is NOT a "move" (no settled layout to aim at
  yet) and must not freeze the strip — with the naive init the boot
  application engaged the guard and smoke:tab-reorder's fast post-launch
  drag was eaten (0 dragging). `tabW` starts null; the first application
  sets the var without the guard; every LATER actual change guards.
- **Verification:** units 385→387 (tabstrip.test.mjs: the two obsolete
  pins rewritten — 'hover grows…' → no-hover-growth + guard-rule present;
  'state-scoped min-widths…' → `width/flex: var(--tab-w, 96px)` present +
  `min-width: 64px` and the 4-state rule ABSENT; new renderer pins:
  constants incl. RESIZE_GUARD_MS=500, pure computeTabWidth, memo key,
  same-W no-op, first-application exemption, debounced resize wiring,
  render() top call; the fades pin's resize regex updated to the debounced
  wiring — the spec's "keep the fades test untouched" cannot coexist with
  its own "replace the bare resize wiring", intent kept). smoke:tabstrip
  rewritten: §4 at-rest width == 96 ±0.5 + hover reveals the pin with NO
  geometry change; §5 custody flip width-identical before/during/after
  (the old instability trigger) + release never hides; NEW §6: 16th tab at
  the floor → no guard; widen to 1800 (W>96 with 16 tabs needs clientWidth
  ≥ 1567 — 1700 left the strip ONE px short, found by probe) → guard live,
  REAL click on a non-active tab dead (event targets verified #tabs), same
  click after expiry activates; all-tab width equality ±0.5 throughout.
  Full smoke corpus green (held-hotkeys / tab-reorder / status-bubble
  re-verified after the boot-guard fix; the rest ran pre-fix — the fix
  only REMOVES a boot-time blocking window, so those passes hold).
- **Operator lookover asks:** tabs now stretch toward 220px on wide
  windows / few tabs (Chrome-style fill) instead of hugging content —
  confirm the look; width snaps (no animation, pinned) — confirm it reads
  as instant rather than jumpy; 500ms click-dead strip after a resize —
  confirm it reads as protection, not lag.

## Status bubble: Chrome-style link-target preview at the bottom-left of the page area (2026-12-28, feat/tab-reorder SAME branch — bundles with the tab-reorder slice for one pkgrel bump + install — shell/src/statusbubble.cjs + shell/src/chrome/{bubble.html,bubble-preload.cjs} + shell/src/adapter/surface.cjs (createBubble factory) + shell/src/{tabs,main}.cjs wiring + shell/test/{status-bubble.test.mjs,smoke.status-bubble.e2e.mjs} + shell/test/fixtures/status-bubble/{fixture,target}.html + shell/package.json (smoke:status-bubble script) + the save-page-menu.test.mjs onLayout pin extended; spec of record: notes/status-bubble-spec.md; MERGED as 8563e5d (2026-12-28, the tab-reorder bundle — supersedes this section's original "NO git commit — the parent reviews + commits; operator lookover (the bubble look) + merge are the pending gates" status)

Operator request (with a Chrome screenshot): hovering a link shows its
resolved absolute target URL in a small dark translucent rounded box at the
BOTTOM-LEFT of the page area. Overlay family (pane/certgate recipe): an
in-window WebContentsView via the new `surface.view.createBubble` factory
(sandboxed, isolated `status-bubble` partition, transparent), bounds =
bottom-left of `Tabs.pageBoundsFor(...)`, riding tabs.onLayout. Never
focusable, never a detached window (Wayland ban), width fitted to the text
(renderer measures, main clamps to [40, min(480, page width)]), ellipsized
when long.

- **Mechanism was PROBED, not assumed (probe pack: /tmp scratch, live
  E45.5.0, evidence in this section):** (1) the MAIN-PROCESS
  `'update-target-url'` event FIRES on E45 page webContents with the
  resolved absolute URL and with `''` on pointer-leave → chosen (spec
  option 1, zero page-surface cost — NO preload on page tabs, the
  opener-facade preload slot #29/#33 untouched, smoke:opener green);
  (2) `webContents.setIgnoreMouseEvents` does NOT exist at runtime in E45
  (typings carry it only on BaseWindow — window-wide, unusable — and the
  deprecated BrowserView) and `before-input-event` is key-only → the
  spec's "setIgnoreMouseEvents or equivalent" is, of record, the
  RELAY+MIRROR: bubble-preload.cjs (on the BUBBLE's own view only — no
  page preloading) reports window-routed mousemove/mousedown/mouseup/wheel
  to main (`status-bubble:input`, view-local coords) and statusbubble.cjs
  mirrors them onto the owning tab's webContents via `sendInputEvent`
  (the SEND_STEPS pipeline), coords mapped view-local → page-local.
  Probe-found mirror fidelity rule: a press only activates when a
  mouseMove at the position precedes it (a real pointer always streams
  moves) — the mirror inserts that move, stationary presses don't
  duplicate it (unit-pinned). Probe environment notes (honest): mouse
  PRESSES deliver only to focused windows on this stack (hover delivers
  unfocused; a bare-probe window could not take KWin focus on the live
  desktop, so click legs were proven inside the smoke's boot-focused
  window — the same condition every other smoke's click leg relies on);
  playwright injects input per-target, so the pass-through proof hands
  the click to the BUBBLE's webContents — exactly what the window
  hit-test hands it while topmost — and asserts it lands on the page as
  a real navigation (held-hotkeys' boundary standard).
- **Hide contract (Chrome parity, v1):** pointer-left (the `''` event),
  main-frame navigation on a tab (NEW tabs hook `onNavStart`, wired from
  `did-start-navigation`), tab switch (main's onTabActivated chain),
  window blur (win.on('blur')), and agent-held flips (NEW tabs hook
  `onHeldChanged` fired from syncShield — the shield owns that surface;
  show is also refused while held or while a family overlay is open,
  `shouldShowFor` truth-table pinned). Focus is deliberately NOT a show
  gate — hover drives the bubble, not focus (Chrome parity; probed that
  hover delivers to unfocused windows) — focus LOSS is a hide signal.
  The show source rides NEW tabs hook `onTargetUrl` (per-wc
  update-target-url emission), gated main-side on the ACTIVE tab.
- **Load-race + measurement gotchas (both found in the smoke, both
  family-shaped):** the first URL push can land before bubble.html
  commits → init-resend on did-finish-load (certgate._initPayload
  pattern); measuring the text in flow is CIRCULAR (the view viewport
  clamps the flex item, so a 40px view measures ~20px and the bubble
  can never grow) → the preload measures off-flow (absolute+hidden,
  unclamped) then restores.
- **OOPIF limitation (v1, documented per spec):** cross-origin
  out-of-process subframe link targets don't light the bubble —
  Chromium emits update-target-url per RenderWidgetHost, so an OOPIF's
  hover fires on its own webContents, which this slice doesn't observe.
  Mouse-down preview states, RTL positioning, non-anchor hover — out of
  scope v1 (spec).
- **No custody/trajectory events** (Chrome logs nothing for hover —
  spec): the ONLY EventLog emission is `status_bubble_error` (pane.cjs
  failure hygiene), pinned by a test that whitelists the emission set.
- **Verification:** units 362→385 (NEW test/status-bubble.test.mjs, 23
  tests: bubbleBoundsFor arithmetic incl. degenerate pages + clamp
  table; shouldShowFor gating truth table incl. the focus-not-a-gate
  ruling; BEHAVIOR pins over the fake-surface harness — show/attach/
  paint, gate refusals, `''`-hides + idempotent hide, the mirror's
  view-local→page-local mapping + move-before-press + no-duplicate
  stationary move, wheel relay, silent-when-hidden/stale-tab/garbage,
  heldChanged + navStarted hide sources, syncBounds tracking, channel
  registration; source-scan pins — no `new BrowserWindow` in the
  module, relay+mirror pass-through present, never .focus()ed, the
  four main.cjs hide wirings + ACTIVE-tab gate + test hook, tabs.cjs
  hook emissions, surface.cjs createBubble family recipe (sandboxed/
  isolated/transparent/own partition), the preload exposing NOTHING
  (no contextBridge), the dark-translucent look of record, and the
  error-only event whitelist; the pre-existing save-page-menu onLayout
  pin extended to the new five-overlay line — same extension pattern
  cert-gate used) + NEW `npm run smoke:status-bubble` (boot like
  smoke:tab-reorder, scratch root): REAL hover → bubble visible
  bottom-left with the resolved absolute URL (fit > floor proves the
  measure round-trip); pointer-away → hidden; CLICK THROUGH the shown
  bubble → the page NAVIGATES and the navigation clears the bubble
  (one retry for the press-delivery focus condition); tab switch →
  hidden. Regression smokes green from this worktree: smoke:tab-reorder,
  smoke:tabstrip, smoke:opener, smoke:fence, smoke:background-open.

## Tab reorder: chrome-strip pointer drag + move_tab_left/right hotkeys (2026-12-28, feat/tab-reorder — shell/src/{keymap,tabs,main}.cjs + shell/src/chrome/{index.html,renderer.js} + shell/test/{tab-reorder.test.mjs,smoke.tab-reorder.e2e.mjs} + shell/package.json (smoke:tab-reorder script) + shell/docs/keymap.md; spec of record: notes/tab-reorder-spec.md (rulings pinned there — not relitigated here); MERGED as 8563e5d (2026-12-28, tab-reorder bundle — supersedes this section's original "NO git commit — the parent reviews + commits; operator lookover (physical Ctrl+Shift+PgUp/PgDn confirmation) + merge are the pending gates" status), horizontal-axis restriction added by 14ed418 (2026-12-29)

Operator request: click-and-drag tab reordering in the chrome strip (Chrome
parity — the dragged tab follows the pointer, siblings shift live) +
Ctrl+Shift+PgUp/PgDn moving the active tab left/right (Chrome's own Linux
binding, operator-named). Both surfaces share ONE model seam.

- **Model (tabs.cjs, the spec's Map-reorder ruling):** `moveActive(delta)`
  (the RUNNERS seam) → `moveTab(id, delta)` (clamps from+delta into
  [0, size-1], no wrap) → `moveTabTo(id, index)` (the drag's seam: index
  clamps; already-there = no-op). Reorder is CHROME STATE: the views Map is
  rebuilt IN PLACE (clear + re-set in the new order — same Map object,
  identity stable for tabs.views holders), views/webContents never recreated
  or destroyed, per-tab objects untouched (control state keyed by id
  survives — unit-pinned), active id never changes, no-op on a single tab,
  push() afterwards. Persistence is free: serialize() iterates
  views.values() and boot restore rebuilds in stored order, so Map
  insertion order IS the persisted order — no order array, no manifest
  field (unit-pinned).
- **Keymap (keymap.cjs):** `move_tab_left: ['Ctrl+Shift+PageUp']`,
  `move_tab_right: ['Ctrl+Shift+PageDown']` — the registry canonicalization
  (ACCEL_KEY_ALIASES/DOM_KEY_ALIASES) already maps PageUp/PageDown ⇄
  PgUp/PgDn, so the shield gate matches the physical keys with no alias
  work (unit-pinned BOTH spellings + near-misses landing on prev/next_tab);
  MENU_SECTIONS extends ['next_tab','prev_tab'] with the two new actions
  (Chrome groups move-commands with switch-commands); LABELS 'Move tab
  left'/'Move tab right'; HELD_TAB_POLICY both 'allow' — parent ruling:
  moving a tab is strip management, view-level, never mutates or interferes
  with a held tab's content or lifecycle (consistent with
  next_tab/prev_tab); the coverage pin keeps the table in lockstep.
  RUNNERS: `move_tab_left: () => tabs.moveActive(-1)`, `move_tab_right:
  () => tabs.moveActive(+1)`.
- **Drag (renderer.js + strip CSS):** pointer events ONLY (no HTML5
  drag-and-drop — source-scan pinned), delegation on #tabs + window-level
  move/up/cancel/blur handlers (blur cancels, Chrome behavior). Engage only
  past a 5px threshold so plain clicks still activate (el.onclick activate
  stays the click path); the trailing click after a REAL drag is swallowed
  at the CAPTURE phase (justDragged flag, cleared on the click and via a
  setTimeout backstop) — plain clicks untouched. Control buttons (×, ⬅
  grab, ⮕ release, 📌 use) never start a drag (closest('button') guard —
  their handlers win). Live reorder rides the state-push pipeline: the drag
  only REQUESTS order changes via the `reorder_tab {id, index}` invoke
  (main.cjs chrome:invoke seam BEFORE the tabs.handle fallthrough →
  tabs.moveTabTo clamps + applies + push() re-renders); the dragged element
  is re-keyed by tab id across re-renders (elements carry
  `data-tab-id`; render() re-runs followDrag after rebuilding), a local
  transform follows the pointer between swaps (clear-then-measure in one
  turn, cleared on release — no leftover transform/class), the slot under
  the pointer is elementFromPoint-hit-tested (the engaged tab is
  pointer-events:none — the CSS rule is load-bearing), and lastSentIndex
  guards re-sends while a push is in flight (main-side clamping makes the
  LAST request win) — so concurrent pushes (loading flips, title changes)
  cannot drop the drag, teleport the tab, or resurrect the pre-drag order.
  The strip is operator chrome and NEVER gated on control state — dragging
  a held tab works; content input stays fenced independently. Out of scope
  v1 (spec): edge auto-scroll, Esc-to-cancel, multi-tab (range) drag,
  pinned-zone concepts.
- **Verification:** units 343→362 (NEW test/tab-reorder.test.mjs, 19 tests:
  keymap pins — shipped bindings, both spellings resolve both sides,
  near-misses distinct, labels + menu section placement, policy allow +
  shield pass verdicts; reorder-model pins BEHAVIORALLY over the
  background-open.test.mjs fake harness — same Map instance, same tab
  objects, zero wc closes, clamp truth table, single-tab no-op without a
  push, active-id invariance, control-state survival, serialize-order
  follows Map order, moveTabTo clamp/refusal/garbage-index table, push
  carries the new order; source-scan pins — RUNNERS wiring, reorder_tab
  seam placement before the fallthrough, drag discipline, capture-phase
  click suppression, .dragging CSS with pointer-events:none and no
  display:none) + NEW `npm run smoke:tab-reorder`: REAL pointer drag
  (Playwright mouse down/move/up with steps) swaps slots 0/1; a SECOND drag
  takes a FORCED `tabs.push()` mid-flight and still completes (live
  reorder crossed A → forced push → drag still live → landed right of C);
  post-drag no .dragging class or inline transform on any tab; post-drag
  plain click still activates; moveActive runner body moves the active tab
  (active id unchanged) + first-tab clamp; both menu items exist in
  Menu.getApplicationMenu() with Ctrl+Shift+PageUp/PageDown. Regression
  smokes green from this worktree: smoke:tabstrip, smoke:held-hotkeys,
  smoke:fence, smoke:background-open. Physical-key firing of the
  accelerators rides the operator lookover (synthetic input cannot fire
  menu accelerators — pinned E45 limitation, same gate held-hotkeys
  passed).
- **Smoke-corpus notes for the next agent:** app.evaluate hands the
  Electron API object as the FIRST fn param — destructure it away or the
  string arg arrives object-wrapped (tabstrip smoke's `({}, arg)` form);
  `window.__smokeState` lives in the chrome PAGE world — read it via
  win.evaluate, never app.evaluate (main has no `window`).

## Held-tab hotkeys: registry-gated fence + blocked-hotkey chip (2026-12-28, feat/agent-held-hotkeys — shell/src/{keymap,tabs,main,find}.cjs + shell/src/chrome/{index.html,renderer.js,chrome-preload.cjs} + shell/test/{keymap.test.mjs,held-hotkeys.test.mjs,smoke.held-hotkeys.e2e.mjs} + docs/keymap.md + README.md; note: notes/held-hotkeys-slice.md; lookover shots: notes/held-hotkeys-chip-toolbar.png + notes/held-hotkeys-held-banner.png; MERGED as 8be406b (2026-12-28, agent-surface lane — supersedes this section's original "operator lookover + merge + pkgrel are the pending gates" status)

Operator report: Ctrl+T dead on an agent-held tab — and the blanket fence
killed ALL operator hotkeys, not just that one. Root cause: the shield's
before-input-event handler called preventDefault on the INPUT object —
which throws (preventDefault lives on the EVENT; the call was a silent
no-op inside try/catch, so the old fence was actually carried by the
focus move + held.html's DOM guard) — and with the shield holding focus,
physical keys never reached the hidden-menu accelerator table. The fix
makes the shield handler registry-driven: resolve the key against the
EFFECTIVE keymap (single loadKeymap in main, passed through the Tabs
construction seam — no second load) → `shieldKeyDecision` (pure,
keymap.cjs): 'allow' keys pass to the accelerator table; 'block' keys are
consumed with a toolbar chip ("Ctrl+W — Close tab is blocked while the
agent holds this tab", ~2.6 s, auto-repeat suppressed); unknown keys stay
consumed silently. `HELD_TAB_POLICY` (keymap.cjs) carries the operator's
rule — block iff the action mutates/interferes with the held tab: blocked
= back/forward, reload/hard_reload, close_tab, focus_omnibox (omnibox
targets the held tab), zoom, devtools trio; allowed = new_tab,
reopen_closed, tab switching, new/switch session, fullscreen, save_page
(read-only custody capture), find, print. `heldTabPolicyOf` fails safe to
block; a coverage pin keeps the policy in lockstep with DEFAULT_KEYMAP
(future hotkey = binding + runner + one policy line, zero gate wiring).
The omnibox submit on a held ACTIVE tab is gated the same way at the
chrome:invoke seam (the unfenced mouse path could steer the held tab
while the fence claims absolute — coherence fix, flagged for lookover);
the agent's own bridge navigate is untouched. User rebinding is honored:
the resolver reads the effective map (the operator's keymap.json
Ctrl+Alt+N new_tab / Ctrl+Alt+Left back additions resolve correctly both
ways).

- **Verification:** units 319→331 (policy coverage pin; registry
  self-consistency — every action × binding resolves, perturbations do
  not, real-DOM-key tricky pairs incl. zoom's '='/'+/-'; decision truth
  table; source-scan pins) + NEW `npm run smoke:held-hotkeys`: menu
  artifact while held; FULL blocked path through the shield's real input
  handler (sendInputEvent DOES reach before-input-event) — Ctrl+W
  consumed + chip + auto-hide; allow leg no-chip; omnibox gate refused +
  chip + URL unchanged; runner-level new_tab-while-held with fence
  lift/remount; release negative control. fence/find/tabstrip smokes
  green; scratch lookover shots captured live (chip legible over the
  toolbar; banner unchanged).
- **Physical-key caveat (honest):** synthetic input cannot fire menu
  accelerators (smoke.find header precedent), so the allow leg's
  accelerator FIRING under shield focus is pinned artifact-level; the
  physical Ctrl+T confirmation rides the operator lookover (Wayland:
  agents cannot inject physical keys).
- **Docs:** keymap.md §4 "On agent-held tabs" (§5/§6 renumbered); §3
  count corrected 28→31 with the never-documented `new_session`/
  `switch_session` rows added (pre-existing gap); find row updated;
  README keymap section line; find.cjs fence comment rewritten (find now
  opens on fenced tabs — read-only).

## Cert gate + auth pane: TLS-cert Proceed path + Basic-auth prompt (2026-12-28, feat/cert-gate — shell/src/{certgate,authpane,tabs,main}.cjs + shell/src/chrome/{cert-gate.html,certgate-preload.cjs,auth-pane.html,authpane-preload.cjs} + shell/test/{certgate,authpane}.test.mjs + smoke.cert-gate.e2e.mjs + fixtures/cert-gate; note: notes/cert-gate-slice.md; MERGED as 3995916 (2026-12-28, agent-surface lane — supersedes this section's original "UI lookover + merge + package-install are the pending gates" status)

The router-shaped recovery slice: main-frame TLS cert failures on the ACTIVE
tab get a SaveModal-family overlay (`certgate.cjs`) with an explicit Proceed —
grant = wcId+host:port, in-memory, minted ONLY by the Proceed click, dropped
when the registry disposes the webContents; `app.on('certificate-error')`
honors grant hits (`preventDefault` + `callback(true)`), everything else keeps
the default rejection. Server Basic/Digest challenges get `authpane.cjs` (the
login `callback` is held main-process-side only — credentials never enter
payloads, events, or logs; utility/proxy and background-tab challenges cancel
as before). Events: cert_gate_shown/decided/closed, auth_prompt_shown/decided/
closed — diagnostic only, no new fact kinds.

- **Live amendments (both found in smoke/probe runs, pinned in the note).**
  Chromium caches cert exceptions SESSION-WIDE after one `callback(true)` —
  a fresh tab to the proceeded host loads without re-failing; our per-wc
  store stays the gatekeeper but the effective grant is session-wide until
  shell restart. And `hide()` flips `visible` FIRST: detaching a focused
  view fires a synchronous artifact blur that re-entered hide (spurious
  close events; in the remount path it cleared the just-set pending — a
  ghost gate). Remounts suppress their own blur (`_remounting`);
  savemodal.cjs carries the same latent pattern (harmless there, untouched).
- **Status:** smoke PASS (`npm run smoke:cert-gate` — proceed / dismiss /
  no-grant re-gate / auth signin / re-challenge / cancel over four loopback
  HTTPS fixtures); unit 319/319.
- **Trigger-router verdict (live 2026-12-28):** the gate+Proceed flow works,
  but the reload dies with −181 ERR_SSL_KEY_USAGE_INCOMPATIBLE — verifier-
  enforced (no certificate-error hook fires; an always-accept probe still
  fails), cert lacks the Digital Signature keyUsage modern Chromium requires
  → unreachable in ANY Chromium-family browser; Firefox tolerates it and is
  the operator's working path for this router. Details + the named
  `setCertificateVerifyProc` escape hatch (not built): notes/cert-gate-slice.md,
  tracked as issue #35.

## Save page: ≡ menu → save modal → three-mode custody capture → agent verb → importer bundle drain (2026-12-17, feat/save-page — shell/src/{keymap,main,tabs,bridge,save-planner,savemodal}.cjs + shell/src/chrome/{index.html,renderer.js,save-modal.html,savemodal-preload.cjs} + memogarden_sessions/{bridge_daemon.py,bridge_agent.py} + tests + README/keymap doc lines; the importer + schemas half landed in the ROOT repo on its own feat/save-page; both pushed — sessions 7d1a23f, root e387326; merge + pkgrel + live E2E are the P5 gates, pending)

The shell's instant Ctrl+S HTMLComplete save became a modal-driven custody
capture (spec of record: root `notes/terrarium-save-page-spec.md`,
RATIFIED — R1–R9 are decisions of record; compressed here). ≡ (U+2261,
plain text glyph — the operator explicitly chose it over ⋮; far right
AFTER the session pill) → native anchored page menu ("Save page…", with
the effective accelerator) → in-window save modal (WebContentsView,
pane.cjs family — a chrome-DOM modal is structurally impossible: tab
page-views are native layers stacked ABOVE the chrome webContents; close
contract = the ext-popup-overlay one: Esc / blur / tab switch /
window-resize) → all three outcomes are single `webContents.savePage`
calls into the session `downloads/` staging dir as `download_captured`
events → the same capture reachable as an agent verb → the importer
drains main + resources with `contained_by` edges.

- **Rulings compressed.** R1: Ctrl+S retargeted to the modal (action id
  `save_page` unchanged — no user-keymap churn), instant-save removed.
  R2: editable name pre-filled by the pure planner (sanitize + 60-char
  cap); radio "Bundle into single HTML" default / "Save HTML" + sub-box
  "include page assets". R3: MHTML / HTMLOnly / HTMLComplete = one
  savePage each; the unique target is pre-picked via custody
  `uniqueTarget` BEFORE savePage and the `<stem>_files` glob derives
  from the PICKED target, enumerated only after the promise resolves
  (Chromium's `(1)` suffixing neutralized). R4: metadata gains
  `capture:'save_page'` + `mode` (mhtml|html|html+assets) — the retired
  `note:'save_page'` is gone; resource events carry the PAGE url + a
  bundle-relative `path` (NO per-resource URL — Chromium relocates
  resources inside the bundle); ONE actor resolver via tab control
  state, never a verb param (the #31 lesson). R5: annotations ride the
  verb arg (`annotate_next_download`'s slot is consumed on
  will-download, which savePage never fires). R6: importer one-level
  subdir sweep; resources mint like downloads; `contained_by` =
  relations.md row 3 AS-IS (no new kind, no schema change); edges ride
  the post-loop backfill lane (the b99de98 deadlock lesson); ack-delete
  covers the bundle; byte-identical dedupe still edges from the
  EXISTING fact. R7: SG-7 stamps unchanged; queue grouping of asset
  Files PARKED. R8: File-tier landing is v1-FINAL, Artifact derivation
  deferred. R9: docs = root file.schema.json provenanceProfile +
  sessions.yaml download_captured/DRAIN blocks + this section; keymap
  label 'Save page…' landed in P0 (with the carried shell/README.md +
  shell/docs/keymap.md label lines — outside the P0 file list,
  ratify-by-diff).
- **Landed decisions/deviations** (the four phase reports of record are
  authoritative). P0: planner grew to SIX pure exports across P0/P1
  (planName/MODES/planTarget/ensureExt + P1's `modeFor` throw-on-unknown
  and `listResourceFiles` recursive walk — symlinks unfollowed); mode
  decided main-side (`SaveModal.modeFor`) — single R2 truth; the close
  contract rides a new optional `tabs.onWindowResize` hook + a chain
  onto `tabs.onTabActivated` (no constructor churn). P1:
  **prep-before-emit failure contract** — stat/sha + resource
  enumeration happen BEFORE the first emit; an enumeration failure
  unlinks the already-written main too (presence-as-queue would drain
  event-less files as junk). **Failure = `save_page_failed`**
  (load_failed-grade, retagged) + cleanup: partial main unlinked, the
  resources dir removed only when it holds zero regular files (real
  bytes never destroyed; a retry re-picks); failed captures feed the
  pane tracker nothing. **Saves do NOT auto-open the downloads pane**
  (provisional RESOLVED — auto-open stays will-download-only; the modal
  is the operator's feedback surface; source-scan pinned). P2:
  **VERB_TIMEOUTS `save_page = 60.0`** + a shell-side
  `VERB_TIMEOUT_MS.save_page = 60000` (the spec named only the daemon
  table; the async route-case idiom needs a per-verb budget) + CLI
  `_timeout = 70.0` pad; mode validation is planner modeFor's throw
  surfaced by handleReq's non-refused error shape (no router
  duplicate); the CLI does no client-side validation (the shell is the
  authority). P3: **pinned join key** — a resource matches its main by
  the downloads-relative `path` (gated capture='save_page' +
  mode='html+assets', path[0] = `<picked-stem>_files`); the main is the
  path-less gated event whose filename stem equals that stem;
  page-url fallback; fact-provenance match is path-first,
  basename-fallback. `resource: true` stays event-only (NOT forwarded
  to metadata — resource-ness derives from `path`). Edges ride
  `_backfill_containment` in the post-loop lane (NOT-EXISTS probe,
  self-containment guard, unresolved endpoint → warn-and-skip, retried
  next run); `_file_uuid` (session, sha256) is shared with the
  refactored `_already_drained` so deduped resources/mains edge to/from
  EXISTING facts. **Cascading `_discard` prune fix** — the slice's one
  functional gap: the spec said "verify and test" the emptied-dir
  prune, but the pre-existing prune was single-level and would have
  left BOTH `<stem>_files/` and `downloads/` husks after a bundle
  drain; extended to CASCADE (stops at the first non-empty dir;
  session.json guards over-prune). Regression pin: the edge lane stays
  post-loop (database-is-locked class).
- **Tests**: js 235→290 (P0 +33 → 268; P1 +21 → 289, 17 of them in the
  new save-page-capture suite; P2 +1 → 290 — stable ×3), python 71→78
  (P2, api venv from the worktree ROOT), importer 47→59 (P3, 12 new in
  tests/test_save_page.py incl. the no-husk full-bundle drain). Smoke
  e2e updated: instant-path block → `{mode:'html+assets'}` +
  capture/mode contract + no-`note` assert. Known PRE-EXISTING flake
  (not this slice): the lifecycle.test.mjs same-second session-name
  collision pin fires ~2/9 full runs under the post-P1 parallel
  schedule — hardening suggested for the P5 record.
- **Provisional markers**: all resolved — R4's provisional metadata
  default landed exactly (capture/mode/path) and is now the documented
  contract (P4); pane auto-open and the join-key pin above.
- **Anchor drift**: none blocking (line shifts only; bridge.cjs header
  comment's incomplete dispatch-verb list is pre-existing, left
  untouched). P4 doc edits live in the ROOT repo (file.schema.json +
  sessions.yaml) and this section; both worktrees left UNCOMMITTED for
  parent review per protocol.

## Local-file open: KIO passes bare paths — toURL gains path support + CLI `--mg-url` normalization (2026-12-16/17, feat/local-file-open — shell/src/urlnorm.cjs + shell/bin/terrarium.js + tests/docs; MERGED as 1b32c9d (2026-12-16) + installed 0.1.0-34 — supersedes this section's original "merge/push/pkgrel pending in parent" status)

`terrarium open <name> <local-path>` died silently when a desktop launcher
drove it: Dolphin → KIO `kde-open` → `terrarium.desktop` Exec
`terrarium open default %u` passes a **bare filesystem path** (`/home/…/f.html`),
not a `file://` URI. Root cause, verified live (journal: `Started Terrarium -
Web Browser` → `forwarded to default` — the MIME/desktop hop was NEVER the
failure):

- The CLI passed the path raw as `--mg-url /path` → second-instance forward →
  the primary's `extractForwardedUrl` (main.cjs) only accepts scheme-shaped
  argv (URL_SHAPE) → no URL found → `reveal()` only. Silent no-op, exit 0.
  Repro: `terrarium open default /path` while open = no tab (vs a `file://`
  URL = tab).
- Independent second trap: `toURL()` (shell/src/urlnorm.cjs) mangled bare
  paths into `https://home/…` (ERR_NAME_NOT_RESOLVED) — hit by the agent
  bridge (bridge.cjs `new_tab`), the omnibox, and boot if extraction ever
  let a path through.
- Boot with closed sessions: `startUrl` extraction (main.cjs) is also
  scheme-shaped-only, so a path would have been dropped there too.

The fix normalizes at the single seam where bare paths can enter:

- `toURL()` gains a leading-path rule, evaluated before the scheme/search
  fallbacks: input starting with `/` or `~/` (PATH_SHAPE) is a local path →
  `~/` expands via `os.homedir()`, then `pathToFileURL(abs).href`
  (percent-encodes spaces/`#`/`%`). `~` alone and `~user/x` do NOT convert;
  relative paths (`./x`, `x.html`) keep the existing search/https fallbacks
  (cwd-dependent = ambiguous). Everything else unchanged; `pathToFileURL`
  failure → null (same no-URL contract as empty input).
- `bin/terrarium.js` open pushes `toURL(restArr[0])` at the `--mg-url` spawn
  seam (empty-input guard preserved exactly — null never reaches the push).
  This covers ALL CLI URL entries: desktop `open default %u`, `begin --url`
  (routes to open), `rehydrate` (= open alias).
- Deliberately OUT of scope: main.cjs `startUrl`/`extractForwardedUrl` stay
  scheme-only — every real bare-path entry arrives through the CLI seam
  (only the CLI spawns the shell), so CLI-side normalization covers 100% of
  entry paths.
- Tests: urlnorm.test.mjs "bare local paths" pins (absolute → file://,
  space percent-encoding, `~/` expansion, `~user`/relative stay, regression
  guards for file:///example.com/localhost/search/null) + a source-scan pin
  on the seam (electron-env.test.mjs discipline). SKILL.md `new_tab`/
  `navigate` rows now state that absolute paths resolve to `file://`.
- Verified: full unit suite green from this worktree (counts in the slice
  report); no smokes/electron (parent owns live verification).

## Reserved `default` session: the link-handoff contract formalized (2026-12-15, feat/default-session-link-handoff — bin/terrarium.js + memogarden_sessions/store.py + packaging/docs; MERGED as 4e77475 (2026-12-15, the branch-head docs commit of the reservation + rename stack) + installed 0.1.0-33 — supersedes this section's original "merge/push/pkgrel pending in parent" status)

Every external link click targets `terrarium open default %u` (the desktop
Exec), but nothing in the code treated that name as special: a future
create/begin could mint case-variant shadows (JS names are case-sensitive —
a `Default` dir is one the Python store's NAME_RE then rejects:
inconsistent halves), open's auto-create minted it WITHOUT keep
(sweep-eligible), and cull would destroy the operator's standing session.
The reservation is now formalized:

- `default` is reserved CASE-INSENSITIVELY: create/begin refuse minting any
  case variant (`'default' is reserved for the link-handoff session
  (terrarium open default <url>) — pick another name`); addressing
  (open/close/label/scope/items) untouched — the guard lives in the
  creation verbs, NOT sdir.
- `open Default <url>` normalizes onto the standing session (stderr note);
  exact-lowercase behavior unchanged.
- open's auto-create mints the standing session with `keep: true` —
  `cull --expired` can never sweep the link-handoff target out from under
  the desktop entry.
- cullOne refuses `default` without `--force` (message explains the broken
  link opens + names the escape); cullExpired skips the reserved name
  outright — a belt for keep-less legacy copies (the skip fires before the
  keep check, pinned by a keep-less fixture test).
- Python parity: `Session.create` raises SessionError on the reserved name
  (its NAME_RE was already lowercase-only); addressing unaffected.
- ADDENDUM (same day, operator ruling — paired-rename lane swap): new
  `terrarium rename <old> <new>` verb. Guarded (old exists, new free,
  old ≠ new, NEITHER open — "dehydrate first"; the shell owns the manifest
  and bakes paths into the running process); `fs.renameSync` + manifest
  name update via the atomic writeManifest (label/scope/task/keep/tabs/
  events ride along); output carries the natural-key note (the Core
  Session entity keeps its old name; future drains resolve under the new).
  The reservation is a MINTING guard (create/begin) only — rename legally
  claims AND releases `default`; the cull guards ride the reserved NAME
  afterwards (pinned by tests both ways).
- Desktop Exec line UNCHANGED (it already targets `default`); a comment
  documents the contract. Docs: shell/README.md "Reserved default session"
  section + SKILL.md lifecycle bullet (rename line + caveat).
- New test hook: `TERRARIUM_SHELL_BIN` overrides open()'s electron path
  (mirrors TERRARIUM_PICKER_BIN — the open-spawn was otherwise unstubable);
  `test/shell-stub.cjs` records the spawned argv headlessly.
- Verified: 227/227 JS units (6 reservation + 4 rename lifecycle pins) +
  71/71 python (2 new store pins) from the worktree.
- LIVE SWAP DONE 2026-12-15 (installed as 0.1.0-33 via sudo-gate, then on
  the operator's root): close `default` (console) → `rename default
  operator-console` → `rename s-20261210232538 default` → reopen console.
  Post-swap state: `default` = the link lane (label "Default", keep,
  dehydrated), `operator-console` = the console (label "Operator Console",
  open). NO Core-side surgery: per the operator's accepted trade-off the
  old Core Session entities keep their names; future drains resolve by the
  new names (the `default` Core entity now aggregates console-past +
  lane-future).
- Lane verification found a SEPARATE defect: a background boot (`--mg-url`
  + `--background`) with a non-empty restore set creates the incoming-URL
  tab but its loadURL dies silently — link swallowed (repro matrix +
  scratch-verified determinism; foreground boots deliver fine, so operator
  desktop clicks are UNAFFECTED — this only hits agent `--background`
  rehydrates). Filed as memogarden-sessions#34 with the full matrix; fix
  is a follow-up slice. (The lane-verification test tab was stripped from
  the lane manifest after close — the operator's 5 curated tabs intact.)

## Ctrl/middle-click opens background tabs (tracked 2026-12-14 as "issue #34" — a local reference; the number was never filed on GitHub) (2026-12-14, fix/ctrl-click-background-tab — tabs.cjs; INSTALLED AS 0.1.0-32 via sudo-gate, main 0742345)

Operator ask: ctrl+click kept switching to the newly opened tab. The
deny-and-tabify window-open handler (#33's) ignored Chromium's
`disposition` — EVERY born tab (ctrl+click, middle-click, window.open)
took the active slot.

- The handler now destructures `disposition` and passes
  `disposition === 'background-tab'` as `create()`'s 6th param
  (`background`): the born tab skips `activate()` — a full strip citizen
  (push() → strip entry, trajectory wiring, downloads custody,
  serialize/restore, close/reopen-stack all work off-active) that lands
  active when clicked in the strip. Every other disposition
  (window.open/target=_blank 'foreground-tab', shift+click 'new-window',
  popups) activates as before; a legacy no-disposition payload stays
  foreground (the #33 suite calls handlers that way — back-compat held,
  opener-born facade is disposition-agnostic).
- Verified: 217/217 units (6 new `background-open.test.mjs` pins — the
  disposition truth table asserted by BEHAVIOR on the one registered
  handler, never by string-matching src) + NEW `smoke:background-open`
  (Playwright drives a REAL trusted ctrl+click onto the WebContentsView
  page — first smoke to click into the page view; birth captured at a
  create()-seam patch so the smoke asserts the OBSERVED disposition and
  fails loudly if Chromium's mapping ever changes: confirmed
  'background-tab' on Electron 45.5.0) + opener-facade (17) +
  transient-download-tabs (10) back-compat green.
- Installed as 0.1.0-32 (pkgrel bump in sysadmin `bbd05eb`, sudo-gate —
  first tap missed, second landed); packaged tabs.cjs byte-verified vs
  main; installed build live-verified in a scratch session (a /tmp
  driver mirroring the smoke against /usr/lib/terrarium): ctrl+click
  births background:true with the opener keeping the slot, window.open
  still foregrounds. Driver deleted after the run.
  **OPERATOR VERIFIED ON PROD 12-14** (rehydrated the live session;
  ctrl+click opens background — lookover gate closed).
- Open sessions pick the new shell up at their next natural
  dehydrate/rehydrate (shell JS loads at process start).

## Transient download-tab auto-close (F2) + fence mount bounds & telemetry (F1) (2026-12-12, feat/transient-download-tabs — custody.cjs + tabs.cjs + main.cjs; MERGED as 9a2bbd5 + 718dc03 (2026-12-11 — supersedes this section's original "merge + pkgrel pending quiet-host smokes" status; installed as 0.1.0-31, main ab110f9)

From the 12-11 HRP payroll batch UX review (63 pay advices, operator
findings F1/F3 + ruling F2):

- **F2 (RULED 12-11, Chrome parity): download-born transient tabs
  auto-close.** SAP downloads go `window.open(pdf-url)` → the deny-and-
  tabify path materialized a PERSISTENT empty strip tab per download
  (63 in one batch). Guard is structural (`Tabs.isTransientDownloadTab`):
  opener-born AND zero committed document (`getURL()` empty — a tab with
  a page in it is never closed, so same-tab `<a download>`/form-POST/
  blob: downloads are excluded categorically and the PDF-render path
  (no will-download) self-limits). Wiring rides a new `transient` seam
  on `custody.attach` — `{eligible(tabId, wc), close(tabId)}` injected
  callbacks in main.cjs (custody never imports tabs, same direction as
  resolveCtx); the close is DEFERRED off the will-download dispatch
  (destroying the emitting wc synchronously is undefined) and emits
  `download_tab_autoclosed {tab, filename, url}` for observability.
  Chrome closes at the detach point; will-download IS the detach point —
  capture continues on the session-owned DownloadItem (survival pinned
  by unit + smoke; if an Electron bump ever cancels downloads on source
  wc close, the fallback is close-on-done via the existing hooks.onDone
  lane). Forward-compat (#33): if the deny-path WindowProxy ever becomes
  scriptable, auto-close must ALSO set the facade's `closed` flag.
  Visibility stays the Download pane (indicator idea DROPPED 12-11).
- **F1a (code-proven fence hole, fixed): the shield was 0×0 until the
  next activate/resize.** `syncShield` mounted the shield but never
  bounded it — a daemon `use` on the ALREADY-ACTIVE tab (setControl →
  syncShield, no layout) left the fully-transparent view without bounds,
  and wheel/pointer hit-tests fell through it into the held page. The
  Download pane (same transparent recipe, bounded via syncBounds) proves
  transparent views DO take input when bounded — the alpha hit-test
  hypothesis is thereby WEAKENED; bounds were the leak. Fix: `syncShield`
  sets bounds at mount; the page-rect math is single-sourced as
  `Tabs.pageBoundsFor(contentBounds)` (static, unit-pinned).
- **F1b (confounder, documented): synthetic clicks scroll the held
  page.** The batch recipe's `click #id` (raw selector → synthetic path)
  runs `scrollIntoView({block:'center'})` per click — 63 visible page
  scrolls during custody with the shield fully up. "The operator scrolled
  the page" is fully explainable by this WITHOUT any wheel leak; whether
  the operator ALSO physically wheeled a held tab is the open question.
  If a real wheel leak reproduces against the bounds fix, next candidate
  is the alpha experiment (`setBackgroundColor('#01000000')` — 1/255,
  visually identical, defeats any fully-transparent hit-test exclusion).
- **F1c (introspection, landed): the `tabs` verb output carries per-tab
  `fenced`** (true when the shield covers that tab) — fence state was
  previously invisible to agents, which is why the 12-11 leak could not
  be seen from the agent side.
- **F3 (diagnosed from the CLI, live wrapper test pending): the notify
  pipeline is healthy.** notify-send 0.8.9 present; works from the bus-
  bearing env AND the bus-less fallback (`$XDG_RUNTIME_DIR/bus` exists);
  the bridge_daemon's env carries both vars (shell inherits); plasmashell
  alive, service answers GetCapabilities with `persistence` +
  `inhibitions`. Two test pings accepted. Remaining suspects: (a) Plasma
  display policy at the time — fullscreen inhibition withholds popups to
  history-only, plausible during an operator's watch; (b) the branch not
  reached at runtime. Definitive split = Plasma notification history
  (operator GUI) + the `TERRARIUM_NOTIFY_BIN` logging wrapper in a
  scratch session. The `notify_dispatched`/`notify_failed` custody-event
  proposal stays UNRATIFIED (§12.1-adjacent, needs an operator call).

Tests: 211/211 units (guard truth table, transient seam incl. throwing
guard + absent seam, pageBoundsFor, mount-bounds source-scan pin, fenced
telemetry truth table) + NEW `npm run smoke:fence` (mount bounds at
setControl time, banner liveness, fenced flip, scrollIntoView confounder)
+ NEW `npm run smoke:transient-downloads` (window.open attachment →
auto-close + completed capture + opener active + pane flash; negatives:
normal window.open persists, same-tab download persists; re-spawn retry
for the known spawn-wedge env quirk). Both smokes were written and the
fence smoke exercised under host load; the merge gate (all smokes green
on a quiet host + a scratch live check) remains OPEN — the mg#29 backfill
drain was saturating the box (load 30, docling ~1 PDF/min).

Open sessions pick the shell up at their next natural
dehydrate/rehydrate; operator lookover rides the usual UI gate.

## Tab-strip overflow UX: scrollable strip + edge fades + pin hover-reveal (2026-12-11, feat/tabstrip-scroll-pin — chrome/index.html + chrome/renderer.js; MERGED as c932ac9 (2026-12-11) + INSTALLED as 0.1.0-30 — supersedes this section's original "pkgrel 0.1.0-30 pending install" status)

Operator ruling (12-11, from the many-tabs screenshot): the custody pin
drowned the tab grip at min width, and the strip CLIPPED overflow with no
recovery (tabs past the edge were unreachable by mouse). Landed, per ruling:

- **Scrollable strip**: `#tabs` is `overflow-x:auto` with
  `scrollbar-width:none` (no scrollbar in a 38px strip), wrapped in a new
  `#tabwrap` (position:relative) carrying two pointer-events-none edge
  fades (`#fade-l`/`#fade-r`, opacity via `.on`) — renderer `updateFades()`
  toggles them on scroll/resize/render. Plain wheel converts to horizontal
  (Chromium maps only Shift+wheel natively); no-op when nothing overflows.
- **Reveal-on-switch**: render() scrollIntoView({block/inline:'nearest'})
  the active tab, ONLY when the active id changes (`lastActiveId` guard —
  re-centering on every state push would yank the strip mid-read).
- **Pin (📌 use) hover-reveal**: `.tab:not(.active) .ctl.use {display:none}`;
  hover reveals AND grows the tab to a 96px min-width so the revealed
  button keeps a real hit target — safe now that the strip scrolls (the
  growth just extends scrollWidth; the old `overflow:hidden` would have
  clipped it). The ACTIVE tab keeps the pin visible (you pin what you're
  looking at; the feature stays discoverable in a crowded strip).
  ⬅ grab / ⮕ release / × close NEVER hide — they are a pending custody
  conversation; test/tabstrip.test.mjs scans every `display:none` CSS rule
  and forbids targeting them (comments stripped first — the pin rule's own
  doc-comment names the buttons it must not hide).
- **State-scoped min-widths** (40→64/96px): rest 64px = favicon + close at
  rest (title collapses first); active/agent-held/op-held/queued-ask 96px =
  ctl + close + favicon room.
- Tests: 197/197 units (7 new tabstrip.test.mjs source-scan pins) + NEW
  `npm run smoke:tabstrip` (overflow/fades/wheel/reveal/pin/min-widths on a
  real mapped scratch window, trusted CDP wheel input) + all 8 existing
  smokes green.
- Smoke gotchas: (1) `terrarium.state()` is push-only with NO replay — a
  Promise awaiting the next push hangs when nothing changes; capture the
  latest snapshot into `window.__smokeState` right after boot instead.
  (2) `__terrariumTabs.create()` activates each new tab → reveal-on-switch
  auto-scrolls the strip to the END during creation (fades read
  left-on/right-off right after a create storm — not the fresh-boot
  scrollLeft=0 state). (3) getBoundingClientRect is sub-pixel (95.994
  against min-width 96) — assert widths with 0.5px tolerance.

Open sessions pick the new shell up on their next natural
dehydrate/rehydrate (never restarted casually).

## Opener facade: window-open-born tabs get `window.opener` back (issue #33, 2026-12-09 — fb957ea + 17dba6c, merged 4dbe8cd, **INSTALLED AS 0.1.0-29 ~19:08 +08 via sudo-gate**; package files byte-verified vs main; live-verified on the installed build via a scratch session: fixture relay landed `GOT:{"code":"TESTCODE-123"} origin=file://`, child self-closed, opener active; reopen click re-ran the cycle with the mid-flight child observed)

Found live on a bank form-builder flow: the deny+create window-open path
(16b9f16) severed Chromium's `window.opener` — login relays (auth code
postMessaged back to the opener, `opener.focus()`, `window.close()`)
died in a blank tab. The fix: window-open-born tabs carry a per-view
preload (`src/opener-facade.preload.cjs`, birth flag via
`additionalArguments` — OFF switch if it loads anywhere else) that
installs the facade into the page's MAIN world BEFORE page scripts:
`opener.postMessage/closed/focus`, `opener.location` set-only,
`window.close()` closing just the tab. Routing is main-side
(`tabs.cjs` `handleOpenerRelay`, channel `chrome:opener-relay` wired in
main.cjs; sender webContents = identity). Delivery is a SYNTHETIC
MessageEvent — live finding: native `window.postMessage` from an
injected script stamps the OPENER's own origin into `event.origin`,
which real relay pages reject; `Tabs.originOf` keeps file: documents
serializing as the literal `'file://'`. Seam gained `preload` +
`additionalArguments` opts in `view.create`; `promoteOnscreen`
preserves the link; `focus()` respects the never-map contract. v1
limits: `window.open()` still returns null (returned-handle scripting
is a separate gap), `event.source=null`, `isTrusted=false`, payloads
JSON-transported. 190/190 units (16 new) + `npm run smoke:opener`
(real electron, head-inline relay fixture). Open sessions need a
close/reopen to pick up the new shell JS.

## Real-input dispatch: `click` gets a trusted pointer path (issue #28, 2026-12-01 — 6d7724e + the unmapped-window paint-holding fix 3fc30d4; **INSTALLED AS 0.1.0-15 ~08:46 +08 via sudo-gate** (pkgrel bump in sysadmin, makepkg re-clone, operator tap; package files byte-verified vs main + live-verified UNMAPPED on the installed build: `--real` click delivered+activated, ref click delivered, `press_key` Enter arrives trusted — the v3 hot-copy drift is resolved too); python client + daemon need nothing (daemon forwards params generically, untouched))

The WhatsApp provider's five probe ticks (2026-12-01 night) proved
synthetic `el.click()` cannot activate pointer-gated rows (WhatsApp Web
chat rows) — `ok: true` while nothing happened. The fix ships a
REAL-input path on `click` with two legs and honest telemetry:

- **`real_click` option + ref-defaults-real**: snapshot refs (`eN`)
  dispatch the real path BY DEFAULT; raw CSS selectors stay synthetic
  unless `--real` (CLI) / `real_click: true` (client). Rationale: the
  a11y snapshot no longer sees WhatsApp rows at all, so selectors are
  the provider's actual surface — the explicit `--real` is their knob.
- **Leg 1 `send-input`** (primary): `webContents.sendInputEvent`
  mouseMove→mouseDown→mouseUp at the element's bounding-box center —
  press_key's trusted pipeline, no debugger attach.
- **Leg 2 `cdp-input`** (fallback): CDP `Input.dispatchMouseEvent`
  mouseMoved→mousePressed→mouseReleased via `wc.debugger` (the
  set_files/screenshot pattern). The issue asked for THIS as primary;
  live testing inverted the priority — send-input needs no debugger
  attach; see the unmapped-window finding below.
- **Delivery is MEASURED, not assumed**: a trusted-only sentinel
  (`window.__mgInputProbe`, capture-phase once pointerdown with client
  coords) is installed before dispatch and polled after — synthetic
  events (isTrusted=false) can never light it. Results carry
  `mode` (`real` | `synthetic` | `synthetic-fallback`), `via`
  (`send-input` | `cdp-input`), `delivered` (±2px at the aim point),
  and a best-effort `hit`/`hitTag`/`hitTarget` elementFromPoint check.
  The bare `{ok: true}` that lied is retired.
- **Fallback discipline**: real→synthetic fallback only when NOTHING
  has dispatched (zero-size rect probe, debugger attach failure, both
  legs undelivered); a CDP sequence interrupted mid-flight returns
  `ok: false, mode: 'real-partial'` — never a synthetic re-fire on top
  of a possibly-landed press (double-activation).

**Unmapped-window input: SOLVED same day — it was never a platform
limit (correction of the first finding)**. The first matrix showed "no
trusted input reaches an unmapped window" — a wrong generalization.
Bisected live with plain-binary probes + the node-inspector recipe
(`/opt/terrarium/electron/terrarium --inspect=9229 …`, drive
`globalThis.__terrarium*`): plain Electron 45.5.0 delivers input to
`show: false` windows on BOTH ozone backends (upstream agrees —
electron PR #55667 removed the stale "needs focus" docs note on
2026-11-09 after testing 45.2.3 on macOS/Windows/Xvfb). The real
mechanism: **Chromium paint holding** — navigations suppress input
("pre-commit input") until a frame commits; a never-mapped window
produces no compositor frame, so http(s) navigations stay pre-commit
FOREVER (file:// skips paint holding — which is why local probes
delivered and http tabs dropped; the same mechanism electron#35155
traced to CL 3212624). Full evidence matrix + eliminated-causes list + upstream filing gate: **issue #29**; standalone probe pack at `spike/paint-holding-probe/`. Fix: **`allow-pre-commit-input`** (3fc30d4),
the WebDriver/Playwright-standard switch, appended before app ready.
Unmapped matrix on the patched shell, gate page over http: `--real`
click delivered + activated (send-input leg), ref default-real
delivered + activated, `press_key` Enter arrives as a trusted keydown.
Multi-chat WhatsApp ticks need NO mapped windows — the #27 never-map
policy is untouched. (The issue's "Enter arrived as a real keydown"
probe hit a tab whose paint hold had already released — mapped at some
point or a file-local load.) Diagnostic recipe that cracked it: a
minimal `show:false` probe app reproducing each delta, then
in-situ bisect via the inspector (fresh views/windows INSIDE the live
app deliver; navigate a dead tab to file:// and it revives).

Tests: JS 95/95 (`click.test.mjs` pins wantsReal / SEND_STEPS /
CLICK_STEPS / probe builders incl. the load-bearing `button:'left'`),
python 67/67 (CLI `--real` parse guards). Live: two scratch matrices on
the gate page (`/tmp/mg-realclick-issue28/`) — mapped (scratch-realclick)
and unmapped-with-switch (scratch-wedge2) — sessions closed after.
Deploy state: daemon = main (UNTOUCHED by this issue); shell = 6d7724e
(real-input click) + 3fc30d4 (allow-pre-commit-input) → **0.1.0-15
rebuild includes BOTH** (sysadmin aur/terrarium-sessions, makepkg
re-clone, sudo-gate install). Wire compat: old shells ignore
`real_click`; new shells do the ref-default-real without it.

Debrief for the next session picking this up. Design of record:
[RFC-013](../plan/rfc_013_browser_session_host_v1.md) — design kernel only
since 2026-11-28 (§12 carries decisions; the spike *mechanics* it used to
carry live in the "Spike mechanics" section below). Verb surface schema:
[schemas/sessions.yaml](../schemas/sessions.yaml)
(root repo). Read those before changing anything in `memogarden_sessions/`.

## Verb cluster: #2 query + #4 wait_for + #18 screenshot (+ #3 background-open merge), 2026-11-30 late night (PRs #23–#26 merged to main @ 1a2960a; bridge daemon RESTARTED onto main python — daemon half of all three verbs LIVE; shell half then NOT installed (0.1.0-13 answered "unknown verb") — RESOLVED: 0.1.0-14 installed same night, and everything since (incl. #28 + paint-holding) ships in the installed 0.1.0-15)

The WhatsApp-ingestion verb queue drained in one session (one squash PR
per issue, live-verified each in a scratch session):

**#3 first** (the WhatsApp session's pushed branch, lookover+merge):
`--background` open (showInactive reveal — focus theft banned, presence
still signaled; second-instance forwards stay focused) + `--keep` cull
exemption (RFC-016 §5: the WhatsApp provider session's profile IS the
linked-device login; `cull --expired` skips keep-flagged sessions).
**Lookover found a real bug** (fixed dff42da in-branch): `--background`
won the `--mg-url` slot (`restArr[0]` unfiltered) so
`open <name> --background <url>` silently dropped the url (forwarding
and cold paths). Verified live: focus stayed with the operator's app
during a background begin (screenshot check), forwarding + cold open
with flag-before/after-url via daemon `tabs`.

**#2 query** (PR#24) — THE scraper-v2 unblocker:
`query <session> <tab> <selector> [--limit N] [--attrs a,b] [--html]`.
CSS selector → bounded matches with attributes + text over the same
executeJavaScript path as snapshot/content. Sees `data-*` (WhatsApp's
per-message data-id) and virtualized rows the a11y snapshot structurally
cannot. Bounds by design, no JS-eval surface: ≤500 rows (default 50),
300-char text, 200-char attr values, 2000-char html, ≤16 attr names
(default `data-id,id,role,aria-label`). Invalid selector → structured
ok:false. A live snapshot ref rides in `ref` — click/fill a match
directly. Static builder `Tabs.buildQueryJs` is plain-node testable.

**#4 wait_for** (PR#25): `wait_for <session> <tab> --text S |
--text-gone S | --selector CSS | --quiet SEC [--timeout N]` — exactly
one condition; in-page polling promise (250ms; quiet rides a
MutationObserver); expiry is a structured `{ok:false, timedOut}` RESULT
(not an exception — the condition may still land later). Caller's
`--timeout` (default 20, cap 60) drives the in-page deadline AND pads
the bridge/daemon/client budgets so the structured result wins the race.
`--quiet` never settles on live SPAs — prefer text/selector.

**#18 screenshot** (PR#26): `screenshot <session> <tab> [--out F]
[--clip x,y,w,h]` — CDP Page.captureScreenshot (same debugger as
set_files; fails honestly if DevTools holds the tab). **Default landing
zone = the session's screenshots/ dir, already a custody stream**
(items.cjs STREAM_DIRS + trigger staged_captures) — captures drain as
Attachment facts like downloads; the login-QR capture becomes trajectory
for free. `--clip` = viewport-relative CSS px. Multimodal agents Read
the returned `path` directly.

**Gating decision (all three): UNGATED — introspection class.** They
only read (pixels/state), never input; RFC-013 §12.4 always-look. The
#4 issue said "dispatch-class" — read as cost/latency, not the input
gate. Daemon routes them in the snapshot/content branch; shell routes
ungated; unit-tested that they route on operator-held tabs.

**Verification:** js 84/84 (electron installed), python 65/65, SMOKE
PASS (full electron loop incl. my tabs.cjs constructor change), live
scratch checks per verb (bounded rows + ref composition; genuine 1.5s
mid-wait; PNG magic + clip region render). Scratch sessions closed
after each. **Deploy state:** daemon = main python (restarted twice
during the session; zero holds/queues, no open sessions at the time).
Shell + JS CLI (`terrarium` binary incl. the #3 url fix) = NOT
installed — 0.1.0-13 predates everything above; rebuild
(sysadmin aur/terrarium-sessions, makepkg re-clone from main) +
sudo-gate install before a WhatsApp session can drive these verbs.
Worktree hygiene: npm ci in a scratch worktree is needed for js
tests now (sessions-spike worktree is gone; shell/node_modules absent
from the primary checkout).

## Issue sweep, 2026-11-30 evening (7 PRs merged to main; **0.1.0-13 INSTALLED ~23:15 +08** — pkgrel bump 158e4d5 in sysadmin, sudo-gate tap; bridge daemon restarted onto the sweep python code, default session undisturbed, daemon→shell verified)

The full open-issue board was drained + fixed in one pass (one squash PR
per issue; ISSUES.md retired to a pointer, GitHub issues are the tracker):
**#8 test env** (PR#15: cli-close skips without electron; smoke fence
ported to use/release covering acquire/preempt/queue→handover/letgo) ·
**#7 skill doc** (PR#16: daemon = api-venv interpreter + PYTHONPATH) ·
**#13 URL-drop** (PR#17: scheme-shape extraction — file:// forwards and
data: starts land; URL_SHAPE in urlnorm.cjs) · **#14 terrarium CLI**
(PR#19: -h/--help/'help' everywhere; shared guard refuses leading-dash
session names BEFORE any spawn — `open --help` can no longer mint a
session) · **#6 bridge_agent** (PR#20: usage everywhere, arg errors
instead of tracebacks; `--out` was already delivered by #11's slice) ·
**#5 stale-ref errors** (PR#21: dead targets distinguish "stale ref —
re-snapshot" from "selector matches nothing", with refsAlive/title/url
orientation; thrown-path verbs bake it into the message) · **#1
close_tab** (PR#22: agents close only tabs they HOLD; gate + refusal
facts on both layers).

**Latent bug fixed in #1's slice**: the daemon's `tab_closed` handler
existed since slice 3a but the shell NEVER broadcast tab closures —
arbiter entries for closed tabs went stale (queued uses hung until
bridge loss). `tabs.onTabClosed` hook + main.cjs wiring; every close
path (operator Ctrl+W included) now resolves waiters + drops the mirror
entry.

Noted, not changed: `tabs.close` activates the LAST-INSERTED remaining
tab (pre-existing parity nit — an agent closing a background scratch tab
can move the operator's active tab; the smoke re-activates around it).
Close-activation policy = candidate for a future pass.

**Deploy state (RESOLVED same evening)**: 0.1.0-13 built from main
(b3a768f) and installed via the sudo-gate pacman -U flow; the bridge
daemon was restarted onto the sweep python (zero holds/queues at
restart — the daemon owns no browser handles, the running `default`
session kept its WhatsApp tab and state). Everything in this sweep is
LIVE except behavior inside already-open tabs' pages (a session
rehydrate picks up nothing new — the shell files are already the new
ones at next boot). Verification green at merge:
npm test 73/73, python 48/48, SMOKE PASS per PR. Next-session verb
queue: #2 query, #3 background open, #4 wait_for, #18 screenshot.

## Deploy-day findings, 0.1.0-9 → 0.1.0-11 (2026-11-30, all fixed + pushed; each caught live)

Post-redesign deploy + operator co-testing shook out five defects. All in
main; **0.1.0-11 INSTALLED 2026-11-30 ~20:52 +08** — rebuilt fresh from
main (makepkg re-clone picked up the WhatsApp Web UA fix `96b0250` +
healing `5c64a5f` alongside these five), FIDO sudo-gate tap, no daemon
restart needed for this slice (shell-only changes; the running `default`
session still runs -10 until the operator next dehydrates/rehydrates it):

1. **Daemon sigterm ownership** (`7e6218f`): the SIGTERM handler unlinked
   pid+sock UNCONDITIONALLY — a hung daemon TERM'd twice deleted the
   SUCCESSOR's files (replacement alive but unreachable). Guard: unlink
   only when the pid file still names its own pid. Restart recipe: TERM,
   wait, `-9` is now file-safe. (The process lingering after TERM is a
   pre-existing quirk.)
2. **Agent-client blocking timeout** (`8383d60`): `_call` used
   `_timeout or self.timeout` — the `or` swallowed an explicit None, so
   the blocking `use` died at 10s while the daemon kept the queued ask
   (operator's release still handed the tab over; only the agent never
   saw it). None now means no timeout; wait=0/N keep wait+30.
3. **Grab-note prompt focus race** (`4f6c4e8`): the ⬅ click opened the
   note field inline; the take-over's syncShield then restored page focus
   and blur-to-close killed the field in the same frame (operator
   screencast). Main now sends `chrome:grab-note` AFTER the flip, and
   focuses the chrome view first.
4. **Chrome-view focus for omnibox handoffs** (`1349169`): Ctrl+L fired
   but `omni.focus()` is in-document only — after opening a tab, view
   focus sat in the page's WebContentsView, keystrokes kept flowing there
   ("hotkey stopped working"). `focusOmni()` helper focuses the chrome
   view first; used by focus_omnibox/Ctrl+T/+/grab-note.
5. **UI polish bundle** (`d05cb4e` + `1813b1e`): labelled reason field
   ("reason → agent:" chip), autofocus re-assert, `+` beside the last tab
   (tabs shrink to 40px under pressure), omnibox focus+select on a new
   blank tab (+ and Ctrl+T; URL-carrying opens never steal focus).
6. **WhatsApp Web "Chrome 100+" gate** (`96b0250`): the shell sent the
   stock Electron UA (`…memogarden-terrarium/0.1.0 Chrome/156…Electron/45.5.0…`)
   and WhatsApp's sniffer rejected the unknown tokens with its update-
   Chrome interstitial despite Chromium 156. `presentAsChrome()` on the
   surface facade (pure derivation in `src/ua.cjs`, plain-node tests)
   strips both tokens from `app.userAgentFallback`; the shell now
   presents a plain-Chrome UA everywhere. Verified live end-to-end: QR
   login loads in scratch sessions on repo code AND on the installed
   package. Watch-item: other UA-sniffing sites may behave differently
   under the plain-Chrome UA (site-probing headers, UA-CH brands — not
   touched; nothing else observed to care yet).
7. **Reason prompt on open-tab use** (`f94606b`, post-install finding):
   `use_tab` unconditionally sent `chrome:grab-note`, so 📌-ing a plain
   OPEN tab — no agent ever involved — still popped the
   "reason → agent:" field (operator screenshot 2026-11-30). The note
   only has a recipient when the use PREEMPTED an agent-held tab, so
   the prompt is now gated on `operatorControl`'s
   `outcome === 'preempt'` (USE_TABLE discriminator; acquire → no
   prompt). Agent-held take-overs keep the full path: fence lifts,
   prompt opens focused, Enter lands `use_note`. Live-verified on repo
   code in a CDP-driven scratch session (five-step probe: open-tab use
   → no prompt; release → agent acquire → preempt → prompt; note
   emitted; `tab_used preempted` fact recorded). **0.1.0-12 INSTALLED
   2026-11-30 ~21:47 +08** (pkgrel bump + makepkg re-clone + sudo-gate
   `pacman -U`; payload diffed against repo main before install) and the
   `default` session restarted onto it (old 0.1.0-11 shell exited,
   rehydrated fresh). Six-stage probe re-run against the INSTALLED
   code in a scratch session: all stages pass (open-tab use → no
   prompt; preempt → prompt + focused; use_note emitted).

**Healing pass same day** (pre-handoff sweep): README rewritten for the
current era (two-verb surfaces + Terrarium) with daemon-v0/Exhibit A
marked LEGACY; stale grant/commandeer comments fixed in tabs.cjs,
bridge.cjs, keymap.md; the `ROOT / "daemon.pid" and ROOT / "daemon.sock"`
oddity straightened; architecture-electron-shell.html carries a
SUPERSEDED-vocabulary banner (design intent readable, naming obsolete).
Legacy stack (`daemon.py`/`cli.py`/`agent_client.py`/`arbiter.py`/
`governed.py`) is by-design stale — retiring, do not modernize.

## Two-verb control redesign (2026-11-30, feat/tab-claims — SUPERSEDES the tab-claims slice below)

The operator reviewed the claims design and ruled it **verb bloat**:
"There are really only two verbs here: use and release, with an implicit
control mechanism that we confused for additional verbs." The
request→grant protocol, the claimed pin, and commandeer all collapsed
into the hierarchy. Same branch, honest iteration history.

- **Model**: two states (`open` / `held` with holder operator|agent) +
  two verbs (`use`, `release`) + operator-over-agent. Machine =
  `USE_TABLE`/`RELEASE_TABLE` (parity-tested cross-language; the old
  TRANSITIONS mover checks are gone — BOTH actors call both verbs, the
  asymmetry is what `use` DOES).
  - agent `use` on open → held(agent) + desktop notification.
  - agent `use` on an operator-held tab → **queues** (amber chip + CRITICAL
    notification, nothing taken); the operator's release hands over
    AUTOMATICALLY (waiter resolves; UI-broadcast path too).
  - agent `release` while queued → withdraws the ask.
  - operator `use` on open → held(operator) (the pin, subsumed).
  - operator `use` on an agent-held tab → **preempts instantly** (fence
    lifts; agent remembered — `handback`), release returns it to the agent.
  - release target precedence: queued waiter > preempted agent > open.
- **Blocking semantics (operator ruling)**: queued `use` blocks until the
  operator's release — default `wait=None` = NO timeout ("unspecified
  timeout = block until released"); `wait=N` **withdraws** the queue entry
  on expiry (no stale ambers — daemon `withdraw_use` → shell release
  path); `wait=0` queues without blocking. Tab close + bridge loss still
  fail the waiter.
- **Dispatch gate INVERTED (operator ruling)**: agent input is allowed on
  OPEN tabs (light, untracked, non-exclusive — §12.2 spirit) and refused
  ONLY where the operator holds. `canDispatch(control) = control !==
  'operator'`. Refusal messages are holder-shaped
  (`holder_name(meta)` — "held by the operator (your use is queued…)").
- **Late grab note (operator ruling)**: the UI ⬅ take-over effects
  IMMEDIATELY; the reason input opens after and is OPTIONAL — Enter emits
  a `use_note` fact + attaches to the tab meta (`controlReason`, the
  agent reads it via `tabs`); Esc/click-away skips. CLI grabs pass reason
  inline (no prompt). Arbiter `set_note` validates operator-held only.
- **Events collapse 7 → 3**: `tab_used` {actor, outcome:
  acquired|queued|preempted, reason?}, `tab_released` {actor, to:
  agent|open|withdrawn}, `use_note` {actor, reason}; refusals unchanged.
  Human-form outcome fields on the wire (OUTCOME_FIELD map — internal
  codes acquire/queue/preempt vs fact values acquired/queued/preempted).
- **Notifications** (notify.cjs survives): agent moves only — queued =
  critical ("agent wants a tab"), acquired/released/withdrawn = normal;
  operator moves silent.
- **UI**: per-state contextual buttons — open [📌 use], agent-held [⬅ use]
  (instant + note prompt), operator-held [⮕ Release] ("→ agent" styled
  when handing over); amber chip = queued ask; blue tint = operator-held;
  banner copy updated (returns-to-agent explained). `grab_note` input
  replaces the commandeer reason input (blur cancels silently).
- **CLIs**: `terrarium use|release <name> <tab> [reason]` (JS CLI);
  `BridgeAgent.use(session, tab, reason, wait=None)` + CLI `use` (queues
  non-blocking, wait=0); `request_tab`/`claim` DELETED from the client,
  `request/grant/commandeer/claim/unclaim` DELETED from the JS CLI.
- **Meta shape**: per-tab `{control, useQueued, handback, reason}`
  everywhere (daemon arbiter, shell mirror, tabs() wire, chrome push);
  `control` ∈ open|operator|agent. Daemon restart reset → all OPEN.
- Tests: 41 py / 11 js control tests rewritten; parity = table comparison
  (USE_TABLE/RELEASE_TABLE). Found + fixed live: withdraw_use applied the
  release twice (second application refused → the shell never heard about
  the withdrawal).
- Deploy: same as before (pkgrel bump + makepkg + pacman -U + daemon
  restart + open-session restarts). NOTE for the drain: control-event
  names changed — old agent_request/operator_grant/... lines already in
  drained history stay as-is (append-only ledger); new lines use the new
  names; nothing downstream keys on control-event names.

## Tab claims slice (2026-11-30, feat/tab-claims — SUPERSEDED by the redesign above)

Operator ask (4 bullets): differentiate unclaimed vs operator-claimed
tabs with a claim surface ("guaranteed against grabbing"), a release
surface for the claim, an agent CLI to claim/release without the old
`send`→grant round-trip (legacy `cli.py send` = the request verb), and
desktop notifications on agent request/claim/release. Governance model
shift, operator-granted: **direct claim + notification** replaces
approve-first as the default acquisition path; the operator pin is the
protection.

- **New state `claimed`** (§12.1 vocabulary extended; parity asserted by
  `test_state_machine_parity_with_shell_control_cjs`): the operator's pin
  — agents can neither `request` nor `claim` it. Not a fencing state: the
  operator uses the tab normally; only agent acquisition is blocked. Does
  NOT survive a daemon restart (same as grants — in-memory arbiter; SKILL
  limitation noted).
- **Transitions**: `claim` (agent: operator→agent, event `agent_claim` —
  immediate, refused from claimed AND pending: a pending request awaits
  the operator's decision, not a self-grant); `operator_claim` (operator:
  operator|pending→claimed, event `operator_claim` — from pending it IS
  the request denial); `operator_unclaim` (operator: claimed→operator).
- **Daemon**: routes verbs `claim` / `operator_claim` / `operator_unclaim`;
  pin-from-pending resolves the blocked agent's waiter with "request
  denied" (daemon path AND the tab-UI `control_changed` broadcast path).
  Dispatch refusal message is holder-shaped now (`claimed by the
  operator`), not "claimed-held".
- **Notifications** (`shell/src/notify.cjs`, best-effort `notify-send`
  spawn, `TERRARIUM_NOTIFY_BIN` test hook): `Bridge.notify` hook fires on
  agent-actor control moves ONLY — `agent_request` (urgency critical: the
  agent is blocked on the grant), `agent_claim`, `agent_release` (normal).
  Body carries session · tab id · title · reason. Operator moves never
  notify (they just did it). `new_tab` doesn't notify either (the strip
  shows 🤖 immediately). `FACT_WHITELIST` += the three new events (drain
  is envelope-as-data — no importer change).
- **Tab UI**: 📌 button on unclaimed tabs = claim; same slot toggles to
  release on claimed tabs; claimed styling (blue tint, 📌 title prefix);
  ipc `claim_tab`/`unclaim_tab` → `operatorControl`.
- **JS CLI**: `terrarium claim|unclaim <name> <tab>` (operator moves).
  ALSO FIXED, latent: `terrarium request`/`release` never passed `actor`,
  defaulted to 'operator', and the mover check refused every call — dead
  verbs since the §12.1 actor rules landed; now `actor: 'agent'`.
- **Agent client**: `BridgeAgent.claim(session, tab, reason)` + CLI verb
  (non-blocking; the notification replaces the wait).
- Tests: 5 new python (`test_claim_*`, waiter denial on pin, holder
  message) + 5 new js (transitions, actor rules, notify hook, socket
  claim→pin→unclaim flow, whitelist set). 44 py green; js 63 pass / 1
  fail = `cli-close` (pre-existing on main: needs `npm i` in shell/ for
  the electron dep; not touched).
- Deploy: same shape as the new_tab slice — pkgrel bump + makepkg +
  `pacman -U` + daemon restart + open-session shell restarts (stale
  shells answer "unknown verb" for the new actions until restarted).

## Agent new_tab slice (2026-11-30, feat/agent-new-tab)

Operator ask ("CLI surface for agents to open new tabs/sessions"): the
shell-era agent surface had no tab-creation verb — `new_tab` existed only
in the composition-stage stack (`agent_client.py` + `daemon.py`, legacy
CDP era). Carried the design rule over: **agent-created tabs are born
agent-held**.

- **`bridge_agent` CLI**: `new_tab [session] [url] [reason]` (and
  `BridgeAgent.new_tab`). No grant round-trip; `reason` shows on the held
  banner. `url` optional, omnibox semantics via urlnorm `toURL` (bare
  hosts → https); an unparseable URL fails honestly with NO tab created.
  Returns `{"tab": <id>, "control": "agent"}` — run `tabs` after.
- **Daemon**: proxies to the shell, mirrors the arbiter from the returned
  id — the dispatch gates open immediately (still armed: `tab_closed`
  events drop the mirror entry as before).
- **Shell**: `bridge.cjs` route `new_tab` — `tabs.create()` +
  `setControl('agent', reason)` + a `tab_opened` custody fact. Drains as
  a generic `SessionEvent` fact (importer envelope-as-data — no importer
  change).
- New SESSIONS were already agent-reachable (`terrarium begin`, the JS
  CLI); this slice is the tab half.
- Tests: `test_bridge_daemon.py::test_new_tab_born_agent_held` (daemon
  mirror through the fake shell) + the `new_tab` bridge test in
  `shell/test/control.test.mjs` (born-held, fact, bad-URL refusal).
- Deploy: pkgrel bump + makepkg (re-clones main) + `pacman -U` + daemon
  restart + shell restart — a stale running shell just answers
  "unknown verb new_tab" until restarted (same for the daemon side).

## Scope-picker slice (2026-11-30, feat/begin-scope-picker)

Operator-requested GUI surface for scope-at-birth ("terrarium: what's my
surface for beginning a new session in a specific scope?"). Until now only
the CLI could stamp scope at birth — the desktop action and Ctrl+N both ran
bare `begin` (→ triage). Chrome's pick-a-profile dialog, translated:

- **Desktop action "Begin New Scoped Session"** (`terrarium.desktop`) →
  `terrarium begin --pick-scope` → the CLI spawns **`src/picker.cjs`**, a
  standalone Electron entry (requires the seam adapter, no electron
  directly — seam test scans it), as a SYNCHRONOUS child before any session
  dir is created. Cancel/failure/crash → `die()` (exit 1), no half-made
  session (validate-then-create discipline holds).
- **`src/chrome/picker.html`** — self-contained page (held.html idiom):
  configured labels as cards, "(no scope — triage)" card, free-text for a
  new label, Esc cancels. Scope list arrives via loadFile `query` object
  (NOT a raw `search` string — a leading '?' breaks the file URL silently;
  found live: window never showed, ready-to-show never fired).
- **Config = `~/.config/terrarium/scopes.json`** `{"scopes": […labels…]}` —
  pure module **`src/scopes.cjs`** (keymap.cjs doctrine: XDG paths,
  never throws, warnings on junk). `terrarium scopes` renders the effective
  list + path. Seeded 2026-11-30 with the six live Core Scope labels
  (Personal/Household/Finances/NS/NYJC/Private) minus Triage/Untrusted
  (the no-scope card is its picker representation).
- **`TERRARIUM_PICKER_BIN`** env overrides the electron binary for the
  picker spawn — the test hook (picker-stub.cjs) that keeps the six new
  lifecycle tests headless. `did-fail-load` → stderr + exit 2 (loud: the
  CLI surfaces picker stderr on a bad exit; a page that never loads must
  never hide forever).
- **Loud-failure ruling kept**: ungranted-but-resolved scope fails the
  drain loudly (operator wants to find out during testing). NOTE: as of
  2026-11-30 the `sessions-daemon` trigger key holds NO scope grants, so
  ANY scoped drain fails loudly until grants are provisioned — expected
  during this testing phase.
- **Verification method worth keeping**: xdotool is blind to these windows
  (packaged Electron 45 = native Wayland) — drive the real picker through
  Playwright `_electron.launch({executablePath:
  '/opt/terrarium/electron/terrarium', args: [picker.cjs, …]})`; clicks
  land in the DOM, and the app.exit() mid-dispatch just rejects the
  driver's promise (catch it, assert on exit + choice file). All five
  paths verified live: card-click, triage-null, Esc-cancel, free-text,
  render.

## Session-management UI batch (2026-12-01, feat/session-pill-label — merge 4e98863)

Operator-driven session-manager design session: "we don't have a UI surface
for managing sessions." Three slices, all merged to main @ 4e98863 and
shipped as the sysadmin 0.1.0-18 package batch (installer
`bin/terrarium-018-install.sh`; shell JS only takes effect on session
restart — never restart live sessions casually):

- **`manifest.label` / live rename** — the session `name` is immutable
  (directory, profile path, Core natural key); the human label is a
  mutable display field. `src/session-meta.cjs` (pure module) centralizes
  `normalizeLabel`, window-title formatting
  (`<Tab> — <Label> [<Scope>] · Terrarium`), pill text/tooltip, scope-dot
  palette, and the native menu template. CLI: `label <name> [TEXT|--clear]`
  (refuses while open — the shell owns the manifest), `begin --label`,
  `list` shows scope/keep/label. In-window: Session Pill → native
  `Menu.popup()` → Rename swaps the omnibox slot into an inline input
  (the grab-note 76px-chrome pattern; Enter saves live via
  `rename_session` IPC with atomic manifest write + `session_labeled`
  event). Root-repo parity: importer `_session_upsert` publishes
  `manifest.label || name` as the Session entity's label/title (natural
  key untouched).
- **Session Pill** (`#session-pill` replaces the inert `#dg` badge) —
  scope color dot + `scope · label` text + keep shield + caret; click →
  native menu (info header, Rename, Keep checkbox, Copy session ID,
  Load/Switch session, New session, New scoped session, Close session).
  Electron gotcha found live: `&` in a menu label is a MNEMONIC marker —
  "Dehydrate & close" rendered "Dehydrate  close" (plain "Close session"
  now; unit test guards against unescaped `&`).
- **Standalone Session Manager** — `terrarium sessions` (alias `pick`),
  taskbar desktop action **"Load Session"**, Ctrl+Shift+O
  (`switch_session` keymap action), Session Pill menu entry.
  `src/sessions-picker.cjs` + `src/sessions-catalog.cjs` (pure scanner:
  stale-open PID reconciliation, dehydrated+culled tab previews,
  Open→Parked→Culled recency sort, multi-token search across
  label/scope/ID/saved tab titles+URLs). UI: inline Rename/Keep, Close on
  open sessions, guarded Cull that surfaces the CLI refusal with an
  explicit Force-cull confirm. + New / + Scoped launch `begin` detached.
- **Picker class split** — ALL standalone picker windows spawn with
  `--class=terrarium-picker` (scope picker AND session manager): KWin
  rules targeting `wmclass=terrarium` (the minimize-on-birth belt) must
  never hide interactive dialogs. The scope picker also gained an optional
  **"Session label"** field (choice payload `{scope, label}`; blank label
  keeps 1-click cards unchanged).
- **Vocabulary ruling (operator, 12-01)**: a null session scope is
  **"Unscoped"** (follows scope policy at record time) — NOT "triage"
  (which is its own Core scope); picker card now reads "Unscoped /
  follows scope policy". Stale `"Private"` entry removed from the live
  `scopes.json` (renamed to Personal 2026-11-19 with a clean break).
- **ELECTRON_RUN_AS_NODE spawn-death gotcha (fixed 8d2a0c0, ships
  0.1.0-19; found live on the manager's first card click
  post-0.1.0-18)**: every in-app CLI spawn (Session Manager
  open/New/Scoped, Session Pill New/Load session, Ctrl+N) launches the
  CLI via the electron binary as plain node (`ELECTRON_RUN_AS_NODE=1`);
  the CLI then spawned the GUI electron **inheriting the flag** → child
  booted as plain node, tried to execute the app DIRECTORY as a script,
  died instantly-silently (stdio: 'ignore' — no argv-log line, manifest
  never flipped). Taskbar actions and terminal `terrarium` calls were
  unaffected (plain-node wrapper, clean env). Fix: `electronGuiEnv()`
  strips the flag at all three GUI spawn sites;
  `test/electron-env.test.mjs` pins the contract source-scan style.
  Diagnostic signature worth remembering: spawn claims success (pid
  printed) but no argv-log line + manifest unchanged = env-inheritance
  death, not a session bug.

## Session lifecycle slice (2026-11-29 late, feat/session-lifecycle)

Session-per-task management, operator-requested ("terrarium: session
management" — begin / link-to-task / dehydrate / rehydrate / cull).
Companion slices landed the same day: memogarden-client `feat/link-verbs`
(`memogarden link/unlink` + `query --op query_relation`) and root repo
`feat/session-scope-drain` (importer stamps manifest.scope on drained
facts via SG-7 provider-wins; entity stays null-scoped, data.scope/task
as config attributes).

- **`terrarium begin`** (--name/--url/--task/--scope/--no-open): create +
  open, auto-name `s-<UTC YYYYMMDDHHMMSS>` (-2 suffix on same-second
  collision), stdout = PURE JSON summary with the natural key (human
  progress on stderr — quiet-mode flags on create/open). Task uid parsed
  from a tada URL or bare uuid, lowercased. Validates BEFORE create (a
  bad task ref leaves no dir). parseFlags is hardened: per-verb value-flag
  whitelist (unknown flags die — a typo'd --nme can't silently auto-name)
  and starved value flags die (`begin --task` at end of argv). Gotcha: the
  generic dispatch fills the verb's `name` slot with the first token, so
  flag-led verbs re-parse `[name, ...rest]`.
- **`terrarium scope`** setter (set/show/--clear): refuses while open —
  the shell owns the manifest; single-writer posture. Scope semantics live
  in the drain (root repo), not here.
- **`dehydrate`/`rehydrate`** = exact aliases of close/open (one lifecycle,
  two words). Close WAS dehydration all along (tabs serialized with
  entries+index, caches purged, state='dehydrated').
- **`terrarium cull`** (+ `--expired <days>` sweep): destroys profile/
  downloads/screenshots/events.jsonl, keeps a FLAT tab list ({url,title}
  per tab, active entry only), state='culled' (last_opened_at/
  last_closed_at preserved). Guards: refuses open, refuses undrained
  downloads, refuses events.jsonl younger than ~2h (the drain window —
  the file is probe-drained in full each run, so recency is the honest
  local proxy for undrained lines; --force overrides all), sweep skips
  what it can't date (last_closed_at) and notes skips without dying
  mid-sweep.
- **tabs.cjs flat restore**: a restore shape with `url` but no `entries`
  navigates fresh (culled sessions rehydrate as URL-list tabs).
- **Desktop action**: `terrarium.desktop` gains `Actions=new-session;` →
  taskmanager context menu shows **Begin New Session**. Plasma's own
  "Open New Window" (upstream-renamed "Start New Instance", 5.24) cannot
  be renamed from our side — for Terrarium it means open/focus default.
  kbuildsycoca6 after desktop-file changes.
- **items.cjs parity**: entity proposal carries data.scope + data.task —
  matches the importer's _session_upsert (drain overwrites with identical
  shape).
- Tests: `shell/test/lifecycle.test.mjs` (16 — spawn-based, begin uses
  --no-open so no electron). Suite 46 js + 38 py green from the worktree
  (js needs the worktree's node_modules; py: PYTHONPATH=<wt> api venv
  pytest from the worktree ROOT — the daemon parity test resolves
  ./shell relative to cwd).
- Manifest schema: root schemas/sessions.yaml documents scope/task/
  culled_at + state enum gains 'culled'.

## Where things stand

- `memogarden-sessions` **main @ 29ae598**; worktree
  `~/memogarden/wt/memogarden/sessions-spike` on `feat/session-lifecycle`
  (== main), awt-registered (`session=sessions-host`), daemon stopped.
- Both live sessions (`dbs`, `uob`) **dehydrated** in the DEFAULT root
  (`~/.local/share/memogarden/sessions/`), daemon stopped. The `uob/downloads/`
  dir holds the first real Exhibit-A artifact:
  `PERSONAL CREDIT CARD STATEMENT_Nov 2026.pdf` (8 pages, verified).
- Schema: `schemas/sessions.yaml` committed in the root repo (two-layer model;
  verb surface + resolved/remaining gaps).

## Terrarium — field-review follow-up slice (2026-11-29 evening, main @ 48e17ee): held-state + dispatch coverage + client truths

First coop-session field review (~/sysinfo/incidents/
2026-11-29-terrarium-first-coop-session-review.md) triaged into
**ISSUES.md** (new in-repo tracker — repo has no remote) and implemented in
6 commits. One rebuild+restart (operator instruction): package
**terrarium-sessions 0.1.0-2 INSTALLED 2026-11-29 ~21:20 +08** (pkgrel bump
in ~/sysinfo/aur/terrarium-sessions; operator-authorized FIDO sudo;
gotcha: a SIGPIPE'd pacman leaves a stale /var/lib/pacman/db.lck — rm it
and batch install in ONE sudo bash), `default` session restarted onto it,
and the **full verb re-test PASSED 8/8 on the installed binary** (blocking
request_tab, navigate, press_key printable+Enter, set_files, snapshot
selection state, release). The bridge daemon runs from the PRIMARY repo
(NOT the worktree — daemon lives at main now; launch: api venv python,
nohup, log ~/.local/state/terrarium/bridge-daemon.log).

Landed:
- **Grant→agent notification** (F4/O2): `request_tab` BLOCKS until the
  grant lands (daemon-side CLI grant OR tab-UI control_changed);
  commandeer-overtake/tab-close/bridge-loss reject the waiter; timeout
  leaves the request PENDING. wait=0 = legacy non-blocking (CLI pins it).
  LIVE-VERIFIED (blocked 3.01s → resolved granted_by=operator). **Latent
  cold-daemon bug found by the new tests**: handle() transitions the
  arbiter BEFORE the control verb, and first-ever ensure() wiped the
  arbiter — grants refused with "requires pending (state=operator)".
  Masked live because tabs/snapshot always warmed the connection. Wipe now
  fires on REconnect only.
- **Input fencing + held banner** (O3): transparent shield WebContentsView
  stacked above the ACTIVE agent-held tab (`shell/src/chrome/held.html`,
  created via adapter `view.createShield`) — pointer/scroll inert, shield
  holds focus so physical keys land there (agent dispatch unaffected:
  per-webContents APIs), banner shows the agent's request reason (now kept
  through grant in setControl). Tab strip NOT fenced — commandeer stays
  one click away. Smoke-verified end-to-end.
- **Dispatch coverage** (F1/F3/F2): gated `navigate` (in-place loadURL),
  `press_key` (sendInputEvent; printable = `char` event (no keydown!),
  special keys = real keyDown/keyUp; optional focus-then-type target),
  `set_files` (webContents.debugger CDP: Runtime.evaluate → **DOM.getDocument
  init is load-bearing** → DOM.requestNode → DOM.setFileInputFiles;
  Chromium fires input/change natively; fails honestly on DevTools
  conflict). All smoke-verified incl. refusal paths.
- **Client truths** (F5/F8/F7): fill via NATIVE value setter (React
  tracker commits; smoke has a revert-loop canary), snapshot carries
  checked/pressed/selected/disabled (+ labels before values in the name
  chain — checkbox .value is "on"), bridge_agent CLI prints FULL JSON /
  `--out FILE` (old [:4000] slice cut mid-JSON). --out LIVE-VERIFIED.
- **Skill**: new Protocols section (claim→operator works→grant; re-verify
  after fills on AI-managed fields), never-dispatch-unheld in The one
  rule, content form-value blindspot warning.

New issue filed: **ISSUES #4 URL-drop** — second-instance forward accepts
only https?:// (file:// silently dropped, found live); cold start drops
data: (no ://). Same family as the review's cold-start URL-drop note.

Tests: 38 python (incl. 6 new waiter tests) + 30 JS + smoke (fence +
dispatch + F5/F8 canaries), all green at 48e17ee. Re-test the whole flow
after the 0.1.0-2 install + session restart (review's open item).

## Agent skill (2026-11-29, main @ 327c44f)

`shell/skill/terrarium/SKILL.md` = the agent-facing template (prereqs, the
one rule, verb table gated/ungated, etiquette, limitations, custody
awareness). Source of truth in the repo; harnesses install by SYMLINK
(ZCode: `~/.zcode/skills/terrarium` + `~/.agents/skills/terrarium` → repo
path — always current, zero sync); packaged copy at
`/usr/lib/terrarium/skill/terrarium/SKILL.md`; `terrarium skill` prints the
path. STANDING RULE: skill content changes land in the repo — symlinked
harnesses pick them up automatically; only COPY-based harnesses need re-sync.

## Window icon (2026-11-29, main @ 6feb804)

KDE SSD title bar + alt-tab read the WINDOW ICON HINT (not the desktop
file) — BrowserWindow `icon` set to bundled
`packaging/icons/terrarium-256.png` (hicolor fallback). Hicolor PNG sizes
16–256 generated from terrarium.svg (rsvg-convert; committed derived
artifacts so makepkg needs no icon tooling). Regenerate: `for s in 16 24 32
48 64 128 256; do rsvg-convert -w $s -h $s packaging/terrarium.svg -o
packaging/icons/terrarium-$s.png; done`.

## Terrarium — slice 3a UI surface (2026-11-28, main @ 34b08cc): grant/commandeer IN the tab strip

Operator control lives in the tab UI now: pending tabs show ✓ (one click
grants) + hover tooltip with the agent's request reason; agent-held tabs
show ⬅ which swaps the omnibox into an amber reason input (Enter/Esc —
sandboxed renderers have no prompt(), and anything below the 76px chrome
header renders UNDER the page's WebContentsView overlay — the omnibox slot
is the right home). Agents pass reasons on request_tab. Architecture:
operator-initiated control applies SHELL-side (state authority + single
custody writer) and broadcasts control_changed; the daemon arbiter mirrors
from it (_handle_event) — no split-brain. Verified live end-to-end: facts
carry both reasons; post-commandeer agent dispatch refused.

## Terrarium — slice 3a (2026-11-28, main @ a44ce7f): control plane LIVE

The agent control plane is live: `bridge_daemon.py` (daemon.sock + Arbiter,
repo-resident — run `python3 -m memogarden_sessions.bridge_daemon` from the
worktree; daemon restart costs NOTHING, it owns no browser handles) +
shell bridge (`shell/src/bridge.cjs`, per-session 0600 unix socket) +
`bridge_agent.py` (agent verbs: request/snapshot/fill/click/content/release —
NO operator verbs by construction) + CLI control verbs (tabs/request/grant/
commandeer/release/snapshot/content/fill/click). Verified live: request →
amber blink → grant → green → snapshot/fill/click → release → §12.1 facts
in events.jsonl. Timeouts: per-verb (10s default) at daemon AND shell;
late replies never poison the connection. Daemon connect resets the shell
control mirror. Slice-3b queue: ghost-tab guard (requests against stale ids
must be refused — agent must re-list tabs after restore), agent withdraw
(pending→operator), trusted typing (M3 gate),
MCP adapter, downloads→Core, renderer-gone handling. (Soft lock REMOVED
from the queue 11-29: delivered by the field-review fence — a transparent
shield view + focus move, not before-input-event on the page; only the
shield's own webContents uses before-input-event. First CDP attach also
exists now via set_files' webContents.debugger — the M5 CDP-snapshot
substrate is in place.)

## Terrarium — slice 1 (2026-11-28, main @ 0d61818)

The Electron session shell exists: `shell/` (Node, electron pinned 45.5.0).
Slice 1 = browser + custody + trajectory + fact-proposal output, **sans
memogarden integration**. Design: `docs/architecture-electron-shell.html`.
Run: `cd shell && node bin/terrarium.js create|open|close|list|items` —
`items` renders the Attachment/PageVisit/SessionEvent/Session-entity
proposals field-for-field in importer shapes. Tests: 17 units + PW smoke +
PW-free CLI-close test (`npm test`, `npm run smoke`).

Slice-1 findings worth knowing before integration:
- **Drain mismatch found live**: daemon `_save_download` emits `actor=`
  but `importer._fact` reads `event.downloaded_by` — every drained
  Attachment gets `downloaded_by: "unknown"`. The proposal renderer emits
  the FIXED shape (downloaded_by, actor fallback); slice 2 ratifies the
  drain-side fix.
- PW electron evaluate object-wraps a plain-string arg ([object Object]);
  pass data via env or closure-free constants, not evaluate args.
- kill(pid,0) reports zombies alive → `pidReallyAlive` (/proc state check);
  under an attached PW debug client teardown can linger AFTER before-quit
  completes → saveAndQuit ends with `app.exit(0)` (state safety is
  save-first; teardown ceremony irrelevant).
- Extensions load (1Password + Bitwarden both load; both warn on absent
  namespaces; 1P background SW crashes on webNavigation) — the M8 gate's
  early shape, pre-electron-chrome-extensions.

## Extension hosting slice (2026-12-01, feat/extension-hosting)

M8 first half SHIPPED: `electron-chrome-extensions` 4.10.0 (MIT, pinned
`^4.10.0` — license guard test enforces the ≥4.10 boundary) wired behind
the seam (`surface.cjs` `extensions.host()`, lazy-required — the lib calls
`app.isReady()` at import) in `shell/src/extensions.cjs`; the load loop
moved out of main.cjs and emits `extension_loaded` / `extension_load_failed`
events (SessionEvent lane). Tab tracking: Tabs wires `addTab`/`selectTab`/
`removeTab` (impl hooks: createTab/selectTab/removeTab map to the tab
model via `idOfWc`). Gate ⑤ smoke: `npm run smoke:extensions`
(`test/smoke.extensions.e2e.mjs`) — fixture extension at
`shell/test/fixtures/visit-marker/`; asserts registration, MV3 SW RUNNING
(`session.serviceWorkers.getAllRunning()` chrome-extension scope —
functional, not CDP targets), content-script DOM marker on a live http
page, and the visit fact still draining. unit 112 + both smokes green.

**Live gate results (scratch, harvested 1Password 8.12.46.29 +
Bitwarden 2026.11.0):**
- Registration-crash class FIXED: 1P's SW now starts and RUNS (pre-shim it
  died at registration on absent namespaces).
- **Bitwarden-class: fully functional SW context** — CDP probe into the
  running worker showed the shim's 23-API namespace (windows WITH
  WINDOW_ID_NONE/-CURRENT, webNavigation, scripting, storage, tabs, …).
- **1Password SW crash — RESOLVED generically in the shell (2026-12-01,
  `4aa6953`; full technical reference in
  [`docs/extension-browser-namespace.md`](docs/extension-browser-namespace.md)).**
  The earlier "module-SW preload gap" diagnosis was wrong: Electron 45's SW
  preload *always* ran on 1Password's MV3 module worker and populated all 23
  namespaces on `globalThis.chrome` (`chrome.windows.WINDOW_ID_NONE === -1`).
  The actual root cause was Chromium 148+/Electron 42+'s native
  `globalThis.browser` namespace
  (`NativeExtensionBindingsSystem::UpdateBindingsForContext`, graduated
  unconditionally in Chromium 152+/Electron 44–45), which is a separate
  object (`browser !== chrome`) carrying only Electron's 14 native APIs.
  `electron-chrome-extensions@4.10.0` only patches `chrome`, never
  `browser` (upstream `samuelmaddock/electron-browser-shell#189`, PR
  `#190`; `nuphos/nuphos#1637`+`#1638`). 1Password's `self.browser ||
  (self.browser = PQ())` saw native `browser` present, skipped
  `webextension-polyfill`, and crashed on `browser.windows.WINDOW_ID_NONE`
  (`background.js:88:546755`).
  - **Fix (shell-side, generic for all extensions — NO 1P harvest patch
    needed):** `shell/src/adapter/extension-browser-ns.preload.cjs`
    registered via `surface.extensions.host()` right after
    `ElectronChromeExtensions` (both `frame` and `service-worker`, scoped
    to `chrome-extension://*/*`) aliases `globalThis.browser` to the
    patched `globalThis.chrome` (idempotent no-op once upstream PR `#190`
    lands). Also wired `Extensions.{addTab,selectTab,removeTab}` forwarding
    with re-entrancy guards so `ExtensionStore` tracks the shell's window
    and tabs (fixing `windows.getCurrent() -> null`).
  - **Verification:** unit 117/117 + `smoke:extensions` (adds MV3 module
    regression fixture `shell/test/fixtures/browser-ns-module/`) + main
    `smoke` green; **3/3 consecutive fresh-session determinism gate**
    against stock unpatched 1Password 8.12.46.29 + Bitwarden 2026.11.0
    showed zero 1Password errors, both SWs alive in `getAllRunning()`, and
    1P `popup/index.html` reading `browser.windows.WINDOW_ID_NONE === -1`
    and `browser.windows.getCurrent() -> { id, type: "normal" }`.
  - **Upstream watchlist for later M8 slices:** `electron-browser-shell#181`
    (`chrome.runtime` identity replacement) and `#185` (nested
    `chrome-extension://` iframes inside HTTPS pages — relevant when
    testing inline autofill). Toolbar/popup (`chrome.action`) + `commands`
    slice next.

## Extension toolbar + commands slice (2026-12-08, feat/extension-toolbar)

M8 slice 3 SHIPPED: the chrome UI toolbar gains `<browser-action-list id="ext-actions">`
(one icon per extension declaring `action`; click opens the extension's
action popup — 1Password's vault UI — anchored under the icon), the hidden
menu gains manifest-declared extension commands, and popup opens emit
`extension_popup_opened` (SessionEvent lane, `actor: operator`, popup URL
folded in once `whenReady` resolves).

- **crx:// icons across sessions:** the chrome UI runs on the DEFAULT
  session while extensions live on `persist:main`. `ElectronChromeExtensions.handleCRXProtocol(displaySession)`
  (static) registers the icon protocol on the DISPLAYING session; the
  component's `partition="persist:main"` attribute tells it where the
  extensions actually live (LOAD-BEARING — the component defaults to
  `_self`, the wrong session). `surface.session.default()` accessor added
  to the seam.
- **Vendored component (re-vendor rule):** `shell/src/chrome-preload.cjs`
  carries `electron-chrome-extensions@4.10.0 dist/cjs/browser-action.js`
  verbatim (minus CJS scaffolding, `import_electron.*` aliased to the
  preload's own requires) under a marked VENDORED header — sandboxed
  preloads cannot require() non-builtin modules. When bumping the library,
  re-vendor (copy the file body, drop the export boilerplate, re-alias);
  `test/extension-toolbar.test.mjs` drift-guards the IPC surface
  (`crx-msg-remote`, `browserAction.getState/activate/update`,
  `crx://extension-icon/`) and the provenance version string.
- **Custom-element registry (per-JS-world):** the vendored code defines
  `<browser-action-list>` in the MAIN world via
  `contextBridge.executeInMainWorld`; the host element must therefore also
  be created in the main world (the preload glue runs its inserter through
  `executeInMainWorld` at DOMContentLoaded, with a `webFrame.executeJavaScript`
  fallback). An element created from the isolated world would never
  upgrade — DOM nodes are shared across worlds, so nothing else is needed.
- **No `tab` attribute sync (deviation from the original slice plan):** the
  chrome:state `activeId` is the shell's `nextId` counter, while the
  library's tab id space is webContents ids (`store.getTabById`) — an
  attribute in the wrong id space makes every toolbar click throw
  "Unable to get active tab" in the main process. The element already
  follows the active tab via `browserAction.getState`'s `activeTabId`
  (webContents id, tracked by the existing `host.selectTab` forwarding) —
  no glue needed.
- **Toolbar anchor for keyboard dispatch:** `dispatchCommand('_execute_action')`
  reuses `host.api.browserAction.activateClick` (the exact click path —
  toggle-close + PopupView + onClicked fallback; internal API, watchlist
  #181/#185 on bump) with an anchor rect probed from the toolbar node via
  `win.webContents.executeJavaScript` (content coordinates — PopupView adds
  the window offset + titlebar itself), falling back to the toolbar's right
  edge. Named commands ride `host.ctx.router.sendEvent(extensionId,
  'commands.onCommand', name)` — the library only PARSES commands
  (index.js:2202-2238, drops suggested_key), so the host must dispatch.
  Failures emit `extension_command_failed`.
- **Commands design:** manifest `suggested_key.default` ONLY (pure parsing
  in `src/extension-commands.cjs`, units pin it) — no rebinding UI. Items
  append to the hidden menu (`{label, accelerator, click}`; labels are
  &-free per the native-menu mnemonic rule) and rebuild once extension
  loads settle (`extensions.onLoaded` hook; the load loop stays
  fire-and-forget). Chromium's Ctrl+Shift+X/L forms are valid Electron
  accelerators; conflicts with the shell keymap would surface as Electron
  accelerator warnings.
- **Platform finding (Electron 45.5, live probe 2026-12-08, worktree
  build):** extension SERVICE-WORKER preloads DO evaluate — 1Password +
  Bitwarden SWs both run on the stock harvest, and 1P's module-scope
  `browser.windows.WINDOW_ID_NONE` read can only survive if the browser-ns
  shim landed (its throw-guard fixture remains the shim's regression
  tripwire; an earlier "SW preload lane ineffective" claim here was WRONG —
  its evidence channel, SW console.warn, is invisible per the cheatsheet).
  What is lost is SW→library ROUTING at the engine layer: SW-side
  `chrome.action` calls (setIcon/setBadgeText) never reach the library's
  actionMap (actionMap shows `iconModified: null`, icons = manifest only),
  and `chrome.commands` is undefined in SWs; FRAME contexts (extension
  pages/popup) route fine — the smoke fixture's badge set from the popup
  frame paints the toolbar. Consequences for 1Password: toolbar icon =
  manifest logo (paints via crx://), popup works, inline autofill
  unaffected, `_execute_action` works; SW-listener commands (`lock`) and
  runtime icon/badge updates dead-letter (engine-level — watch upstream
  samuelmaddock/electron-browser-shell#181/#185).
- **webRequest declaration wedges the session on E45 (observed 2026-12-08,
  mechanism unresolved):** an extension merely DECLARING `webRequest` +
  `<all_urls>` host_permissions (even with zero shell-side listeners, even
  with its SW alive and idle) wedged the session for everyone else in the
  3-fixture smoke — other extensions' content scripts never injected and
  page loads stalled/app-death under repeated probes; invisible with 2
  fixtures, and production's 2-extension harvest (1P + Bitwarden) has
  never shown it. Engine-level E45 webRequest class (the
  WebRequestProxyingURLLoaderFactory engages for the session while the
  SW-side channel is lost per the finding above). `browser-ns-module`
  shed its `webRequest` permission + `host_permissions` accordingly — the
  E45 webRequest ban now extends from *shell listeners* (regression test)
  to *any loaded extension declaring it* (do not reintroduce a webRequest
  fixture; revisit if upstream fixes SW routing).
- **Popup visibility fix (2026-12-08, smoke-asserted):** library 4.10.0's
  PopupView has exactly ONE show() trigger — the `preferred-size-changed`
  event; `load()`'s `usingPreferredSize` branch (the ONLY branch on
  Electron ≥ 12) never shows, so a popup whose page never reports
  preferred size (1Password's loading shell — live probe: `isVisible()
  false` even seconds after click) stays hidden forever and the operator's
  click maps nothing. No upstream fix exists (4.10.0 is the newest
  release, 2026-10-25; no matching issues/PRs on the shell repo). App-side
  fix in `extensions.cjs`: the popup-created hook's `ensureVisible` maps
  the window ~150ms after `whenReady` (or on the hung-load fallback) if
  the library hasn't; `smoke:ext-toolbar` asserts `isVisible()` becomes
  true — the invisible-popup class must never silently return. (Superseded
  for the normal path by the Wayland popup-anchor overlay below —
  `ensureVisible` remains the fallback backstop when no overlay can be
  built.)
- **Wayland popup-anchor OVERLAY (2026-12-08, fix/popup-anchor,
  smoke-asserted):** the detached PopupView can never be positioned on
  Wayland — clients cannot move windows, PRE- or POST-map (probe: frameless
  `show:false` window, setBounds(1400,500) pre-map → show → compositor
  configured (16,10), KWin cascade default; production popup landed
  dx=-875 from its icon; unlocked-vault popups got the right SIZE —
  preferred-size resize works — at the wrong POSITION). So
  `browser-action-popup-created` now REPLACES the library window with an
  in-window WebContentsView overlay: same URL via `getPopupUrl`, same
  session (persist:main — crx frame preloads ride; the smoke's data-pong
  assertion proves chrome.runtime messaging works IN the overlay),
  anchored right-aligned under the icon in window-content coordinates
  (library updatePosition math minus the window offset), size clamped
  (380×600 default; min 200×150-class, max window-fit — never the 25×25
  preferred-size-less blip), position clamped into the content area.
  Closes: icon re-click (toggle), tab switch (`selectTab` — every
  activation flows through it), overlay webContents blur (clicking the
  page), Esc (before-input-event). Overlay impossible → the library
  window remains as fallback (ensureVisible maps it). Watch on bump: the
  hook consumes `popup.anchorRect` + `getPopupUrl` (internal-ish API
  surface, index.js:525/620).
- **Installed-binary boot flake (observed ONCE, 2026-12-08):** one boot
  timed out with a Bitwarden SW crash in stderr (`chrome.webNavigation
  .onCommitted` undefined, registration status 15) — the browser-ns shim
  not landing in that SW. Follow-up gate: 3/3 direct-spawn installed-binary
  boots clean (both SWs loaded, stderr free of crash signatures), so this
  is a one-off race class, not a registration-order bug. Signature to
  watch: `webNavigation.onCommitted` undefined / status 15 on boot; if it
  recurs, the fix shape is registering SW preloads as the FIRST act of
  `extensions.host()`. (Probing note: playwright cannot drive the packaged
  binary at all — `--inspect`/`--remote-debugging-port` are in the
  NODE_OPTIONs-restricted class for packaged apps (node_bindings.cc:505);
  gate installed-binary boots via direct spawn + stderr/events.)
- **Popup↔SW messaging VERDICT (2026-12-08, smoke-asserted):** **works**.
  The action-popup fixture round-trips `chrome.runtime.sendMessage`
  (popup frame) → SW `onMessage` → response (`data-pong="ok"`); the lane
  is Electron's NATIVE runtime messaging (the library never wraps
  sendMessage — its runtime factory only adds connectNative/openOptions
  around the native base). Consequence: 1Password's eternal `loadingConfig`
  spinner is 1P-side state/config in standalone harvest (desktop-app
  tethering / account fetch), NOT a shell messaging gap — the lane its
  vault bootstrap needs functions; post-sign-in behavior is plausible and
  gates on the operator's sign-in lookover.
- **Remaining gaps & living API inventory (`memogarden-sessions#32`,
  audited 2026-12-08 — further M8 slices deferred for now):**
  [`memogarden/memogarden-sessions#32`](https://github.com/memogarden/memogarden-sessions/issues/32)
  tracks the full method/event-level inventory across Electron 45.5,
  `electron-chrome-extensions@4.10.0`, and Terrarium's shell. Key gaps:
  no page context-menu handler (`extensions.getContextMenuItems` unwired);
  `createWindow`/`removeWindow`/`assignTabDetails`/`requestPermissions`
  omitted (`windows.create` throws, `permissions.request` auto-grants);
  `chrome.action.enable/disable`, `chrome.downloads`, `chrome.privacy`,
  `chrome.topSites` are no-op stubs; `setIcon({ imageData })` is warned
  and stripped in MV3 (1P unaffected — uses paths); `ExtensionEvent`
  `hasListener`/`hasListeners` throw; MV3 namespaces `sidePanel`,
  `offscreen`, `identity`, `userScripts`, `bookmarks`, `history`,
  `tabGroups`, `omnibox` are absent; commands read `suggested_key.default`
  only with no rebinding UI. **Terrarium-specific challenges** tracked in
  `#32`: per-session isolated `userData` (`chrome.storage.local` +
  aliased `sync` do not carry across sessions; tabs/windows are
  single-session); global `~/.local/share/memogarden/extensions/` loads
  into `--mg-background` sessions too; fixed `380×600` Wayland overlay
  + blur-close + missing `setWindowOpenHandler` on the overlay view;
  `promoteOnscreen()` rotates `tabId`s; and `custody`/fencing/single-client
  CDP contention. *Correction to 12-01 nativeMessaging note:*
  `electron-chrome-extensions@4.10.0` does ship a JS `NativeMessagingHost`
  (`index.js:1780-1998`), though untested/fragile over SW IPC (UTF-8
  byte-length bug at `index.js:1938`) and 1Password desktop tethering
  still fails caller binary verification.
- **Verification:** unit 163/163 (adds `test/extension-toolbar.test.mjs`:
  parseManifestCommands, &-guard, vendored-block drift guard, seam scans —
  `handleCRXProtocol` present, no `registerSchemesAsPrivileged`, webRequest
  ban extended to all src/*.cjs) + `npm run smoke` + `npm run smoke:extensions`
  + `npm run smoke:ext-toolbar` (toolbar insertion position, partition
  attribute, click→popup OVERLAY (no detached window, icon-anchored
  clamped bounds — the positioning-class regression guard),
  popup↔SW messaging pong verdict over the overlay, popup-frame runtime
  badge '3' painted through the `browserAction.update` push loop,
  icon-toggle close, `dispatchCommand`→re-open, Esc close,
  `extension_popup_opened` event). Fixture:
  `shell/test/fixtures/action-popup/` (MV3, action+default_popup+commands,
  badge set from the popup frame — see platform finding above).

## webNavigation-shape visit enrichment (2026-12-01, feat/nav-lifecycle-enrichment)

The shell's trajectory stream now folds webNavigation-shape context into
`page_visited` events (`tabs.cjs`, statics plain-node tested in
`test/visit-enrichment.test.mjs`; drain side rides the
`sessions-visit-enrichment-drain` branch of the root repo's
`sessions-importer`):

- `in_page` — SPA transition (`did-navigate-in-page`); was already emitted,
  now actually drained into PageVisit data (was dropped at the drain).
- `dom_ready_ms` — ms from nav commit to `dom-ready` (absent when not
  observed: restores, in-page transitions).
- `frame_hosts` / `frame_hosts_total` — distinct **cross-origin** subframe
  hosts the visit pulled in (list capped at 24, total truthful). Same-origin
  frames are app chrome, not trajectory; opaque/non-http frames skipped.
  **OOPIF gotcha (found live in the first scratch check)**: cross-origin
  iframes are out-of-process — their navigations NEVER reach the tab's
  `did-frame-navigate`. The subframe lane is therefore the session-level
  `webRequest.onBeforeRequest` filtered to `resourceType === 'subFrame'`,
  routed to tabs via a `webContents.id → tab` map (`wcToTab`). Visit
  emission waits `FRAME_SETTLE_MS` (1s) past the first resolve
  trigger (title / stop-loading both often fire BEFORE subframe
  navigations start) so the frame window means something; later-straggler
  frames are still discarded (documented undercount — attribution would be
  a guess).
- `load_failed` events now also fire for in-session main-frame failures
  (`did-fail-load`; ERR_ABORTED/-3 filtered — superseded navigations are
  browsing, not failure) and have a SINGLE source: the three
  loadURL-rejection emitters were folded into the `onFail` wiring (every
  failure previously double-emitted once did-fail-load was wired). Failed
  navigations are SessionEvents, never PageVisits (no commit = no visit).
- **Navigation provenance**: the visit/load `actor` is no longer hardcoded
  `'operator'` — agent `navigate`/`new_tab`-with-url stash the actor on the
  tab; the triggered navigation (commit OR failure — the stash survives a
  failed commit) records it, one-shot. Operator omnibox path untouched at
  `navigate()`.

## What exists (all merged)

| Layer | What | Where |
|---|---|---|
| Spike (reference, frozen) | co-control feel iterations | `spike/` |
| Lifecycle v0 | create/open/close/list; custody manifest; SIGTERM close + cache purge; stale recovery | `memogarden_sessions/store.py`, `runtime.py`, `cli.py` |
| Daemon v0 | asyncio unix-socket (`<root>/daemon.sock`), governed sessions, autospawn, toast-commandeer polling, SIGTERM = graceful shutdown | `daemon.py` |
| Co-control | per-tab arbiter + fact-shaped JSONL (`events.jsonl`), tab-strip signaling extension, soft-lock pane + in-browser Commandeer | `arbiter.py`, `extension/`, `governed.py` |
| Agent verbs | navigate/fill/click/paste/type_clipboard (gated) + content/elements/inspect_listeners/snapshot/wait_for/downloads/tabs/new_tab/close_tab/screenshot (ungated) | `governed.py`, `agent_client.py` |
| Extensions | CDN CRX fetch (store refuses unbranded chromium) + per-session `extra_extensions` | `fetch_extensions.py` (scenarios/), store/runtime/governed |
| Scenarios | exhibit_a (mock-bank handover), real_bank (DBS/UOB runbook), uob_statement, verb smoke pattern | `scenarios/` |

## Live findings from the real-bank run (all encoded in code comments; do not rediscover)

1. **Navigation discipline**: `page.goto` of an authed SPA deep-link TRIPPED
   UOB's session-integrity defense and logged the operator out. On authed
   banking sites: **in-app clicks only**; `navigate` for entry/public URLs.
   Navigation policy = open design question (RFC-013 §12.6).
2. **Keystroke-buffer auth** (UOB): the password element has only an
   `invalid` listener; the DOCUMENT tracks keydown/keyup/paste/change — the
   app reads a keystroke buffer, not the DOM value. `type_clipboard` feeds
   TRUSTED keystrokes (isTrusted=true, 45ms) from daemon memory; the secret
   never reaches the agent (char count only).
3. **Chromium drops trusted input to background tabs** → `bring_to_front()`
   before ALL trusted dispatch (typing, paste). Silent failure otherwise.
4. **Chromium crash-classifies every programmatic close** (SIGTERM, CDP
   Browser.close, context.close). Restore works from the recovery path via
   `--restore-last-session` + hidden crash bubble. Close path = SIGTERM to
   the MAIN browser process (cmdline has the profile dir AND no `--type=`).
5. **Restored tabs never fire Playwright "page" events** (created before the
   subscription) — `launch()` adopts ALL pre-existing pages.
6. **Web Store refuses inline installs on unbranded chromium** — extensions
   come from Google's update2 CDN as CRX3 (header + zip) via
   `scenarios/fetch_extensions.py`. Harvested: 1Password 8.12.44.33,
   Bitwarden 2026.10.2 in `~/.local/share/memogarden/extensions/`.
7. **Clipboard is gated twice** (1Password ~90s auto-clear; Plasma/Wayland
   grants only to focused receivers) — hence type-from-daemon-memory, and
   the designed-but-unused `type_file` fallback (printf secret > /tmp file).
8. DBS digibank is an SPA whose login widget is an embedded component —
   invisible to main-frame `content` reads. The snapshot verb (all frames)
   is the answer; verify it on DBS next session.

## Spike mechanics (parked from RFC-013 §12 — 2026-11-28 doc-layering split)

The RFC keeps the design kernel (§12: vocabulary, tab-strip-only ruling,
soft-lock invariant, dispatch-path principle, base-browser constraint);
the how-to lives here.

### Signaling (companion extension, `extension/`)

- MV3 extension, `tabGroups` API: agent-held = green group **"🤖 agent"**,
  pending request = blinking yellow **"🤖 request"** (550 ms
  `tabGroups.update` color toggle — the blink also keeps the MV3 service
  worker alive), operator-held = ungrouped/undecorated.
- Daemon→extension bridge: the daemon writes
  `document.documentElement.dataset.mgControl` via CDP; the content
  script polls the shared DOM (isolated worlds do **not** share `window` —
  DOM attributes do) and wakes the service worker, which owns the
  tabGroups APIs.
- Extension-load probe must be **functional**: content.js sets
  `data-mg-bridge` on `documentElement`, and the daemon reads that via
  CDP. `context.service_workers` is a timing-sensitive blindspot — MV3
  workers may predate CDP attach and never appear in the listing (false
  negative).
- Signaling evolution (why it ended here): page badges rejected (obscured
  page visuals) → favicon dots rejected (Chrome never reverts a tab icon
  when the injected `<link rel=icon>` is removed — stale green dots
  lingered after commandeer) → tab-strip groups (works; the strip itself
  is NOT scriptable via CDP — the launch-loaded extension is the only
  composition-safe hook).
- Playwright default args include `--disable-extensions`, yet
  `--load-extension` extensions still load (the 1Password sign-in tab was
  the live proof) — do not "fix" that flag combo.
- Branded chrome-stable silently blocks `--load-extension` →
  disqualified; open builds only (RFC-013 §12.5).

### Soft lock + commandeer toast

- The transparent pane intercepts Input-domain events (the physical
  path) — so agent dispatch on locked tabs must use the Runtime path
  (direct DOM: `evaluate` set value + `el.click()`); the daemon chooses
  the dispatch path per control state (RFC-013 §12.4).
- The in-browser Commandeer button sets `window.__mg_commandeer_request`;
  the daemon polls it (a ~0.5 s loop over agent-held pages — the
  toast-commandeer polling added to `daemon.py`). The button has never
  yet been clicked live in a governed session (open item 5).

## Gotchas for the next agent

- Daemon serves the ROOT its env points at. CLI commands without
  `MEMOGARDEN_SESSIONS_ROOT` check the DEFAULT root — a stale daemon on a
  /tmp root survives a "daemon stop". Kill via `<root>/daemon.pid` +
  `find_browser_pid` SIGTERM.
- **Every daemon restart = browser restart = bank auth loss** (the daemon
  owns the CDP pipe). Batch verb changes; never restart mid-banking.
- Read verbs race navigations: use `wait_for` (or retry loops) after clicks.
- Snapshot refs die on navigation — re-snapshot after any page change.
- `agent_dispatch` returns True/False and discards inner return strings —
  surface details via events or explicit checks if a caller needs them.
- Content reads of AUTHENTICATED pages pull real account data into the
  agent transcript — ask the operator first (standing rule).

## Open items (priority order, all discussed with the operator)

1. **MCP adapter** — verbs are now stable enough to formalize; thin stdio
   server over the same daemon handlers (tool-per-verb). This makes the
   session host a native tool in ZCode agent sessions.
2. **Core document-facts wiring** — the captured UOB statement PDF is the
   first Exhibit-A artifact; wire `downloads/` captures into Core document
   facts → statement pipeline (extraction + reconciliation).
3. **Navigation policy encoding** — entry-only goto vs allowlist (§12.6).
4. **Operator UI surface** — send/grant/commandeer + the operator→agent
   "I'm done, take over" affordance (user explicitly deferred; UI + protocol).
5. **Toast-button live verification** — committed (daemon polls the pane
   flag every 0.5s) but never clicked in a live governed session.
6. Custom-shell ambition — now recorded as RFC-013 **§13 tentative
   shell-layering lens + §13.8 substrate steer** (Electron-class embedder
   first, PySide6/QtWebEngine the noted substitute; the never-fork
   guardrail survives reinterpreted as never fork the *engine*). The
   §12.2 companion extension retires in any shell.

## Commands cheat sheet

```bash
cd ~/memogarden/wt/memogarden/sessions-spike
PYTHONPATH=~/memogarden/memogarden-sessions ~/memogarden/memogarden-api/.venv/bin/python -m memogarden_sessions.cli create|open|close|list ...
PYTHONPATH=~/memogarden/memogarden-sessions ~/memogarden/memogarden-api/.venv/bin/python -m memogarden_sessions.cli open <name> --governed [url]
PYTHONPATH=~/memogarden/memogarden-sessions ~/memogarden/memogarden-api/.venv/bin/python -m memogarden_sessions.cli tabs|send|grant|commandeer|release ...
PYTHONPATH=~/memogarden/memogarden-sessions ~/memogarden/memogarden-api/.venv/bin/python -m memogarden_sessions.cli daemon start|stop
PYTHONPATH=~/memogarden/memogarden-sessions ~/memogarden/memogarden-api/.venv/bin/python -m scenarios.exhibit_a [--auto]     # mock-bank handover
PYTHONPATH=~/memogarden/memogarden-sessions ~/memogarden/memogarden-api/.venv/bin/python -m scenarios.real_bank --bank dbs|uob
PYTHONPATH=~/memogarden/memogarden-sessions ~/memogarden/memogarden-api/.venv/bin/python -m scenarios.fetch_extensions       # re-harvest updates
PYTHONPATH=<this-checkout> ~/memogarden/memogarden-api/.venv/bin/python -m pytest tests/ -q
```

Env: `MEMOGARDEN_SESSIONS_ROOT` (default `~/.local/share/memogarden/sessions/`),
`MEMOGARDEN_CHROMIUM` (default: newest pinned playwright build; branded
Chrome is disqualified — blocks --load-extension).
