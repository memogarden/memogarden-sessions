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

  create <name> [--keep]   new session (profile/, custody dirs, manifest);
                           --keep opts out of cull --expired sweeps
                           (provider sessions whose login lives in the
                           profile — RFC-016)
  open <name> [url] [--background]
                           open the session in Terrarium (returns
                           immediately); --background shows the window
                           WITHOUT taking focus (agent-driven unparks;
                           presence stays signaled via the compositor)
  close <name>             SIGTERM the shell; waits for graceful save
  list                     sessions in the root
  sessions                 open the Session Manager window (alias: pick)
  items <name> [--out F]   render the memogarden items this session would drain
  skill                    print the agent-skill template path (install into your harness)
  keymap                   show the effective keyboard map + config path
  scopes                   show the scope-picker list + config path
                           (~/.config/terrarium/scopes.json)

  Lifecycle (session-per-task — RFC-013 §SESSION CONFIG):
  begin [--name N] [--label L] [--url U] [--task TADA_URL] [--scope SCOPE] [--no-open]
                        [--keep] [--background] [--pick-scope]
                        create + open a fresh session (auto-name
                        s-<YYYYMMDDHHMMSS> UTC, stdout = JSON summary);
                        --label sets a human display label (mutable live
                        without changing the session ID/natural key);
                        --task/--scope stamp the manifest (the drain turns
                        scope into fact scopes; task linkage rides the
                        memogarden CLI:
                        'memogarden link --session-name <name> <target-uuid>');
                        --pick-scope opens the GUI scope picker first
                        (cancel = no session; needs a display)
  dehydrate <name>         alias of close — park the session (tabs + profile saved)
  rehydrate <name> [url]   alias of open — restore the tab set
  label <name> [TEXT|--clear]
                           show, set, or clear the human display label;
                           refuses while open (rename from the Session Pill
                           in the window, or dehydrate first)
  scope <name> [SCOPE]     set (or clear with --clear) the session scope;
                           refuses while open (the shell owns the manifest)
  rename <old> <new>       rename a parked session (dir + manifest name
                           move together; refuses while open). The Core
                           natural key is the session NAME: the Core
                           entity keeps its old name; future drains
                           resolve under the new one. Claims/releases of
                           the reserved 'default' are legal here.
  cull <name> --yes        destroy profile/custody/events, keep only the
                           open-tab URL list (--force overrides the
                           undrained-downloads and recent-events guards)
  cull --expired <days> --yes   sweep dehydrated sessions idle >= N days

  --root <dir>             override the sessions root (or \$MEMOGARDEN_SESSIONS_ROOT)
  -h, --help, help         this usage

  Control plane (requires the bridge daemon running — it has no .venv of
  its own; it runs on the memogarden-api venv's interpreter with this repo
  on PYTHONPATH, see shell/skill/terrarium/SKILL.md for the exact line):

  Two verbs, one hierarchy (2026-11-30 redesign — you above agents):

  tabs <name>                        list tabs + control state
  use <name> <tab> [reason]          USE the tab exclusively. Open → yours;
                                     agent-held → takes over NOW (returns
                                     to the agent when you release);
                                     agent input is refused while you hold
  release <name> <tab>               let go — hands to a waiting agent,
                                     back to a preempted one, or opens
  snapshot <name> <tab>              a11y-ish element list (refs usable as targets)
  content <name> <tab>               page text
  fill <name> <tab> <ref|sel> <val>  agent dispatch (refused on YOUR held tabs)
  click <name> <tab> <ref|sel>       agent dispatch
  navigate <name> <tab> <url>        agent dispatch (in-place navigation)
  press_key <name> <tab> <key>       agent dispatch (real keystroke)
  set_files <name> <tab> <paths>     agent dispatch (file-input set)

  The agent's side is the python bridge client: use (open tabs = take
  immediately with a desktop ping to you; your tabs = queues for
  auto-handover on your release), release (or withdraw its queued ask).
