# memogarden-sessions

Browser Session Host — MemoGarden app that makes browser **sessions** first-class PIS
entities: per-session Chromium profiles (`user-data-dir`), lifecycle (dehydrate/rehydrate/cull),
operator⇄agent co-control, and download interception into Soil.

**Design:** [RFC-013](../plan/rfc_013_browser_session_host_v1.md) (accepted 2026-11-15;
invariants locked there — read it before writing code).

**Status:** spike validated 2026-11-15 (operator feel test) and merged to
`main` — `spike/` holds the proven co-control mechanics: per-tab arbiter
with fact-shaped JSONL events, tab-strip signaling via a shipped companion
extension, soft-lock pane with in-browser commandeer override, dual
dispatch paths (Input = physical, Runtime = agent-on-locked-tabs). Findings
and mechanism decisions are recorded in RFC-013 §12.

**Current era — Terrarium (the Electron session shell) + the bridge
daemon**, shipped as the `terrarium-sessions` package. Control is the
**two-verb model** (2026-11-30 operator redesign; RFC-013 §12.1
amendments): `use` and `release` over `open`/`held` with the operator
above the agent — an agent's `use` of an operator-held tab QUEUES for
auto-handover on their release; the operator's `use` of an agent-held tab
preempts instantly and returns to the agent on their release; agent input
is refused only on operator-held tabs. Surfaces: the `terrarium` JS CLI
(lifecycle + `use`/`release`), the python **`bridge_agent`** (agent verbs —
[`shell/skill/terrarium/SKILL.md`](shell/skill/terrarium/SKILL.md) is the
agent-facing doc), `memogarden_sessions.bridge_daemon` (the arbiter).
Mechanics of record: [`HANDOVER.md`](HANDOVER.md). The daemon-v0 stack
documented below is **LEGACY** (composition-stage CDP era, retiring; its
`send`/`grant`/`commandeer` verbs are its own, not the current model).

Key constraints (from RFC-013, see there for full list):

- Stock Chromium + pinned Playwright; **never fork the browser** — composition only.
- `--remote-debugging-pipe` only; the daemon is the sole CDP client.
- Control unit = tab; operator sovereignty; transitions are named facts.
- Live arbitration local in the daemon; Core is eventually-consistent history.
- Downloads → Soil as a second ingest path (same document/Evidence facts as gmail-importer).

## Lifecycle v0 (`memogarden_sessions`)

```bash
.venv/bin/python -m memogarden_sessions create finances
.venv/bin/python -m memogarden_sessions open finances                  # launches Chrome detached, returns
.venv/bin/python -m memogarden_sessions open finances https://bank.example   # optional initial URLs
.venv/bin/python -m memogarden_sessions close finances                 # dehydrates: cache purged, zero RSS
.venv/bin/python -m memogarden_sessions list
```

- Sessions root: `$MEMOGARDEN_SESSIONS_ROOT` (default `~/.local/share/memogarden/sessions/`).
  Each session dir = `profile/` (the dehydrated state itself) + `session.json` manifest
  (custody/runtime state only — never PIS truth) + `browser.log`.
- Chromium binary: `$MEMOGARDEN_CHROMIUM`, else the newest pinned Playwright build,
  else system chromium. Open builds only — branded Chrome is disqualified (RFC-013 §12.5).
- Reopen fidelity: `create` seeds "continue where you left off". `close` uses SIGTERM,
  which Chrome classifies as a crash, but restore works via the recovery path
  (verified); a graceful CDP `Browser.close` is deferred to the daemon phase.
- Single-flight: profile lock + pid/cmdline identity check; stale open state
  (crash) recovers automatically on the next command.
- Unit tests: `.venv/bin/python -m pytest tests/`
- Spike reference (co-control mechanics the daemon adopted): `spike/README.md`.

### Governed sessions (daemon v0) — LEGACY composition-stage stack

> Retiring: the CDP-era daemon (`memogarden_sessions daemon.py` + `cli.py
> --governed` + `agent_client.py`). Kept for the spike scenarios; the live
> control plane is `bridge_daemon` + the Terrarium shell (two-verb
> use/release — the verbs below belong to THIS stack, not the current one).

```bash
.venv/bin/python -m memogarden_sessions open finances --governed   # auto-spawns the daemon
.venv/bin/python -m memogarden_sessions tabs finances              # tab ids + control states
.venv/bin/python -m memogarden_sessions send finances 2            # agent requests a tab
.venv/bin/python -m memogarden_sessions grant finances 2           # operator approves
.venv/bin/python -m memogarden_sessions commandeer finances 2 --reason "why"  # operator override
.venv/bin/python -m memogarden_sessions release finances 2         # agent yields
.venv/bin/python -m memogarden_sessions daemon start               # foreground (debug)
.venv/bin/python -m memogarden_sessions daemon stop                # closes governed sessions
```

- Daemon = asyncio + async Playwright, one per user; unix socket
  `<root>/daemon.sock` (filesystem perms are the access control, no ports).
  Auto-spawned on the first `--governed` command; logs to `<root>/daemon.log`.
- Close semantics: SIGTERM to the MAIN browser process (the one without
  `--type=`; Chromium child processes also carry `--user-data-dir`) gives a
  complete crash-classified snapshot — restore verified. CDP teardown
  (context.close alone) is avoided; all programmatic closes are crash-
  classified by Chromium, only user window-close is "clean" (RFC-013 §12.6).
- Restore: `--restore-last-session` + adopted-at-launch tabs (restored tabs
  never fire "page" events — they exist before the subscription).
- Control events append to `<session>/events.jsonl` in fact shape (§12.1).
- Content-script signaling (strips/pane) works on http(s) pages; `file://`
  pages lack extension access, so no strips there (arbiter still works).

### Exhibit A scenario — login + 2FA handover (the co-control PROTOTYPE, legacy stack)

```bash
.venv/bin/python -m scenarios.exhibit_a            # interactive — you are the operator
.venv/bin/python -m scenarios.exhibit_a --auto     # operator steps scripted (mechanism smoke)
```

A mock bank (`scenarios/bank_mock.py`, local, credential-free: any non-empty
login, any 6-digit code) + a scripted agent exercising the daemon's agent
work verbs: `navigate`/`fill`/`click` (**gated** — refused on operator-held
tabs, `dispatch_refused` logged) and `content` (**ungated** introspection:
control gates input, not reads). The full handover loop: agent works the
login → releases at the 2FA wall → you type the code → `grant` back →
agent finishes. These verbs are PROVISIONAL — the scenario exists to decide
what the real agent API keeps. `AgentClient` (`memogarden_sessions/agent_client.py`)
carries no operator verbs by construction: agents request and yield;
grant/commandeer are operator-only.
