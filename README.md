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

Next phase: the session daemon — the daemon API as contract, and the Core
schema (session entities + lifecycle/control facts). **Lifecycle v0 is
built** (below); the §10 verdict gate is passed; schema work may begin.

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
- Spike reference (co-control mechanics the daemon will adopt): `spike/README.md`.
