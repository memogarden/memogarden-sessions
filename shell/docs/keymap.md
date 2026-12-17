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

## 3. Shipped defaults (28 actions)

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
| `new_tab` | Ctrl+T | New tab |
| `close_tab` | Ctrl+W | Close active tab |
| `reopen_closed` | Ctrl+Shift+T | Reopen last closed tab — in-memory stack
  (cap 10); dies with the shell, so it revives tabs only while ≥1 tab remains |
| `next_tab` | Ctrl+Tab, Ctrl+PageDown | Next tab |
| `prev_tab` | Ctrl+Shift+Tab, Ctrl+PageUp | Previous tab |
| `tab_1` … `tab_8` | Ctrl+1 … Ctrl+8 | Switch to tab 1–8 (strip order) |
| `last_tab` | Ctrl+9 | Switch to last tab |
| `focus_omnibox` | Ctrl+L, F6, Alt+D | Focus omnibox (Enter navigates;
  **Ctrl+Enter** completes to `www.<host>.com`; Ctrl+Enter on a search term
  is treated the same as plain Enter) |
| `find` | Ctrl+F | Find in page over the ACTIVE tab (Chromium parity: the
  find row swaps into the toolbar's omnibox slot; Enter = next,
  Shift+Enter = previous, Esc = close with the match kept as a selection;
  reopening restores the query and re-finds; clicking into the page or the
  toolbar closes it; re-finds after navigation and tab switches. Inert on
  an agent-held tab — the shield fence swallows the key; take over first) |

## 4. What the keymap cannot do

- **Bind new functionality.** The config maps *actions that exist* to
  keys. New verbs (e.g. a downloads listing surface) are code changes →
  rebuild + `pacman -U`.
- **Bind control-plane verbs.** Use/release live in the tab-UI buttons
  and the CLI/bridge verbs by design (the control hierarchy is not a
  keystroke away from an agent's cursor; `focus_omnibox` is the
  sanctioned exception — it targets chrome, not tabs).
- **Per-session maps.** One user config drives every session shell;
  sessions are identity/custody containers, not UI profiles (for now).

## 5. Recipes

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