`);
}

function die(msg) { console.error('terrarium: ' + msg); process.exit(1); }
// --flag VALUE / boolean --flag parsing for the lifecycle verbs (begin/cull/
// scope). Booleans: --no-open, --yes, --force, --clear. `allowed` is the
// verb's value-flag whitelist — unknown flags die (a typo'd --nme must not
// silently fall through to auto-name), and a value flag with a missing or
// --leading value dies too (`begin --task` must not silently skip the task).
function parseFlags(rest, allowed) {
  const flags = {}; const positional = [];
  const BOOL = new Set(['no-open', 'yes', 'force', 'clear', 'pick-scope', 'keep', 'background']);
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) {
      const key = rest[i].slice(2);
      if (BOOL.has(key)) { flags[key] = true; continue; }
      if (allowed && !allowed.has(key)) die('unknown flag: --' + key);
      const val = rest[i + 1];
      if (val === undefined || val.startsWith('--')) die('--' + key + ' needs a value');
      flags[key] = val;
      i++;
    } else positional.push(rest[i]);
  }
  return { flags, positional };
}
// Tada task ref → uid: accepts the site URL (.../i/<uuid>) or a bare uuid.
function parseTaskUid(ref) {
  const m = String(ref).match(/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/);
  if (!m) die('cannot parse a task uid from: ' + ref + ' (tada URL .../i/<uuid> or bare uuid expected)');
  return m[1].toLowerCase();
}
// GUI scope picker (src/picker.cjs) — the machinery behind `begin
// --pick-scope` and the "Begin New Scoped Session" desktop action. Spawns
// the picker as a SYNCHRONOUS child (the CLI must wait for the choice),
// reads the atomic choice file, and dies on cancel/failure BEFORE any
// session dir exists (validate-then-create). TERRARIUM_PICKER_BIN
// overrides the electron binary — the test hook (mirrors the keymap env
// pattern; tests stub the picker headlessly with it).
function pickScopeViaGui() {
  const pickerEntry = path.join(__dirname, '..', 'src', 'picker.cjs');
  const electronPath = process.env.TERRARIUM_PICKER_BIN
    || (() => { try { return require('electron'); } catch { return '/opt/terrarium/electron/terrarium'; } })();
  const choiceFile = path.join(os.tmpdir(), 'terrarium-scope-pick-' + process.pid + '-' + Date.now() + '.json');
  // Dedicated WM_CLASS (`terrarium-picker`, not `terrarium`) so KWin rules
  // targeting `terrarium` (e.g. minimize-on-birth for background sessions)
  // never hide the interactive picker dialog.
  const res = spawnSync(electronPath, [pickerEntry, '--out', choiceFile, '--class=terrarium-picker'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: electronGuiEnv(),
  });
  if (res.error) {
    die('scope picker failed to launch (' + res.error.message + ') — pass --scope SCOPE instead');
  }
  if (res.status !== 0) {
    const detail = res.stderr ? res.stderr.toString().trim().split('\n').slice(-1)[0] : '';
    die(detail
      ? 'scope picker reports: ' + detail
      : 'scope picker cancelled — no session created (or pass --scope SCOPE)');
  }
  let choice = null;
  try { choice = JSON.parse(fs.readFileSync(choiceFile, 'utf8')); } catch { /* fall through */ }
  try { fs.unlinkSync(choiceFile); } catch { /* best effort */ }
  if (!choice || typeof choice !== 'object' || !('scope' in choice)) {
    die('scope picker returned no choice — pass --scope SCOPE instead');
  }
  const label = typeof choice.label === 'string' ? normalizeLabel(choice.label) : null;
  return { scope: choice.scope, label };
}
// GUI-spawn env: the CLI itself often runs under ELECTRON_RUN_AS_NODE=1
// (the shell's Ctrl+N / Session Pill menu and the Session Manager spawn the
// CLI via the electron binary as plain node). The electron binary inherits
// the calling env, so without stripping the flag here the "GUI" child also
// boots as plain node, tries to execute the app DIRECTORY as a script, and
// dies instantly-silently (stdio: 'ignore') — found live 2026-12-01 when
// the Session Manager's open/New/Scoped buttons and the Session Pill's
// New/Load menu items did nothing on 0.1.0-18. Taskbar actions and terminal
// `terrarium` calls were unaffected (plain-node wrapper, clean env).
function electronGuiEnv() {
  const { ELECTRON_RUN_AS_NODE: _strip, ...env } = process.env;
  return env;
}

