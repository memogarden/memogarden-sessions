# Constant tab width + post-resize interaction guard (2026-12-28)

Spec of record for the `feat/constant-tab-width` slice. Operator report: tab
sizes unstable — they resize as tab status changes (title arrival, custody
flips, hover), shifting close buttons under a stationary cursor. Pinned via
AUQ 12-28: **96px uniform floor, no width animation**; operator addendum same
day: **disable tab interaction surfaces for a short window after a resize**.

## Problem — the current sizing model and its 6 instability sources

`.tab` CSS (shell/src/chrome/index.html) today:
`.tab { flex: 0 1 auto; max-width: 220px; min-width: 64px }` — width
tracks TITLE CONTENT (`flex-basis: auto`), redistributed proportionally when
the strip overflows. Sources:

1. Content-based basis — async title/favicon arrival resizes tabs while the
   user browses.
2. Status min-width flip 64↔96 (`.tab.active,.agent-held,.op-held,.queued-ask`)
   — activate/hold/release/ask each jump 32px; in an overflowing strip the
   flip also steals 32px from every other tab via flex-shrink.
3. Hover-grow (`.tab:not(.active):hover { min-width: 96px }`) — layout moves
   under the pointer; the × (right edge) shifts up to 32px on tab entry.
4. State mutates content basis: ⏳ prefix, 🤖/🤖?/📌 tags, 'New tab',
   favicon img+gap, ⬅/⮕/📌 ctl buttons.
5. Overflow redistribution — ONE tab's delta re-sizes ALL.
6. render() rebuilds all nodes every state push (keep — drag re-key needs it),
   so every delta lands as an immediate layout pass.

Misclick mechanics: × sits at each tab's right edge; a width change of ANY tab
shifts the × of every tab after it, including under a stationary cursor.

## Design (pinned)

**Invariant:** all tabs share ONE width `W = f(tabCount, stripWidth)` — nothing
else. It changes only when an input changes.

