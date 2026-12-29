# Terrarium — Keyboard Map Reference

How Terrarium's keyboard shortcuts are defined, overridden, and applied.
**Rebinding requires only an edit + session restart — no rebuild.**

Authoritative live listing: `terrarium keymap` (this document can drift;
the CLI cannot — it renders what the running build will actually use).

---

## 1. Config location

| Path | Notes |
|---|---|
| `~/.config/terrarium/keymap.json` | default user config (absent = shipped defaults) |
| `$XDG_CONFIG_HOME/terrarium/keymap.json` | respected via XDG |
| `$TERRARIUM_CONFIG_DIR/keymap.json` | per-profile override |
| `$TERRARIUM_KEYMAP` | direct file override (tests / alternate profiles) |

Precedence: `TERRARIUM_KEYMAP` → `TERRARIUM_CONFIG_DIR` → `XDG_CONFIG_HOME`
→ `~/.config`. The file is read by each session shell **at startup** —
apply changes with `terrarium close <name>` + `terrarium open <name>`
(session state is preserved across the restart).

## 2. Format and semantics

```json
{
  "shortcuts": {
    "back": ["Alt+Left", "Ctrl+B"],   // array REPLACES the shipped bindings
    "hard_reload": "Ctrl+F5",          // string = single binding
    "new_tab": ["CmdOrCtrl+T", "CmdOrCtrl+Alt+N"],
    "devtools": null                   // null (or []) unbinds the action
  }
}
```

Rules, in order of application:

1. Start from the shipped defaults (§3).
2. For each key in `shortcuts`:
   - **known action** → its bindings are *replaced* by the given value
     (string wraps to a single-entry list; array used as-is). To keep a
     default and add one, list both — replacement, not merge.
   - **unknown action** → ignored, warning at startup (`terrarium open`
     stderr and the bridge-daemon-style logs).
   - **`null` / `[]`** → action unbound (no accelerator; the verb stays
     reachable via the bridge/CLI where applicable).
3. Invalid JSON → defaults in use, warning logged. **A bad config can
   never keep the shell from starting.**

Accelerator syntax = Electron accelerator strings (`CmdOrCtrl+Shift+R`,
`Control+Tab`, `F12`, `Alt+Left`, …). `CmdOrCtrl` = Ctrl on
Linux/Windows, Cmd on macOS. Duplicate accelerators across actions are
not deduplicated — the menu build order wins, so avoid collisions.

## 3. Shipped defaults (33 actions)

### Navigation & page

| Action | Default binding(s) | Effect |
|---|---|---|
| `back` | Alt+Left | History back (active tab) |
| `forward` | Alt+Right | History forward |
| `reload` | F5, Ctrl+R | Reload |
| `hard_reload` | Ctrl+Shift+R, Ctrl+F5 | Reload ignoring cache |
| `zoom_in` | Ctrl+= , Ctrl+Plus | Zoom in (Ctrl+wheel also works) |
| `zoom_out` | Ctrl+− | Zoom out |
| `zoom_reset` | Ctrl+0 | Actual size |
| `fullscreen` | F11 | Toggle window fullscreen |
| `print` | Ctrl+P | Print dialog (active tab) |
| `save_page` | Ctrl+S | **Save page…** — opens the in-window save modal (name; MHTML / HTML / HTML+assets); Save writes to `<session>/downloads/` and emits `download_captured`, so it drains as an Attachment fact like any capture. Also reachable from the ≡ toolbar menu |
| `devtools` | F12, Ctrl+Shift+I | Page DevTools (detached) |
| `devtools_console` | Ctrl+Shift+J | Page DevTools (console reach) |
| `inspect_element` | Ctrl+Shift+C | Inspect element at view center |

### Tabs & omnibox

