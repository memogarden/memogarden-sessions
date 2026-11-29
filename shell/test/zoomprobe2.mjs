import { _electron } from 'playwright';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const root = fs.mkdtempSync('/tmp/terr-zp2-');
const f = path.join(root, 'f.html');
fs.writeFileSync(f, '<html><title>z</title><body>probe</body></html>');
spawnSync(process.execPath, ['bin/terrarium.js', 'create', 'zp2', '--root', root], { cwd: process.cwd() });
const app = await _electron.launch({ args: ['.', '--mg-session', 'zp2', '--mg-root', root, '--mg-url', 'file://' + f], cwd: process.cwd() });
await new Promise(r => setTimeout(r, 3000));
// EXACT smoke sequence: reset → zoomIn (tabs method) → settle → read
await app.evaluate(() => globalThis.__terrariumTabs.zoomReset());
await app.evaluate(() => globalThis.__terrariumTabs.zoomIn());
await new Promise(r => setTimeout(r, 400));
const diag = await app.evaluate(() => {
  const t = globalThis.__terrariumTabs.active();
  const wc = t.view.webContents;
  return {
    level: wc.getZoomLevel(),
    typeofSet: typeof wc.setZoomLevel,
    views: globalThis.__terrariumTabs.views.size,
    activeId: globalThis.__terrariumTabs.activeId,
    url: wc.getURL().slice(0, 50),
  };
});
console.log('DIAG:', JSON.stringify(diag));
await app.close(); fs.rmSync(root, { recursive: true, force: true }); process.exit(0);