// Agent-facing begin summary: everything the memogarden CLI linkage needs.
function beginSummary(name, m) {
  return {
    name,
    label: m.label || null,
    dir: path.join(ROOT, name),
    natural_key: { source: 'memogarden-sessions', session: name, machine: m.machine },
    task: m.task || null,
    scope: m.scope || null,
    state: m.state,
  };
}

// Cull helpers — PARTIAL_SUFFIXES mirrors items.cjs (drain parity: partial
// downloads are not artifacts yet, so they don't block a cull). The events
// grace is 2× the hourly ingest cadence: events.jsonl is probe-drained in
// full each run (no local watermark), so file recency is the honest local
// proxy for "these lines may not have drained yet".
const CULL_PARTIAL_SUFFIXES = ['.crdownload', '.part', '.tmp'];
const CULL_EVENTS_GRACE_MS = 2 * 60 * 60 * 1000;

function undrainedArtifacts(d, sub) {
  try {
    return fs.readdirSync(path.join(d, sub))
      .filter((n) => !n.startsWith('.'))
      .filter((n) => !CULL_PARTIAL_SUFFIXES.some((s) => n.endsWith(s)));
  } catch { return []; }
}

function recentEvents(d) {
  try {
    const st = fs.statSync(path.join(d, 'events.jsonl'));
    return st.size > 0 && (Date.now() - st.mtimeMs) < CULL_EVENTS_GRACE_MS;
  } catch { return false; }
}

function cullOne(sessionName, flags, sweepNote) {
  const d = sdir(sessionName);
  const m = readManifest(d);
  if (!m) die('no such session: ' + sessionName);
  // The reserved link-handoff session outlives explicit culls: culling it
  // breaks external link opens until the next click auto-recreates it
  // (--force is the escape; sweep callers never reach this — cullExpired
  // skips the reserved name first).
  if (isReservedDefault(sessionName) && !flags.force) {
    die("'" + RESERVED_DEFAULT + "' is the reserved link-handoff session (the"
      + ' desktop entry hands every external link click to it) — culling it'
      + ' breaks external link opens until the next click auto-recreates it;'
      + ' pass --force to cull anyway');
  }
  if (m.state === 'open' && pidReallyAlive(m.pid)) die('session is open — dehydrate first');
  if (m.state === 'culled') {
    if (sweepNote) return false;
    die('already culled: ' + sessionName);
  }
  if (!flags.yes) die('cull is destructive (profile, custody, events) — pass --yes');
  for (const sub of ['downloads', 'screenshots']) {
    const real = undrainedArtifacts(d, sub);
    if (real.length && !flags.force) {
      const msg = sub + '/ holds ' + real.length + ' undrained artifact(s)'
        + ' — drain first (ingest timer) or pass --force';
      if (sweepNote) { console.error('skipped ' + sessionName + ': ' + msg); return false; }
      die(msg);
    }
  }
  if (recentEvents(d) && !flags.force) {
    const msg = 'events.jsonl changed within the last drain window (~2h)'
      + ' — culling loses undrained trajectory events; wait for the ingest'
      + ' timer or pass --force';
    if (sweepNote) { console.error('skipped ' + sessionName + ': ' + msg); return false; }
    die(msg);
  }
  const tabs = (Array.isArray(m.tabs) ? m.tabs : []).map((t) => {
    const entries = Array.isArray(t.entries) ? t.entries : [];
    const active = (t.index != null && entries[t.index]) || entries[entries.length - 1] || null;
    return { url: (active && active.url) || null, title: (active && active.title) || null };
  });
  const next = {
    name: m.name,
    created_at: m.created_at,
    machine: m.machine,
    state: 'culled',
    culled_at: new Date().toISOString().replace(/Z$/, '+00:00'),
    shell: m.shell,
    seq: m.seq || 0,
    pid: null,
    label: m.label || null,
    tabs,
    scope: m.scope ?? null,
    task: m.task ?? null,
    last_opened_at: m.last_opened_at ?? null,
    last_closed_at: m.last_closed_at ?? null,
  };
  for (const p of ['profile', 'downloads', 'screenshots', 'events.jsonl', 'shell-argv.log', 'shell.sock']) {
    fs.rmSync(path.join(d, p), { recursive: true, force: true });
  }
  writeManifest(d, next);
  console.log('culled ' + sessionName + ' — ' + tabs.length + ' tab url(s) preserved');
  return true;
}

