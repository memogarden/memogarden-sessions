'use strict';
// Keymap layer: actions (the fixed verb surface) → accelerator lists.
// User config (~/.config/terrarium/keymap.json, XDG-overridable) REPLACES
// an action's bindings per key — rebind = edit file + restart the session
// shell, no rebuild. New FUNCTIONALITY still needs code; new BINDINGS do
// not. Pure module (no electron) so the CLI can render the effective map.
const fs = require('fs');
const os = require('os');
const path = require('path');

// The shipped Chromium-standard keymap. Every entry must exist — the menu
// is generated from this table.
const DEFAULT_KEYMAP = {
  back: ['Alt+Left'],
  forward: ['Alt+Right'],
  reload: ['F5', 'CmdOrCtrl+R'],
  hard_reload: ['CmdOrCtrl+Shift+R', 'CmdOrCtrl+F5'],
  new_session: ['CmdOrCtrl+N'],  // Chrome's new-window = a new SESSION here
  switch_session: ['CmdOrCtrl+Shift+O'], // open the standalone Session Manager
  new_tab: ['CmdOrCtrl+T'],
  close_tab: ['CmdOrCtrl+W'],
  reopen_closed: ['CmdOrCtrl+Shift+T'],
  next_tab: ['Control+Tab', 'Ctrl+PageDown'],
  prev_tab: ['Control+Shift+Tab', 'Ctrl+PageUp'],
  move_tab_left: ['Ctrl+Shift+PageUp'],  // Chrome's own Linux move-tab binding
  move_tab_right: ['Ctrl+Shift+PageDown'],
  tab_1: ['CmdOrCtrl+1'],
  tab_2: ['CmdOrCtrl+2'],
  tab_3: ['CmdOrCtrl+3'],
  tab_4: ['CmdOrCtrl+4'],
  tab_5: ['CmdOrCtrl+5'],
  tab_6: ['CmdOrCtrl+6'],
  tab_7: ['CmdOrCtrl+7'],
  tab_8: ['CmdOrCtrl+8'],
  last_tab: ['CmdOrCtrl+9'],
  focus_omnibox: ['CmdOrCtrl+L', 'F6', 'Alt+D'],
  find: ['CmdOrCtrl+F'],
  zoom_in: ['CmdOrCtrl+=', 'CmdOrCtrl+Plus'],
  zoom_out: ['CmdOrCtrl+-'],
  zoom_reset: ['CmdOrCtrl+0'],
  fullscreen: ['F11'],
  print: ['CmdOrCtrl+P'],
  save_page: ['CmdOrCtrl+S'],
  devtools: ['F12', 'CmdOrCtrl+Shift+I'],
  devtools_console: ['CmdOrCtrl+Shift+J'],
  inspect_element: ['CmdOrCtrl+Shift+C'],
};

/** Ordered menu sections referencing actions (sep = divider). */
const MENU_SECTIONS = [
  ['sep'],
  ['back', 'forward'],
  ['sep'],
  ['reload', 'hard_reload'],
  ['sep'],
  ['zoom_in', 'zoom_out', 'zoom_reset'],
  ['sep'],
  ['print', 'save_page', 'fullscreen'],
  ['sep'],
  ['new_session', 'switch_session', 'new_tab', 'close_tab', 'reopen_closed'],
  ['sep'],
  ['next_tab', 'prev_tab', 'move_tab_left', 'move_tab_right'],
  ['sep'],
  ['tab_1', 'tab_2', 'tab_3', 'tab_4', 'tab_5', 'tab_6', 'tab_7', 'tab_8', 'last_tab'],
  ['sep'],
  ['focus_omnibox', 'find'],
  ['sep'],
  ['devtools', 'devtools_console', 'inspect_element'],
];

function configPath() {
  const base = process.env.TERRARIUM_CONFIG_DIR
    || process.env.XDG_CONFIG_HOME
    || path.join(os.homedir(), '.config');
  return path.join(base, 'terrarium', 'keymap.json');
}

/**
 * Merge the user config over the defaults.
 * Rules: a string → [string]; an array → as-is; null/[] → unbind; unknown
 * actions are ignored with a warning; invalid JSON → defaults + warning.
 * Returns { map, warnings, path, loaded }.
 */
