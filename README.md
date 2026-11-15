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

Next phase: the session daemon — session lifecycle (user-data-dir,
dehydrate/rehydrate), the daemon API as contract, and the Core schema
(session entities + lifecycle/control facts). The §10 verdict gate is
passed; schema work may now begin.

Key constraints (from RFC-013, see there for full list):

- Stock Chromium + pinned Playwright; **never fork the browser** — composition only.
- `--remote-debugging-pipe` only; the daemon is the sole CDP client.
- Control unit = tab; operator sovereignty; transitions are named facts.
- Live arbitration local in the daemon; Core is eventually-consistent history.
- Downloads → Soil as a second ingest path (same document/Evidence facts as gmail-importer).