function cullExpired(flags) {
  const days = Number(flags.expired);
  if (!Number.isFinite(days) || days <= 0) die('--expired needs a positive day count');
  if (!flags.yes) die('cull --expired is destructive — pass --yes');
  const cutoff = Date.now() - days * 86400000;
  if (!fs.existsSync(ROOT)) return console.log('(no sessions root at ' + ROOT + ')');
  let n = 0;
  for (const name of fs.readdirSync(ROOT).sort()) {
    try { if (!fs.statSync(path.join(ROOT, name)).isDirectory()) continue; } catch { continue; }
    if (isReservedDefault(name)) continue; // reserved link-handoff session never sweeps
                                           // (belt for keep-less legacy copies of it)
    const m = readManifest(path.join(ROOT, name));
    if (!m || m.state !== 'dehydrated') continue; // open/culled never sweep
    if (m.keep) continue; // keep-flagged sessions never sweep (RFC-016 §5 —
                          // the profile IS the login; sweeping it destroys
                          // the WhatsApp linked-device login)
    const closed = m.last_closed_at ? Date.parse(m.last_closed_at) : NaN;
    if (!Number.isFinite(closed) || closed > cutoff) continue; // can't date it → don't cull it
    if (cullOne(name, flags, true)) n++;
  }
  console.log('culled ' + n + ' session(s) idle >= ' + days + 'd');
}

