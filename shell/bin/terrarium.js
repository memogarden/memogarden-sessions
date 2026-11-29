#!/usr/bin/env node
'use strict';
// Terrarium CLI — session custody management + fact-proposal rendering.
// Slice 1: standalone (no daemon, no Core). The shell process owns the
// manifest while open; this CLI owns create/inspect and spawns the shell.
const { spawn, spawnSync } = require('child_process');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

let ROOT = process.env.MEMOGARDEN_SESSIONS_ROOT
  || path.join(os.homedir(), '.local', 'share', 'memogarden', 'sessions');

function usage() {
  console.log(`terrarium — the memogarden-sessions session shell

  create <name>            new session (profile/, custody dirs, manifest)
  open <name> [url]        open the session in Terrarium (returns immediately)
  close <name>             SIGTERM the shell; waits for graceful save
  list                     sessions in the root
  items <name> [--out F]   render the memogarden items this session would drain
  skill                    print the agent-skill template path (install into your harness)
  keymap                   show the effective keyboard map + config path

  --root <dir>             override the sessions root (or \$MEMOGARDEN_SESSIONS_ROOT)

  Control plane (requires the bridge daemon running:
  python3 -m memogarden_sessions.bridge_daemon from the sessions repo):

  tabs <name>                        list tabs + control state
  request <name> <tab>               agent requests control (operator side: use grant)
  grant <name> <tab>                 grant a pending agent request
  commandeer <name> <tab> [reason]   take a tab back (operator override)
  release <name> <tab>               agent yields control
  snapshot <name> <tab>              a11y-ish element list (refs usable as targets)
  content <name> <tab>               page text
  fill <name> <tab> <ref|sel> <val>  gated dispatch (agent-held tabs only)
  click <name> <tab> <ref|sel>       gated dispatch (agent-held tabs only)
  navigate <name> <tab> <url>        gated in-place navigation
  press_key <name> <tab> <key>       gated real keystroke (Enter, a, …)
  set_files <name> <tab> <paths>     gated file-input set (comma-separated)
`);
}

function die(msg) { console.error('terrarium: ' + msg); process.exit(1); }
function sdir(name) {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) die('session name must match [A-Za-z0-9._-]');
  return path.join(ROOT, name);
}
function readManifest(d) {
  try { return JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8')); }
  catch { return null; }
}
function writeManifest(d, m) {
  const p = path.join(d, 'session.json'), t = p + '.tmp';
  fs.writeFileSync(t, JSON.stringify(m, null, 2) + '\n');
  fs.renameSync(t, p);
}
// zombie-aware liveness — shared with the shell via src/persist.cjs
const { pidReallyAlive } = require('../src/persist.cjs');

// ---- control-plane client (daemon.sock, one-shot JSON) ----
function daemonCall(verb, params) {
  return new Promise((resolve) => {
    const sockPath = path.join(ROOT, 'daemon.sock');
    const sock = net.connect(sockPath);
    let buf = Buffer.alloc(0);
    sock.on('connect', () => {
      sock.write((JSON.stringify({ verb, params }) + '\n'));
    });
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.includes('\n')) {
        const line = buf.toString().split('\n')[0];
        try { resolve(JSON.parse(line)); } catch { resolve({ ok: false, error: 'bad reply: ' + line }); }
        sock.destroy();
      }
    });
    sock.on('error', (e) => resolve({ ok: false, error: 'daemon unreachable (' + e.message
      + ') — start it: python3 -m memogarden_sessions.bridge_daemon' }));
  });
}

async function daemonVerb(verb, params, fmt) {
  const res = await daemonCall(verb, params);
  if (!res.ok) die(res.error || 'daemon error');
  console.log(fmt ? fmt(res.result) : JSON.stringify(res.result));
}

