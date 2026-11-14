# memogarden-sessions

Browser Session Host — MemoGarden app that makes browser **sessions** first-class PIS
entities: per-session Chromium profiles (`user-data-dir`), lifecycle (dehydrate/rehydrate/cull),
operator⇄agent co-control, and download interception into Soil.

**Design:** [RFC-013](../plan/rfc_013_browser_session_host_v1.md) (accepted 2026-11-15;
invariants locked there — read it before writing code).

**Status:** unscaffolded. Next step is the §10 spike: one headed Chromium over
`--remote-debugging-pipe`, daemon as sole CDP client, two synthetic controllers exercising
per-tab control states. No schema work before the spike verdict.

Key constraints (from RFC-013, see there for full list):

- Stock Chromium + pinned Playwright; **never fork the browser** — composition only.
- `--remote-debugging-pipe` only; the daemon is the sole CDP client.
- Control unit = tab; operator sovereignty; transitions are named facts.
- Live arbitration local in the daemon; Core is eventually-consistent history.
- Downloads → Soil as a second ingest path (same document/Evidence facts as gmail-importer).
