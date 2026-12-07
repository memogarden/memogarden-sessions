'use strict';
// Pure manifest-command parsing (extension toolbar slice, M8): no electron,
// no surface — units pin this. Commands come straight from each loaded
// extension's manifest `commands` entry; there is no rebinding UI, so the
// shortcut is whatever the manifest's suggested_key declares (Chromium's
// user-rebind surface is out of scope here).

/** Parse a web-extension manifest into command descriptors:
 *  [{name, shortcut, description}] — entries without a usable
 *  `suggested_key.default` are skipped (they are only invokable via menu,
 *  which we do not surface). */
function parseManifestCommands(manifest) {
  const out = [];
  const cmds = manifest && manifest.commands;
  if (!cmds || typeof cmds !== 'object') return out;
  for (const name of Object.keys(cmds)) {
    const cmd = cmds[name];
    const shortcut = cmd && cmd.suggested_key && cmd.suggested_key.default;
    if (typeof shortcut !== 'string' || !shortcut) continue;
    const description = cmd && typeof cmd.description === 'string' && cmd.description;
    out.push({ name, shortcut, description: description || null });
  }
  return out;
}

/** Hidden-menu label: "<Extension name>: <description || name>". NEVER '&':
 *  Electron native menus treat it as a mnemonic marker (session-meta
 *  guard test pins the same rule for shell labels). */
function commandMenuLabel(extName, cmd) {
  const clean = (s) => String(s).replace(/&/g, '');
  return clean(extName) + ': ' + clean((cmd && cmd.description) || (cmd && cmd.name) || '');
}

module.exports = { parseManifestCommands, commandMenuLabel };
