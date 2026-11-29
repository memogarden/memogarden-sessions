import { _electron } from 'playwright';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const root = fs.mkdtempSync('/tmp/terr-zprobe-');
const f = path.join(root, 'f.html');
fs.writeFileSync(f, '<html><title>z</title><body>probe</body></html>');
const http = await import('node:http');
const srv = http.createServer((q, r) => r.end(fs.readFileSync(f))).listen(8781);
spawnSync(process.execPath, ['bin/terrarium.js', 'create', 'zp', '--root', root], { cwd: process.cwd() });
const app = await _electron.launch({ args: ['.', '--mg-session', 'zp', '--mg-root', root, '--mg-url', 'file://' + f], cwd: process.cwd() });
await new Promise(r => setTimeout(r, 3000));
const t = () => app.evaluate(() => globalThis.__terrariumTabs);
async function zoomProbe(label) {
  await app.evaluate(() => { const w = globalThis.__terrariumTabs.activeWc(); w.setZoomLevel(0.5); });
  await new Promise(r => setTimeout(r, 400));
  const lvl = await app.evaluate(() => globalThis.__terrariumTabs.activeWc().getZoomLevel());
  const vis = await app.evaluate(() => {
    const t = globalThis.__terrariumTabs.active();
    return t.view.webContents.executeJavaScript('document.documentElement.style.zoom || getComputedStyle(document.body).zoom || "n/a"').catch(e => 'ERR ' + e.message.slice(0, 60));
  });
  console.log(label, '| getZoomLevel:', lvl, '| css zoom:', vis);
}
await zoomProbe('file://');
await app.evaluate((u) => globalThis.__terrariumTabs.active().view.webContents.loadURL('http://127.0.0.1:8781/z.html'), null);
await new Promise(r => setTimeout(r, 1500));
await zoomProbe('http://');
srv.close(); await app.close();
fs.rmSync(root, { recursive: true, force: true });
process.exit(0);
