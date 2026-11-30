'use strict';
// Desktop notifications for agent control-plane activity (§12.1 events
// with actor=agent: request / claim / release). Best-effort by design:
// a missing notify-send or a failed spawn must never disturb the browser
// — the tab strip and the held banner remain the authoritative surface.
// TERRARIUM_NOTIFY_BIN overrides the binary (test hook, mirrors the
// picker/keymap env pattern).

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function iconArg() {
  const candidates = [
    path.join(__dirname, '..', 'packaging', 'icons', 'terrarium-256.png'),
    '/usr/share/icons/hicolor/256x256/apps/terrarium.png',
  ];
  const icon = candidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
  return icon ? ['-i', icon] : [];
}

/** Fire one desktop notification. Never throws. */
function notify(summary, body, { urgency } = {}) {
  try {
    const bin = process.env.TERRARIUM_NOTIFY_BIN || 'notify-send';
    const args = ['-a', 'Terrarium'];
    if (urgency) args.push('-u', urgency);
    args.push(...iconArg(), String(summary), String(body || ''));
    const child = spawn(bin, args, { stdio: 'ignore', detached: true });
    child.unref();
    child.on('error', () => {}); // ENOENT etc — silent (best-effort)
  } catch {}
}

module.exports = { notify };