function loadKeymap(userPath) {
  const p = userPath || configPath();
  const warnings = [];
  const map = JSON.parse(JSON.stringify(DEFAULT_KEYMAP));
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') warnings.push('config unreadable (' + e.message + ') — defaults in use');
    return { map, warnings, path: p, loaded: false };
  }
  const user = (raw && raw.shortcuts) || {};
  for (const [action, bindings] of Object.entries(user)) {
    if (!(action in DEFAULT_KEYMAP)) {
      warnings.push('unknown action ' + JSON.stringify(action) + ' ignored');
      continue;
    }
    if (bindings === null || bindings === undefined) {
      map[action] = [];
      continue;
    }
    const list = Array.isArray(bindings) ? bindings : [bindings];
    map[action] = list.map(String);
  }
  return { map, warnings, path: p, loaded: true };
}

/** Human labels per action (menu items; hidden menu, but debuggable). */
const LABELS = {
  back: 'Back', forward: 'Forward',
  reload: 'Reload', hard_reload: 'Hard reload',
  zoom_in: 'Zoom in', zoom_out: 'Zoom out', zoom_reset: 'Actual size',
  print: 'Print page', save_page: 'Save page…', fullscreen: 'Fullscreen',
  new_session: 'Begin New Session', switch_session: 'Load / Switch Session', new_tab: 'New tab', close_tab: 'Close tab', reopen_closed: 'Reopen closed tab',
  next_tab: 'Next tab', prev_tab: 'Previous tab',
  move_tab_left: 'Move tab left', move_tab_right: 'Move tab right',
  focus_omnibox: 'Focus omnibox', find: 'Find in page…', devtools: 'Page DevTools',
  devtools_console: 'Page DevTools (console)', inspect_element: 'Inspect element',
  last_tab: 'Go to last tab',
};
function labelFor(action) {
  if (LABELS[action]) return LABELS[action];
  const m = /^tab_(\d)$/.exec(action);
  if (m) return 'Go to tab ' + m[1];
  return action;
}

/**
 * Pure menu assembly: ordered item descriptors for the given keymap.
 * Items: {type:'separator'} | {id, label, action, accelerators}. Unbound
 * actions ([]) yield NO items. main.cjs maps `action` → handler.
 */
function buildMenuSpec(keymap, sections) {
  const items = [];
  for (const entry of (sections || MENU_SECTIONS)) {
    if (entry[0] === 'sep') { items.push({ type: 'separator' }); continue; }
    for (const action of entry) {
      for (const acc of keymap[action] || []) {
        items.push({ id: action + '#' + acc, label: labelFor(action), action, accelerators: [acc] });
      }
    }
  }
  return items;
}

/**
 * Pure descriptor for the native ≡ page menu (save-page slice): the
 * session-pill-menu shape — descriptor list, main.cjs binds `click` by id
 * before Menu.popup. Exactly ONE item ships today; the list structure
 * admits future page actions. The accelerator shown is the EFFECTIVE
 * save_page binding from the LOADED keymap (a user rebind shows on the
 * item the way menu items show shortcuts); unbound ([]) shows none — the
 * item stays clickable.
 */
function buildPageMenuSpec(accelerators) {
  const acc = Array.isArray(accelerators) && accelerators.length ? String(accelerators[0]) : null;
  const item = { id: 'save_page', label: labelFor('save_page') };
  if (acc) item.accelerator = acc;
  return [item];
}

// ---- Held-tab gate (held-hotkeys slice, 2026-12-28) ----
// Policy + pure resolution for the fencing shield's before-input-event
// handler (tabs.cjs glue): which actions stay BLOCKED while the ACTIVE
// tab is agent-held, what a raw key event resolves to against the
// effective map, and the dispatch/consume decision. Pure module — no
// electron — so tests pin the whole gate table in plain node.

/**
 * Per-action policy for agent-held ACTIVE tabs. Operator rule: block iff
 * the action mutates or interferes with the held tab; anything read-only
 * for it, or session/window-scoped, passes. Comments carry the rationale;
 * a one-line flip here re-classifies an action (the coverage pin in
 * test/keymap.test.mjs keeps this table in lockstep with DEFAULT_KEYMAP).
 */
