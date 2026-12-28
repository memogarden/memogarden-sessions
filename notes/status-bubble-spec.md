# Status bubble spec — Chrome-style link-target preview (v1)

Date: 2026-12-28 · Branch `feat/tab-reorder` (SAME branch — bundles with the
tab-reorder slice for ONE pkgrel bump + install) · Worktree
`/home/kureshii/.wt/sessions-tab-reorder`. Operator request (with a Chrome
screenshot): show the hovered link's target URL in a small box at the BOTTOM-LEFT
of the window, Chrome status-bubble parity.

## Environment facts (pinned)

Same worktree/branch/commands/discipline as `notes/tab-reorder-spec.md` — read
that file's Environment facts section and apply it verbatim (node_modules
symlink in place, no deletions, no commit/push, kills discipline, don't touch
`~/.wt/sessions-hotkey-gate`, don't restart daemon/sessions, smokes under load ≳30
starve). The tab-reorder slice (moveTab/moveActive/keymap additions/strip drag)
is expected to be ALREADY LANDED on this branch when you start — build on it,
don't redo it.

House overlay precedent: bounded transparent in-window WebContentsView overlays
(download pane `pane.cjs`, cert gate `certgate.cjs`, auth pane `authpane.cjs`,
save modal `savemodal.cjs`, shield `tabs.cjs syncShield`). Wayland FORBIDS
client-side moves/child-window positioning — the bubble MUST be an in-window
overlay, never a detached/child BrowserWindow (the ext-popup lesson, 12-08).

## Behavior (Chrome parity, v1)

- While the pointer hovers a link (anchor with href) on the ACTIVE tab, a small
  dark translucent rounded box at the bottom-left of the PAGE area shows the
  resolved absolute target URL (light text, single line, ellipsized when long).
  Match the operator's screenshot (dark translucent, bottom-left corner).
- Hide when: pointer leaves the link, a navigation starts on that tab, the active
  tab changes, the window loses focus, or the ACTIVE tab is agent-held (the
  shield owns that surface; fenced = no operator hover anyway).
- **Never interactive**: the bubble must not eat pointer/keyboard input —
  clicks must pass through to the page underneath (pin: `setIgnoreMouseEvents`
  or equivalent; verify pass-through in the smoke by clicking THROUGH a shown
  bubble and asserting the navigation lands).
- Never steals focus, never maps a new window, no custody/trajectory events
  (Chrome logs nothing for hover either).
- Out of scope (v1): cross-origin OOPIF subframe link targets (limitation:
  document it in HANDOVER if the chosen mechanism can't see them), mouse-down
  preview states, RTL/complex positioning, hover preview for non-anchor
  clickables.

## Source mechanism — probe-decide, then build

Get the hovered URL from ONE of (decide by a cheap live probe against the
checkout's electron, probe-pack precedent):
1. **Main-process event** — check whether Electron 45 fires a target-URL event
   on page webContents (candidate: `'update-target-url'`; older Electron had it,
   presence on E45 must be PROBED, not assumed — a 10-line probe script is
   enough). Zero page-surface cost if it fires: prefer it.
2. **Injected preload fallback** — a small sandboxed preload
   (`status-bubble.preload.cjs`, isolated world: `mouseover`/`mouseout`
   listeners, `closest('a[href]')`, `ipcRenderer.send` to main; nothing exposed
   to the page). If — and only if — this path is chosen:
   - **Composition hazard (MUST)**: opener-born tabs already consume the single
     `webPreferences.preload` slot with `opener-facade.preload.cjs`
     (opener-facade.preload.cjs + additionalArguments birth flag). You must NOT
     regress `window.opener` (#29/#33): compose via a loader preload that
     conditionally installs both, or move to session-level preloads — your
     call, but `npm run smoke:opener` MUST stay green and the facade birth flag
     must keep working.
   - Sender identity: resolve tab via `tabs.idOfWc(event.sender)` (house
     precedent), gate on the ACTIVE tab + window focused.

## Overlay module (follow the family)

New `shell/src/statusbubble.cjs` + tiny `shell/src/chrome/bubble.html`: view via
the surface view factory, transparent, fixed bottom-left of
`Tabs.pageBoundsFor(...)` page bounds, tracks `layout()` (pane/certgate ride
onLayout — follow), never focusable, below the shield/pane/modal family in
z-order or simply hidden while any of them is visible (family convention — read
pane.cjs and match). Show/hide by bounds + visibility flips only.

## Tests

- NEW `shell/test/status-bubble.test.mjs` — unit/source-scan pins: pass-through
  (setIgnoreMouseEvents or equivalent present), active-tab gating, held-tab
  suppression, no detached BrowserWindow anywhere in the module.
- NEW `npm run smoke:status-bubble` (`shell/test/smoke.status-bubble.e2e.mjs`)
  + package.json script entry: boot like smoke:tabstrip; file:// fixture page
  with links (test/fixtures precedent); REAL pointer hover over a link → bubble
  visible with the href text; pointer away → hidden; click THROUGH the shown
  bubble navigates (pass-through proof); tab switch hides it. If the preload
  path was chosen: `smoke:opener` must stay green.
- Regression set: `smoke:tab-reorder`, `smoke:tabstrip`, `smoke:opener`,
  `smoke:fence`, `smoke:background-open` (view-creation surface shared).
- Docs: `HANDOVER.md` slice entry (note the OOPIF limitation + mechanism
  chosen). No keymap changes (no hotkey in this feature).

Report back per the same rules as the tab-reorder spec: files touched, verbatim
test/smoke counts, mechanism chosen + why (probe evidence), every deviation
flagged for parent ratification.