// The reserved link-handoff session. The desktop entry
// (packaging/terrarium.desktop) Exec hands EVERY external link click to
// `terrarium open default %u` — that name is system interface, not a
// user-choosable label. Case-insensitive: JS names are case-sensitive, so
// an unguarded `Default` would mint a shadow dir the Python store's NAME_RE
// then rejects (inconsistent halves). Guards: create/begin refuse minting
// it, open normalizes case-variants onto it, cullOne refuses it without
// --force, cullExpired skips it.
const RESERVED_DEFAULT = 'default';
function isReservedDefault(name) {
  return String(name).toLowerCase() === RESERVED_DEFAULT;
}
function dieReserved() {
  die("'" + RESERVED_DEFAULT + "' is reserved for the link-handoff session"
    + ' (terrarium open ' + RESERVED_DEFAULT + ' <url>) — pick another name');
}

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
const { normalizeLabel, MAX_LABEL_LEN } = require('../src/session-meta.cjs');
// omnibox semantics for the incoming URL — bare local paths (`/x`, `~/x`,
// how KIO hands a desktop Exec its %u) become file:// here, at the single
// CLI spawn seam, so the shell never sees a raw path (its argv extraction
// is scheme-shaped-only by design).
const { toURL } = require('../src/urlnorm.cjs');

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
  create(name, opts) {
    if (!name) return usage();
    // Minting the reserved name is refused everywhere EXCEPT open's
    // auto-create (allowReserved) — the one sanctioned minter.
    if (isReservedDefault(name)
      && !(opts && !Array.isArray(opts) && opts.allowReserved)) dieReserved();
    const d = sdir(name);
    if (fs.existsSync(d)) die('session exists: ' + name);
    // --keep: the session opts out of `cull --expired` sweeps (RFC-016 §5 —
    // a provider session whose login lives in the profile must never be
    // swept; the sweep destroys the profile and the WhatsApp linked-device
    // login with it).
    const rest = Array.isArray(opts) ? opts : [];
    const keep = Array.isArray(opts) ? rest.includes('--keep') : !!(opts && opts.keep);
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
      scope: null,
      task: null,
      keep: keep ? true : null,
    });
    (opts && !Array.isArray(opts) && opts.quiet ? console.error : console.log)('created ' + d);
  },

  // BEGIN — the session-per-task entry point: create (+task/scope stamps)
  // then open. Prints a JSON summary carrying the natural key so the agent
  // can feed `memogarden link --session-name <name> <target-uuid>` directly.
  // The shell stays credential-free: NO Core calls here — manifest stamps
  // only; the drain turns scope into fact scopes, and task linkage is a
  // Core user_relation written by the memogarden CLI. Human progress goes
  // to stderr so stdout is pure JSON for callers.
  begin(name, rest) {
    // The generic dispatch fills the `name` slot with the first token —
    // for a flag-led invocation (`begin --task …`) that IS a flag, so
    // parse the full span.
    const { flags, positional } = parseFlags(
      [name, ...(rest || [])].filter((a) => a !== undefined),
      new Set(['name', 'label', 'url', 'task', 'scope', 'keep', 'background']));
    let sessionName = flags.name || positional[0];
    if (!sessionName) {
      const base = 's-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      sessionName = base;
      for (let n = 2; fs.existsSync(sdir(sessionName)); n++) sessionName = base + '-' + n;
    }
    // Reserved-name refusal — auto-names can't hit it ('s-…' never equals
    // 'default'), so only the explicit path checks.
    if (isReservedDefault(sessionName)) dieReserved();
    const d = sdir(sessionName);
    if (fs.existsSync(d)) {
      die('session exists: ' + sessionName + ' — pass --name <new-name>');
    }
    // Validate BEFORE create: a bad task ref, scope, or label must leave no
    // half-made session directory behind.
    const taskUid = flags.task ? parseTaskUid(flags.task) : null;
    let scope = null;
    if (flags.scope) {
      scope = String(flags.scope).trim();
      if (!scope || scope.length > 200) die('scope must be a non-empty label (≤200 chars)');
    }
    let label = null;
    if (flags.label !== undefined) {
      const raw = String(flags.label).trim();
      if (!raw || raw.length > MAX_LABEL_LEN) die('label must be non-empty (≤' + MAX_LABEL_LEN + ' chars)');
      label = normalizeLabel(raw);
    }
    // --pick-scope: the GUI chooser decides the scope (or null = triage)
    // and optionally a human label. Runs AFTER the explicit --scope check
    // (explicit wins) and BEFORE create — a cancel or picker failure exits
    // here, leaving no session directory behind.
    if (flags['pick-scope'] && !scope) {
      const picked = pickScopeViaGui();
      scope = picked.scope;
      if (scope !== null) {
        scope = String(scope).trim();
        if (!scope || scope.length > 200) die('picked scope must be a non-empty label (≤200 chars)');
      }
      if (!label && picked.label) label = picked.label;
    }
    cmds.create(sessionName, { quiet: true, keep: !!flags['keep'] });
    const m = readManifest(d);
    if (taskUid) m.task = { source: 'tada', source_id: taskUid, url: flags.task };
    if (scope) m.scope = scope;
    if (label) m.label = label;
    writeManifest(d, m);
    if (!flags['no-open']) {
      cmds.open(sessionName, flags.url ? [flags.url] : [], { quiet: true, background: !!flags['background'] });
      // The shell flips the manifest to open asynchronously (~1s after
      // spawn); give it a moment so the summary reports reality instead
      // of the spawn race (found live 2026-11-29: summary said
      // dehydrated while the window was up).
      for (let i = 0; i < 15; i++) {
        const cur = readManifest(d);
        if (cur && cur.state === 'open') break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      }
    }
    console.log(JSON.stringify(beginSummary(sessionName, readManifest(d))));
  },

  // LABEL — set/clear the session's human display label while dehydrated.
  // Unlike `name` (the directory + Core natural key), `label` is purely a
  // mutable display name. While open, the shell owns the manifest — rename
  // live from the Session Pill instead.
  label(name, rest) {
    if (!name) return usage();
    const d = sdir(name);
    const m = readManifest(d);
    if (!m) die('no such session: ' + name);
    const { flags, positional } = parseFlags(rest || [], new Set());
    if (!flags.clear && !positional.length) {
      return console.log('label for ' + name + ': ' + (m.label || '(none)'));
    }
    if (m.state === 'open' && pidReallyAlive(m.pid)) {
      die('session is open — rename from the Terrarium Session Pill or dehydrate first');
    }
    if (flags.clear) {
      m.label = null;
      writeManifest(d, m);
      return console.log('label cleared for ' + name);
    }
    const raw = positional.join(' ').trim();
    if (!raw || raw.length > MAX_LABEL_LEN) {
      die('label must be non-empty (≤' + MAX_LABEL_LEN + ' chars)');
    }
    const val = normalizeLabel(raw);
    m.label = val;
    writeManifest(d, m);
    console.log('label for ' + name + ': ' + val);
  },

  // SCOPE — set/clear the session's scope stamp while dehydrated. Scope
  // semantics live in the drain (sessions-importer): facts from this
  // session are born into this scope; the Session entity itself stays
  // null-scoped (config, not content — session_entity rule).
  scope(name, rest) {
    if (!name) return usage();
    const d = sdir(name);
    const m = readManifest(d);
    if (!m) die('no such session: ' + name);
    if (m.state === 'open' && pidReallyAlive(m.pid)) {
      die('session is open — the shell owns the manifest while open; dehydrate first');
    }
    const { flags, positional } = parseFlags(rest || [], new Set());
    if (flags.clear) {
      delete m.scope;
      writeManifest(d, m);
      return console.log('scope cleared for ' + name);
    }
    const val = positional[0];
    if (!val) {
      return console.log('scope for ' + name + ': ' + (m.scope || '(none)'));
    }
    const s = String(val).trim();
    if (!s || s.length > 200) die('scope must be a non-empty label (≤200 chars)');
    m.scope = s;
    writeManifest(d, m);
    console.log('scope for ' + name + ': ' + s);
  },

  // RENAME — move a parked session to a new name: the directory and the
  // manifest name field move together (fs.renameSync, then the manifest
  // via the atomic writeManifest); label/scope/task/keep/tabs/events ride
  // along untouched. Session names are the Core natural key
  // ({source, session, machine}), so this is a deliberate, guarded
  // operation: the Core Session entity keeps its old name, future drains
  // resolve under the new one. The reservation on 'default' guards MINTING
  // (create/begin) only — rename legally claims AND releases the reserved
  // name (the operator's paired-rename lane swap); the cull guards on the
  // reserved NAME still apply afterwards.
  rename(old, rest) {
    const name = rest[0];
    if (!old || !name) return usage();
    const dOld = sdir(old);
    const mOld = readManifest(dOld);
    if (!mOld) die('no such session: ' + old);
    const dNew = sdir(name);
    if (fs.existsSync(dNew)) die('session exists: ' + name);
    if (old === name) die('rename needs two different names');
    // neither half may be open: the shell owns the manifest while open and
    // bakes paths into the running process
    if (mOld.state === 'open' && pidReallyAlive(mOld.pid)) die('session is open — dehydrate first');
    fs.renameSync(dOld, dNew);
    const m = readManifest(dNew);
    m.name = name;
    writeManifest(dNew, m);
    console.log('renamed ' + old + ' -> ' + name);
    console.log('note: the Core Session entity under ' + old + ' persists;'
      + ' future drains resolve under ' + name);
  },

  // CULL — destroy profile/custody/events, keep only the open-tab URL
  // list (state='culled'). Post-drain cull is lossless (artifacts live in
  // the AttachmentStore, facts are committed); the undrained-downloads
  // guard covers the presence-as-queue window, and events.jsonl is
  // guarded by drain-window recency (probe-drained in full each run —
  // recency is the honest local proxy for undrained lines). Rehydration
  // of a culled session reopens the URL list as fresh tabs (tabs.cjs
  // flat restore).
  cull(name, rest) {
    const { flags, positional } = parseFlags(
      [name, ...(rest || [])].filter((a) => a !== undefined),
      new Set(['expired']));
    if (flags.expired !== undefined) {
      return cullExpired(flags);
    }
    const sessionName = positional[0] || name;
    if (!sessionName || sessionName.startsWith('--')) return usage();
    cullOne(sessionName, flags, null);
  },

  open(name, rest, opts) {
    if (!name) return usage();
    const quiet = opts && opts.quiet;
    const say = quiet ? console.error : console.log;
    // Case-variants of the reserved name normalize onto the reserved
    // session (`open Default <url>` hands the link to standing 'default'),
    // never an uppercase-shadow dir. Exact-lowercase behaves unchanged.
    let sessionName = name;
    if (isReservedDefault(name) && name !== RESERVED_DEFAULT) {
      sessionName = RESERVED_DEFAULT;
      console.error('note: ' + name + ' is reserved case-insensitively'
        + ' — opening the link-handoff session ' + RESERVED_DEFAULT);
    }
    const d = sdir(sessionName);
    let m = readManifest(d);
    if (!m) {
      // Browser convenience: link-opening must never demand a prior create.
      // The standing session mints keep:true — cull --expired can never
      // sweep the link-handoff target out from under the desktop entry.
      console.error('auto-creating session ' + sessionName);
      cmds.create(sessionName, { quiet: true, allowReserved: true, keep: true });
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
    // TERRARIUM_SHELL_BIN overrides it (test hook — mirrors
    // TERRARIUM_PICKER_BIN; the open-spawn is otherwise unstubable).
    const electronPath = process.env.TERRARIUM_SHELL_BIN
      || (() => { try { return require('electron'); } catch { return '/opt/terrarium/electron/terrarium'; } })();
    // --background (issue #3): agent-driven opens must not steal the
    // operator's focus — the shell shows the window without taking focus
    // (showInactive; presence stays signaled via the compositor).
    // Flags ride WITH the url: strip them so restArr[0] stays the
    // positional url even for `open <name> --background <url>` (#3
    // lookover — '--background' was winning the --mg-url slot and the
    // real url was dropped).
    const restArr = (Array.isArray(rest) ? rest : (rest || [])).filter((a) => a !== '--background');
    const background = Array.isArray(opts) ? false : !!(opts && opts.background)
      || (Array.isArray(rest) ? rest : (rest || [])).includes('--background');
    // Issue #27 class split: background opens claim `terrarium-bg` so host
    // compositor rules (e.g. KWin minimize-on-birth) belt ONLY background
    // sessions, while foreground operator opens stay `terrarium` and raise
    // cleanly into the foreground.
    const wmClass = background ? 'terrarium-bg' : 'terrarium';
    const args = [path.join(__dirname, '..'), '--mg-session', sessionName, '--mg-root', ROOT, '--class=' + wmClass];
    if (background) args.push('--mg-background');
    if (restArr[0]) args.push('--mg-url', toURL(restArr[0]));
    const child = spawn(electronPath, args, {
      detached: true,
      stdio: 'ignore',
      env: electronGuiEnv(),
    });
    child.unref();
    say((forwarding ? 'forwarded to ' : 'opening ') + sessionName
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
        + (m.scope ? ' scope=' + m.scope : '')
        + (m.keep ? ' [keep]' : '')
        + ' downloads=' + dl
        + '  last_opened=' + (m.last_opened_at || '-')
        + (m.label ? '  label=' + JSON.stringify(m.label) : ''));
    }
  },

  tabs(name) { return daemonVerb('tabs', { session: name }, (r) => JSON.stringify(r, null, 2)); },
  // use/release — the two control verbs (2026-11-30 redesign). use takes
  // effect immediately; an open tab becomes yours (agent input refused),
  // an agent-held tab is preempted and returns to the agent on release.
  use(name, rest) {
    return daemonVerb('use', { session: name, tab: Number(rest[0]), actor: 'operator', reason: rest[1] },
      (r) => 'in use by you: tab ' + r.tab + (r.outcome === 'preempt' ? ' (taken over — it returns to the agent when you release)' : ''));
  },
  release(name, rest) {
    return daemonVerb('release', { session: name, tab: Number(rest[0]), actor: 'operator' },
      (r) => 'released: tab ' + r.tab + (r.to === 'agent' ? ' → agent' : ' → open'));
  },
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

  // SCOPES — render the picker's effective list (pure-module doctrine:
  // "edit file + restart" — here not even that, the picker reads it fresh
  // on every begin). The operator's steering wheel for where GUI-born
  // sessions can land; see scopes.cjs for the config contract.
  scopes() {
    const { loadScopes } = require('../src/scopes.cjs');
    const sc = loadScopes(process.env.TERRARIUM_SCOPES);
    console.log('config: ' + sc.path + (sc.loaded ? '' : '  (absent — empty list)'));
    for (const w of sc.warnings) console.error('warning: ' + w);
    if (!sc.scopes.length) console.log('  (no scopes configured — picker offers free text + triage)');
    for (const s of sc.scopes) console.log('  ' + s);
  },

  sessions() {
    const pickerEntry = path.join(__dirname, '..', 'src', 'sessions-picker.cjs');
    const electronPath = process.env.TERRARIUM_PICKER_BIN
      || (() => { try { return require('electron'); } catch { return '/opt/terrarium/electron/terrarium'; } })();
    const args = [pickerEntry, '--root', ROOT, '--class=terrarium-picker'];
    const child = spawn(electronPath, args, {
      detached: true,
      stdio: 'ignore',
      env: electronGuiEnv(),
    });
    child.unref();
    console.log('opening session manager (pid ' + child.pid + ')');
  },

  items(name, rest) {
    if (!name) return usage();
    const d = sdir(name);
    if (!readManifest(d)) die('no such session: ' + name);
    const { renderItems } = require('../src/items.cjs');
    // machine comes from the manifest (drain parity) — hostname is only
    // the fallback for pre-machine manifests (found by the parity test:
    // the drain reads manifest.machine, the CLI used to label hostname).
    const machine = (readManifest(d) || {}).machine || os.hostname();
    const items = renderItems(d, name, machine);
    const text = items.map((x) => JSON.stringify(x)).join('\n') + (items.length ? '\n' : '');
    const oi = rest.indexOf('--out');
    if (oi >= 0 && rest[oi + 1]) fs.writeFileSync(rest[oi + 1], text);
    else process.stdout.write(text);
    console.error('proposed ' + items.length + ' memogarden item(s)'
      + (oi >= 0 && rest[oi + 1] ? ' -> ' + rest[oi + 1] : ''));
  },
};

