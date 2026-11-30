// Operator close path, playwright-free: spawn the shell directly (the way
// `terrarium open` does), navigate nothing, then `terrarium close` —
// SIGTERM → before-quit save → exit. Under an attached playwright debug
// client teardown can linger after the save; this test proves the real
// operator path is clean. Runs as a plain node script (not node:test) so
// it can live alongside the smoke without electron-test harness coupling.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');

const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'terrarium-cliclose-'));
const NAME = 'cliclose';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const created = spawnSync(process.execPath, ['bin/terrarium.js', 'create', NAME, '--root', root], { cwd: shellDir, encoding: 'utf8' });
  assert.equal(created.status, 0, 'create failed: ' + created.stderr);

  // electron lives in dependencies but only materializes via `npm ci` in
  // shell/ — checkouts without node_modules skip cleanly (issue #8).
  let electronPath;
  try {
    electronPath = require('electron');
  } catch {
    console.log('CLI-CLOSE SKIP: electron not installed — run `npm ci` in shell/');
    process.exit(0);
  }
  const child = spawn(electronPath, [shellDir, '--mg-session', NAME, '--mg-root', root], { stdio: 'ignore', detached: true });
  child.unref();

  // wait for the shell to record itself open
  const manifestPath = path.join(root, NAME, 'session.json');
  const read = () => JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  let m = null;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    m = read();
    if (m.state === 'open' && m.pid) break;
  }
  assert.equal(m.state, 'open', 'shell recorded itself open');
  assert.equal(m.pid, child.pid, 'manifest pid is the shell pid');

  // CLI close → SIGTERM → save → exit
  const closed = spawnSync(process.execPath, ['bin/terrarium.js', 'close', NAME, '--root', root], { cwd: shellDir, encoding: 'utf8', timeout: 30000 });
  assert.equal(closed.status, 0, 'close failed: ' + closed.stdout + closed.stderr);

  m = read();
  assert.equal(m.state, 'dehydrated', 'manifest dehydrated by SIGTERM close');
  assert.equal(m.pid, null, 'pid cleared');
  assert.ok(m.seq >= 1, 'seq persisted');
  console.log('CLI-CLOSE PASS (SIGTERM → save → exit, ~1s class)');
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