const HELD_TAB_POLICY = {
  // -- block: mutates or interferes with the held tab --
  back: 'block',          // navigates the held tab
  forward: 'block',       // navigates the held tab
  reload: 'block',        // reloads it
  hard_reload: 'block',   // reloads it ignoring cache
  close_tab: 'block',     // destroys the held tab (the agent's session on it)
  focus_omnibox: 'block', // the omnibox targets the active tab; its submit would steer the held tab (paired with the chrome:invoke navigate gate in main.cjs)
  zoom_in: 'block',       // mutates the held tab's view state (persisted per-origin in the profile)
  zoom_out: 'block',
  zoom_reset: 'block',
  devtools: 'block',        // debugger attach — agent CDP verbs (set_files, screenshot) fail honestly while DevTools holds the tab (documented shell-level limitation)
  devtools_console: 'block',
  inspect_element: 'block',
  // -- allow: read-only for the held tab, or session/window-scoped --
  new_tab: 'allow',       // creates a new OPERATOR tab; the held tab is untouched
  new_session: 'allow',   // process/window level (CLI spawn)
  switch_session: 'allow',
  reopen_closed: 'allow', // session-level tab creation
  next_tab: 'allow',      // active-tab switching is view-only; the agent keeps working on its (now background) held tab
  prev_tab: 'allow',
  move_tab_left: 'allow', // strip management: reorders the views Map (chrome state) only — the held tab's content, control, and lifecycle untouched (view-level, like next_tab/prev_tab)
  move_tab_right: 'allow',
  tab_1: 'allow', tab_2: 'allow', tab_3: 'allow', tab_4: 'allow',
  tab_5: 'allow', tab_6: 'allow', tab_7: 'allow', tab_8: 'allow',
  last_tab: 'allow',
  fullscreen: 'allow',    // window level
  save_page: 'allow',     // read-only custody capture (webContents.savePage)
  find: 'allow',          // find highlights are renderer-internal, invisible to agent automation
  print: 'allow',         // native print dialog, read-only
};

/**
 * Fail-safe classification: an action missing from HELD_TAB_POLICY (a
 * future hotkey nobody classified) is BLOCKED on held tabs — the fence
 * only ever opens by explicit decision, never by forgetting.
 */
function heldTabPolicyOf(action) {
  return HELD_TAB_POLICY[action] === 'allow' ? 'allow' : 'block';
}

// Accelerator-grammar canonicalization. Menu accelerator strings and
// before-input-event DOM keys spell keys differently ('PgDn' vs
// 'PageDown', 'R' vs 'r', 'Plus' vs '+'); both sides normalize to one
// shape {ctrl, alt, meta, shift, key} before exact matching.
const ACCEL_KEY_ALIASES = {
  Plus: '+', Minus: '-',
  PgUp: 'PgUp', PageUp: 'PgUp', PgDn: 'PgDn', PageDown: 'PgDn',
  Esc: 'Escape', Del: 'Delete',
};
const DOM_KEY_ALIASES = {
  ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down',
  PageUp: 'PgUp', PageDown: 'PgDn', Esc: 'Escape', ' ': 'Space',
};
function canonicalAccelKey(token) {
  if (/^[a-z]$/i.test(token)) return token.toUpperCase(); // letters live uppercase
  return ACCEL_KEY_ALIASES[token] || token; // digits, F-keys, punctuation as-is
}
function canonicalDomKey(key) {
  if (key.length === 1 && /^[a-z]$/i.test(key)) return key.toUpperCase();
  return DOM_KEY_ALIASES[key] || key;
}

/**
 * Parse an accelerator string into the canonical shape (null when it has
 * no key token or an unknown modifier — such a binding can never match).
 * CmdOrCtrl resolves by platform (Ctrl here, Cmd on macOS) the same way
 * Electron resolves it for the native menu. STILL pure: process.platform
 * is plain node.
 */
function parseAccelerator(acc) {
  const parts = String(acc).split('+');
  const keyTok = parts.pop();
  if (!keyTok) return null;
  const shape = {
    ctrl: false, alt: false, meta: false, shift: false,
    key: canonicalAccelKey(keyTok),
  };
  for (const m of parts) {
    if (m === 'CmdOrCtrl' || m === 'CommandOrControl') {
      if (process.platform === 'darwin') shape.meta = true; else shape.ctrl = true;
    } else if (m === 'Ctrl' || m === 'Control') shape.ctrl = true;
    else if (m === 'Shift') shape.shift = true;
    else if (m === 'Alt' || m === 'Option') shape.alt = true;
    else if (m === 'Meta' || m === 'Command' || m === 'Cmd' || m === 'Super') shape.meta = true;
    else return null;
  }
  if (shape.key === '+') shape.shift = false; // '+' implies Shift physically — see note below
  return shape;
}

/** DOM input side of the same canonicalization. NOTE (verified live,
 *  held-hotkeys smoke 2026-12-28): Electron's before-input-event delivers
 *  the Ctrl modifier as `control` (with `modifiers:['control']`), not the
 *  historically documented `ctrl` — both spellings are accepted here.
 *  Plus the same '+' rule: Shift+= IS the '+' key on US layouts, so Shift
 *  is dropped on BOTH sides when the canonical key is '+' — the registry's
 *  Plus zoom binding must match the physical event. */