// Lifecycle vocabulary aliases — dehydration IS close (tab set serialized,
// caches purged, state='dehydrated'); rehydration IS open (restore + honor
// incoming URL). Same code path on purpose: one lifecycle, two names.
cmds.dehydrate = (name, rest) => cmds.close(name, rest);
cmds.rehydrate = (name, rest) => cmds.open(name, rest);
cmds.pick = () => cmds.sessions();

const args = process.argv.slice(2);
const pos = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--root') ROOT = args[++i];
  else pos.push(args[i]);
}
// Help everywhere (issue #14): bare invocation, -h/--help, or `help` —
// all print usage and exit 0, wherever they appear in the tail.
if (!pos.length || pos[0] === '-h' || pos[0] === '--help' || pos[0] === 'help') {
  usage();
  process.exit(0);
}
if (pos[0].startsWith('-')) {
  usage();
  console.error('\nterrarium: unknown option: ' + pos[0]);
  process.exit(1);
}
const cmd = cmds[pos[0]];
if (!cmd) { usage(); console.error('\nterrarium: unknown verb: ' + pos[0]); process.exit(1); }
// Session-name guard (issue #14): a leading-dash arg in the name slot is
// almost always a mistyped flag — `terrarium open --help` must not mint
// and LAUNCH a session named "--help" (it did, live 2026-11-30). One
// shared guard across the name-taking verbs; begin/cull parse their own
// flags (--name N / --expired) and keep their own guards.
const NAME_FIRST = new Set([
  'create', 'open', 'close', 'dehydrate', 'rehydrate', 'label', 'scope', 'rename', 'items',
  'tabs', 'use', 'release', 'snapshot', 'content', 'fill', 'click',
  'navigate', 'press_key', 'set_files',
]);
if (NAME_FIRST.has(pos[0]) && pos[1] && pos[1].startsWith('-')) {
  usage();
  console.error('\nterrarium: "' + pos[0] + '" takes a session name — "' + pos[1]
    + '" looks like a flag (leading-dash session names are refused)');
  process.exit(1);
}
cmd(pos[1], pos.slice(2));