| Action | Default binding(s) | Effect |
|---|---|---|
| `new_session` | Ctrl+N | Begin a new session (Chrome's new-window = session-per-task) |
| `switch_session` | Ctrl+Shift+O | Open the Session Manager |
| `new_tab` | Ctrl+T | New tab |
| `close_tab` | Ctrl+W | Close active tab |
| `reopen_closed` | Ctrl+Shift+T | Reopen last closed tab — in-memory stack
  (cap 10); dies with the shell, so it revives tabs only while ≥1 tab remains |
| `next_tab` | Ctrl+Tab, Ctrl+PageDown | Next tab |
| `prev_tab` | Ctrl+Shift+Tab, Ctrl+PageUp | Previous tab |
| `move_tab_left` | Ctrl+Shift+PageUp | Move the active tab left in the strip (Chrome's Linux binding; PgUp/PgDn spellings are equivalent). The same reorder is reachable by dragging tabs in the strip — the drag is chrome-state only, never touches the active tab |
| `move_tab_right` | Ctrl+Shift+PageDown | Move the active tab right in the strip |
| `tab_1` … `tab_8` | Ctrl+1 … Ctrl+8 | Switch to tab 1–8 (strip order) |
| `last_tab` | Ctrl+9 | Switch to last tab |
| `focus_omnibox` | Ctrl+L, F6, Alt+D | Focus omnibox (Enter navigates;
  **Ctrl+Enter** completes to `www.<host>.com`; Ctrl+Enter on a search term
  is treated the same as plain Enter) |
| `find` | Ctrl+F | Find in page over the ACTIVE tab (Chromium parity: the
  find row swaps into the toolbar's omnibox slot; Enter = next,
  Shift+Enter = previous, Esc = close with the match kept as a selection;
  reopening restores the query and re-finds; clicking into the page or the
  toolbar closes it; re-finds after navigation and tab switches. Also opens
  on an agent-held tab (read-only — highlights are invisible to agent
  automation, see §4)) |

## 4. On agent-held tabs

While the ACTIVE tab is agent-held (🤖 in the strip), the fencing shield
resolves operator keys through the keymap registry instead of swallowing
everything. The classification is `HELD_TAB_POLICY` in `src/keymap.cjs`;
`heldTabPolicyOf` fails safe to *block* for anything unclassified.

- **Allowed — dispatched by the shield glue itself:** everything that does
  not mutate or interfere with the held tab. The shield's
  before-input-event handler consumes the key and invokes the action's own
  runner (the `shieldDispatch` seam into main.cjs's RUNNERS — the same
  handler the hidden menu runs). The accelerator path is never relied on
  here: Linux menu accelerators fire from the renderer-unhandled callback,
  and the shield page's DOM keydown guard eats exactly those keys, so the
  original 12-28 "let the accelerator take it" wiring left every allowed
  hotkey silently dead (issue #38, corrected 2026-12-30). The allowed
  set: new tab / reopen closed / tab
  switching (Ctrl+T, Ctrl+Shift+T, Ctrl+Tab, Ctrl+1–9), move tab
  (Ctrl+Shift+PgUp/PgDn — strip management: reorders chrome state only, the
  held tab's content, control, and lifecycle are untouched), new session
  (Ctrl+N), Session Manager (Ctrl+Shift+O), fullscreen (F11), save page
  (Ctrl+S — read-only custody capture), find (Ctrl+F — highlights are
  renderer-internal, invisible to agent automation), print (Ctrl+P —
  native dialog). Switching away un-fences the held tab (the agent keeps
  working in the background); switching back re-fences it.
- **Blocked — consumed with a toolbar chip (~2.6s):** everything that
  steers the held tab. Back/forward, reload / hard reload, close tab,
  focus omnibox (Ctrl+L / F6 / Alt+D — the omnibox targets the active
  tab; its submit is gated the same way, so the mouse path cannot steer
  the held tab either), zoom (Ctrl+= / − / 0 — view state, persisted
  per-origin), DevTools / console / inspect (a debugger attach blocks the
  agent's `set_files`/`screenshot`). The chip names the key and the
  blocked action.
- **Unknown keys stay consumed silently:** raw typing, unbound actions,
  extension-command accelerators. The fence only ever opens by explicit
  classification, never by forgetting. User rebinding is honored — the
  gate resolves against the effective map, so a rebound action is
  blocked/allowed wherever its keys now live.

## 5. What the keymap cannot do

- **Bind new functionality.** The config maps *actions that exist* to
  keys. New verbs (e.g. a downloads listing surface) are code changes →
  rebuild + `pacman -U`.
- **Bind control-plane verbs.** Use/release live in the tab-UI buttons
  and the CLI/bridge verbs by design (the control hierarchy is not a
  keystroke away from an agent's cursor; `focus_omnibox` is the
  sanctioned exception — it targets chrome, not tabs).
- **Per-session maps.** One user config drives every session shell;
  sessions are identity/custody containers, not UI profiles (for now).

## 6. Recipes

Keep a default and add a personal binding:

```json
{ "shortcuts": { "reopen_closed": ["CmdOrCtrl+Shift+T", "F8"] } }
```

Hand the zoom cluster to a different modality, drop DevTools:

```json
{ "shortcuts": {
    "zoom_in": ["Ctrl+Alt+="], "zoom_out": ["Ctrl+Alt+-"],
    "zoom_reset": ["Ctrl+Alt+0"], "devtools": null } }
```

Inspect + apply:

```bash
terrarium keymap                 # effective merged map + config path
terrarium close default          # apply requires a session shell restart
terrarium open default
```

Startup warnings (unknown actions, unreadable config) appear on the
shell's stderr and in the per-session log location used by the launcher.