- `W = clamp(96, 220, floor((tabsEl.clientWidth − (n−1)·2 − 1) / n))`
  (TAB_W_MIN=96, TAB_W_MAX=220, TAB_GAP=2; the −1 is sub-pixel safety).
  `clientWidth` is content-independent (the #tabs viewport under the + button
  in #tabstrip), so there is no measure→relayout feedback loop — **and this
  is load-bearing on `#tabwrap { flex: 1 1 auto }`** (AMENDED 12-28, live
  probe: the original `flex: 0 1 auto` HUGS tab content whenever tabs fit —
  clientWidth tracked 16·96+15·2 exactly, W could never leave the 96px
  floor, the guard was unreachable, and the measure→relayout loop this slice
  kills came back; grow 1 makes the viewport the AVAILABLE strip width,
  Chrome's fill-to-max model; overflow still shrinks it, min-width 0 stays).
- Applied via a `--tab-w` custom property on #tabs; CSS:
  `.tab { width: var(--tab-w, 96px); flex: 0 0 var(--tab-w, 96px); }` (the
  96px fallback covers first paint, before the first state push sets the var)
  — min-width/max-width/flex-basis:auto rules and BOTH state min-width rules
  are deleted.
- The title span (flex:1 + ellipsis) absorbs overflow; custody state changes
  reflow only the tab's INSIDE (title ellipsizes harder while ⬅/⮕/📌 show) —
  outer bounds frozen.
- **Recompute triggers — the complete list:** tab create/close (immediate,
  via render's memo on (n, clientWidth)); window resize (debounced 150ms).
  NOTHING else: active change, custody flips, loading, titles, favicons never
  touch W. Memo shape `{n, avail}` string key; W change engages the guard,
  same-W recompute does not.
- Past the 96 floor the existing scroll strip takes over (wheel conversion +
  edge fades, 0.1.0-30). Reveal-on-switch and drag reorder untouched.
- **No animation** (pinned): width snaps on the recompute events.

## Post-resize interaction guard (operator addendum)

A width change moves tab bounds; a click already in flight or aimed from
muscle memory can land on the wrong target. For RESIZE_GUARD_MS after any W
change:

- `#tabs` carries a `resize-guard` class → CSS
  `#tabs.resize-guard .tab { pointer-events: none; }`. All tab interaction
  surfaces are dead: activation click, ×, ⬅ grab, ⮕ release, 📌 pin (reveal +
  click), drag engagement (pointerdown target falls to #tabs,
  `closest('.tab')` = null). Keyboard accelerators (tab switching, new/close
  via keymap) are NOT affected — main-process, not pointer. The `+` newtab
  button is NOT guarded (not a tab surface; creating a tab is recoverable,
  × is the destructive one).
- Engaged ONLY on an actual W change (never on same-W recomputes or state
  pushes) — **and never on the FIRST application** (AMENDED 12-28, live find
  via smoke:tab-reorder: at boot there is no settled layout the user could
  have aimed at, and the naive boot guard ate a fast post-launch drag;
  `tabW` starts null, the first application sets the var without the
  guard). Continuous resize restarts the timer per W change — the strip is
  click-dead while bounds move and for the window after the LAST move.
- **RESIZE_GUARD_MS = 500** (rationale: visual-reaction latency ~200-250ms +
  in-flight click completion ~150-250ms; long enough to cover aim+click after
  the shift, short enough to never read as lag).

## Implementation plan

- `shell/src/chrome/index.html`: delete the two state min-width rules + the
  hover-grow rule; `.tab` becomes `width: var(--tab-w); flex: 0 0 var(--tab-w)`;
  add the guard rule with a comment; update the stale pin-reveal comment (no
  longer grows).
- `shell/src/chrome/renderer.js`: new top-level block (after the fades
  section, before the drag section): TAB_W_MIN/TAB_W_MAX/TAB_GAP/
  RESIZE_GUARD_MS constants, `computeTabWidth(n, avail)` pure helper,
  `applyTabWidth()` (memo `{n,avail}` → set `--tab-w` + engage guard on W
  change), `engageResizeGuard()` (class toggle + timer, restart-safe), call
  `applyTabWidth()` at the TOP of render(); replace the bare resize listener
  with a 150ms-debounced one that also calls `applyTabWidth()` + `updateFades()`
  (wheel handler, reveal-on-switch, drag code untouched).
- `shell/test/tabstrip.test.mjs`: rewrite the two obsolete pins —
  'hover grows...' → no-hover-growth + guard CSS present;
  'state-scoped min-widths...' → constant-width pins (`width: var(--tab-w)`,
  `flex: 0 0 var(--tab-w)`, the old min-width rules ABSENT). Add renderer
  pins: constants, computeTabWidth, applyTabWidth memo, debounce wiring,
  render() call, engageResizeGuard + RESIZE_GUARD_MS 500. KEEP: pin
  hover-reveal display rules, never-hide display:none scanner, scroll/fades,
  reveal-on-switch (all still true).
- `shell/test/smoke.tabstrip.e2e.mjs`: §4 rewrite — at-rest width == 96 (±0.5),
  hover reveals pin, width UNCHANGED under hover (no growth); §5 keeps
  use_tab/release flow but asserts width equality across the flip (the old
  instability trigger); NEW §6: create a 16th tab (W already at floor → no W
  change → no guard), then resize the window wider → resize-guard class
  present, a click on a non-active tab does NOT activate during the guard,
  after guard expiry the same click activates. Also assert all-tab width
  equality (±0.5px, known sub-pixel gotcha) and == 96 at this window size.

## Acceptance gates

Unit suite (`npm test`) green (may grow past 385); `npm run smoke:tabstrip`
green (rewritten); full smoke corpus green; pkgrel bump → build → byte-verify
→ install → operator restart lookover.

## Out of scope

Max-tab cap behavior at tiny windows (floor scrolls, as 0.1.0-30); animation
(pinned off); guarding the `+` button or keyboard accelerators (deliberate).
