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
  ['next_tab', 'prev_tab'],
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

module.exports = { DEFAULT_KEYMAP, MENU_SECTIONS, LABELS, configPath, loadKeymap, buildMenuSpec, buildPageMenuSpec, labelFor };