function inputShapeOf(input) {
  const shape = {
    ctrl: !!(input.ctrl || input.control), alt: !!input.alt, meta: !!input.meta,
    shift: !!input.shift, key: canonicalDomKey(String(input.key)),
  };
  if (shape.key === '+') shape.shift = false;
  return shape;
}

/**
 * Pure resolver (held-hotkeys slice): a before-input-event-shaped input
 * {type, key, ctrl|control, alt, meta, shift, isAutoRepeat} → the matched
 * {action, binding} against the EFFECTIVE map, or null (Electron's live
 * event spells the Ctrl modifier `control` — see inputShapeOf). The
 * effective map is what resolves — user rebinding via keymap.json is
 * honored, and an unbound action has no accelerator, so its keys resolve
 * null (they stay consumed). Every binding of an action matches
 * (buildMenuSpec makes each one a live menu accelerator); duplicate
 * accelerators resolve to the first action in MENU_SECTIONS order — the
 * same precedence the menu build pins (docs/keymap.md §2).
 */
function resolveKeymapMatch(effectiveMap, input) {
  if (!effectiveMap || !input || typeof input.key !== 'string') return null;
  const want = inputShapeOf(input);
  if (!want.key) return null;
  const seen = new Set();
  const order = [];
  for (const entry of MENU_SECTIONS) {
    if (entry[0] === 'sep') continue;
    for (const a of entry) if (effectiveMap[a] && !seen.has(a)) { seen.add(a); order.push(a); }
  }
  for (const a of Object.keys(effectiveMap)) if (!seen.has(a)) order.push(a);
  for (const action of order) {
    for (const acc of effectiveMap[action] || []) { // null/undefined = unbound, skip
      const hit = parseAccelerator(acc);
      if (hit && hit.ctrl === want.ctrl && hit.alt === want.alt
        && hit.meta === want.meta && hit.shift === want.shift
        && hit.key === want.key) {
        return { action, binding: acc };
      }
    }
  }
  return null;
}

/** Action-only convenience (tests / thin callers); the shield glue uses
 *  resolveKeymapMatch — the chip needs the matched binding string too. */
function resolveKeymapInput(effectiveMap, input) {
  const m = resolveKeymapMatch(effectiveMap, input);
  return m ? m.action : null;
}

/**
 * Pure shield decision (held-hotkeys slice; DISPATCH semantics since the
 * #38 fix): the resolved action id (null = the key matches no accelerator
 * — extension-command accelerators, unbound keys) + the raw input →
 * {verdict: 'dispatch'|'consume', indicate}. keyUp always consumed
 * (decisions act on keyDown); unknown keys consumed SILENTLY (fail-safe
 * fence, noted limitation); an allow action → 'dispatch': the shield glue
 * consumes the key and invokes the action's runner (Linux menu
 * accelerators fire from the renderer-UNHANDLED callback and held.html's
 * DOM guard eats exactly those keys, so "pass to the accelerator path"
 * let every allow hotkey die silently — issue #38); a block action
 * consumes and indicates unless isAutoRepeat (a held key would spam the
 * chip).
 */
function shieldKeyDecision(input, action) {
  if (input && input.type === 'keyUp') return { verdict: 'consume', indicate: false };
  if (action == null) return { verdict: 'consume', indicate: false };
  if (heldTabPolicyOf(action) === 'allow') return { verdict: 'dispatch', indicate: false };
  return { verdict: 'consume', indicate: !(input && input.isAutoRepeat) };
}

/**
 * Operator-facing accelerator text: the registry string with CmdOrCtrl
 * resolved for the running platform (the way the native menu displays it)
 * and the Control spelling shortened. The blocked-hotkey chip shows this.
 */
function displayAccelerator(acc) {
  const cmd = process.platform === 'darwin' ? 'Cmd' : 'Ctrl';
  return String(acc)
    .replace(/CmdOrCtrl|CommandOrControl/g, cmd)
    .replace(/Control\+/g, 'Ctrl+');
}

module.exports = {
  DEFAULT_KEYMAP, MENU_SECTIONS, LABELS, configPath, loadKeymap,
  buildMenuSpec, buildPageMenuSpec, labelFor,
  HELD_TAB_POLICY, heldTabPolicyOf,
  resolveKeymapInput, resolveKeymapMatch, shieldKeyDecision, displayAccelerator,
};