const cmds = {
  create(name) {
    if (!name) return usage();
    const d = sdir(name);
    if (fs.existsSync(d)) die('session exists: ' + name);
    for (const sub of ['profile', 'downloads', 'screenshots']) {
      fs.mkdirSync(path.join(d, sub), { recursive: true });
    }
    writeManifest(d, {
      name,
      created_at: new Date().toISOString().replace(/Z$/, '+00:00'),
      machine: os.hostname(),
      state: 'dehydrated',
      shell: 'terrarium/0.1.0',
      seq: 0,
      pid: null,
      label: null,
      tabs: [],
    });
    console.log('created ' + d);
  },

  open(name, rest) {
    if (!name) return usage();
    const d = sdir(name);
    let m = readManifest(d);
    if (!m) {
      // Browser convenience: link-opening must never demand a prior create
      console.log('auto-creating session ' + name);
      cmds.create(name);
      m = readManifest(d);
    }
    let forwarding = false;
    if (m.state === 'open' && pidReallyAlive(m.pid)) {
      forwarding = true; // second instance forwards argv to the running window and exits
      console.error('session already open (pid ' + m.pid + ') — forwarding'
        + (rest[0] ? ' URL to it' : ' (focusing)'));
    } else if (m.state === 'open') {
      console.error('stale open manifest (pid ' + m.pid + ' gone) — recovering');
      m.state = 'dehydrated'; m.pid = null;
      writeManifest(d, m);
    }
    // dev: the electron npm package exports the binary path; packaged
    // (/usr/lib/terrarium, no node_modules): the pacman-installed dist,
    // binary renamed so WM_CLASS / Wayland app_id derive as "terrarium".
    const electronPath = (() => {
      try { return require('electron'); } catch { return '/opt/terrarium/electron/terrarium'; }
    })();
    const args = [path.join(__dirname, '..'), '--mg-session', name, '--mg-root', ROOT, '--class=terrarium'];
    if (rest[0]) args.push('--mg-url', rest[0]);
    const child = spawn(electronPath, args, { detached: true, stdio: 'ignore' });
    child.unref();
    console.log((forwarding ? 'forwarded to ' : 'opening ') + name
      + (forwarding ? '' : ' (pid ' + child.pid + ')'));
  },

  close(name) {
    if (!name) return usage();
    const d = sdir(name);
    const m = readManifest(d);
    if (!m) die('no such session: ' + name);
    if (m.state !== 'open' || !pidReallyAlive(m.pid)) {
      if (m.state === 'open') { m.state = 'dehydrated'; m.pid = null; writeManifest(d, m); }
      return console.log('not open');
    }
    process.kill(m.pid, 'SIGTERM');
    const deadline = Date.now() + 15000;
    const tick = () => {
      if (!pidReallyAlive(m.pid)) {
        const cur = readManifest(d);
        return console.log('closed ' + name + ' (state=' + (cur ? cur.state : '?')
          + ', seq=' + (cur ? cur.seq : '?') + ')');
      }
      if (Date.now() > deadline) {
        const cur = readManifest(d);
        let ident = '';
        try {
          ident = fs.readFileSync('/proc/' + m.pid + '/cmdline', 'utf8').replace(/\0/g, ' ').trim().slice(0, 160);
        } catch { ident = '(gone)'; }
        let state = '';
        try {
          const st = fs.readFileSync('/proc/' + m.pid + '/stat', 'utf8');
          state = ' state=' + st.slice(st.lastIndexOf(')') + 2, st.lastIndexOf(')') + 3);
        } catch {}
        die('still running after 15s (pid ' + m.pid + ', manifest state='
          + (cur ? cur.state : '?') + state + ' cmdline=' + ident + ') — kill -9 ' + m.pid + ' to force');
      }
      setTimeout(tick, 300);
    };
    setTimeout(tick, 300);
  },

  skill() {
    const candidates = [
      '/usr/lib/terrarium/skill/terrarium/SKILL.md',
      path.join(__dirname, '..', 'skill', 'terrarium', 'SKILL.md'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return console.log(p);
    }
    die('skill template not found (expected one of: ' + candidates.join(', ') + ')');
  },

  list() {
    if (!fs.existsSync(ROOT)) return console.log('(no sessions root at ' + ROOT + ')');
    for (const name of fs.readdirSync(ROOT).sort()) {
      const m = readManifest(path.join(ROOT, name));
      if (!m) continue;
      let dl = 0;
      try { dl = fs.readdirSync(path.join(ROOT, name, 'downloads')).filter((f) => !f.startsWith('.')).length; } catch {}
      console.log(name.padEnd(16)
        + ' state=' + String(m.state).padEnd(10)
        + ' downloads=' + dl
        + '  last_opened=' + (m.last_opened_at || '-'));
    }
  },

  tabs(name) { return daemonVerb('tabs', { session: name }, (r) => JSON.stringify(r, null, 2)); },
  request(name, rest) { return daemonVerb('request_tab', { session: name, tab: Number(rest[0]), wait: 0 }); },
  grant(name, rest) { return daemonVerb('grant', { session: name, tab: Number(rest[0]), actor: 'operator' }, (r) => 'granted: tab ' + r.tab + ' now ' + r.state); },
  commandeer(name, rest) { return daemonVerb('commandeer', { session: name, tab: Number(rest[0]), reason: rest[1] || undefined, actor: 'operator' }, (r) => 'commandeered: tab ' + r.tab + ' now ' + r.state); },
  release(name, rest) { return daemonVerb('release', { session: name, tab: Number(rest[0]) }, (r) => 'released: tab ' + r.tab + ' now ' + r.state); },
  snapshot(name, rest) { return daemonVerb('snapshot', { session: name, tab: Number(rest[0]) }, (r) => JSON.stringify(r, null, 2)); },
  content(name, rest) { return daemonVerb('content', { session: name, tab: Number(rest[0]) }, (r) => r.text); },
  fill(name, rest) { return daemonVerb('fill', { session: name, tab: Number(rest[0]), target: rest[1], value: rest.slice(2).join(' ') }, (r) => JSON.stringify(r)); },
  click(name, rest) { return daemonVerb('click', { session: name, tab: Number(rest[0]), target: rest[1] }, (r) => JSON.stringify(r)); },
  navigate(name, rest) { return daemonVerb('navigate', { session: name, tab: Number(rest[0]), url: rest[1] }, (r) => JSON.stringify(r)); },
  press_key(name, rest) { return daemonVerb('press_key', { session: name, tab: Number(rest[0]), key: rest[1] }, (r) => JSON.stringify(r)); },
  set_files(name, rest) {
    return daemonVerb('set_files', { session: name, tab: Number(rest[0]), target: 'input[type=file]', paths: (rest[1] || '').split(',').filter(Boolean) },
      (r) => JSON.stringify(r));
  },

  keymap() {
    const { loadKeymap, buildMenuSpec, MENU_SECTIONS } = require('../src/keymap.cjs');
    const km = loadKeymap(process.env.TERRARIUM_KEYMAP);
    console.log('config: ' + km.path + (km.loaded ? '' : '  (absent — defaults)'));
    for (const w of km.warnings) console.error('warning: ' + w);
    for (const item of buildMenuSpec(km.map, MENU_SECTIONS)) {
      if (item.type === 'separator') { console.log('  ---'); continue; }
      console.log('  ' + item.accelerators[0].padEnd(22) + item.label + '  [' + item.action + ']');
    }
  },

  items(name, rest) {
    if (!name) return usage();
    const d = sdir(name);
    if (!readManifest(d)) die('no such session: ' + name);
    const { renderItems } = require('../src/items');
    const items = renderItems(d, name, os.hostname());
    const text = items.map((x) => JSON.stringify(x)).join('\n') + (items.length ? '\n' : '');
    const oi = rest.indexOf('--out');
    if (oi >= 0 && rest[oi + 1]) fs.writeFileSync(rest[oi + 1], text);
    else process.stdout.write(text);
    console.error('proposed ' + items.length + ' memogarden item(s)'
      + (oi >= 0 && rest[oi + 1] ? ' -> ' + rest[oi + 1] : ''));
  },
};

const args = process.argv.slice(2);
const pos = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--root') ROOT = args[++i];
  else pos.push(args[i]);
}
const cmd = cmds[pos[0]];
if (!cmd) { usage(); process.exit(pos.length ? 1 : 0); }
cmd(pos[1], pos.slice(2));
