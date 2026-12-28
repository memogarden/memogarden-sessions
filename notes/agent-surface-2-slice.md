# Agent-surface lane #2 — record of record (2026-12-29)

Scope: execution of the 2026-12-28 terrarium agent-surface footgun-analysis
handoff (`~/ngjunsiang/terrarium-surface-analysis-20261228/handoff.md` —
FG-1..FG-14 catalog + improvement list) plus the operator's horizontal-drag
addendum (tab click-to-drag reorder moves on the HORIZONTAL axis only,
Chrome parity). Per-slice specs are durable on disk at
`~/ngjunsiang/terrarium-surface-analysis-20261228/spec-slice{1..7}-*.md`.
Commit tails `[agent-surface-2]`; nothing pushed by slice agents — the
parent reviewed and merged. ALL SEVEN SLICES LANDED: sessions main da08032.

## Slices (merge commits)

1. `14ed418` — horizontal-only tab drag (slice 2, operator addendum).
2. `e51885e` + `3b8f724` — docs-day SKILL.md contract + daemon log hygiene
   (slice 1: live log path, .stale rename, UTC timestamps, verb rows,
   Recipes card).
3. `63a2a50` — sessions verb ROOT-scan union (slice 3, FG-14 listing half)
   + save_page result enrichment (handoff #8, FG-7).
4. `6c342a8` — drain_status verb + structured trigger_drain return (slice
   4, FG-4+FG-5; staged files = the fact-minted confirmation channel).
5. `da08032` — batch-aware download annotations (slice 5, FG-2): per-tab
   FIFO queue, cap 16, arm-order attribution.
6. `e5ab687` (ROOT repo) — importer auto File→PageVisit originated_from at
   import (slice 6, FG-8) + relations.md/importer-README docs.
7. `f6a5ec1` (api) + `5f43d22` (system) + `c10bd8c` (client) — /mg query
   read plane (slice 7, FG-1): limit/offset aliases canonical-wins, cap
   100→500, uuid-DESC tiebreak for stable walks.

## Recon re-scopes (analysis claim → recon-verified truth)

- FG-1: not a "20-row hard cap, limit ignored" — the request model had NO
  limit/offset keys; pydantic silently dropped the unknown keys. Alias
  acceptance turns silent misbehavior into correct behavior; fact-lane
  metadata filters already worked (undocumented).
- FG-4: already half-built api-side — authoritative run state existed
  (GET /providers/<name>/runs); the slice added the LOCAL daemon half and
  the recipe points api-ward. No api changes.
- FG-11: already fixed in code — new_tab DOES return {tab, control}; the
  stale SKILL row ("run `tabs` after") was the defect, fixed docs-side.
- FG-7: one-line enrichment — custody already stats+shas the main file;
  the verb return just didn't carry it.

## Verification protocol

The parent re-ran each slice's gates (py/js suites, smokes) before every
merge; slice agents ran their pinned suites in their own worktrees first.

## Ratified deviations (beyond the written spec, parent-accepted)

- Slice 6: resources get PageVisit edges too — every held file of a
  save_page capture gets page provenance (spec v1 scoped the main File).
- Slice 7: the delta path gained the same uuid-DESC tiebreak (spec named
  entity + fact lanes); mg_client raised its own request cap le=100→le=500
  to mirror the server (spec ordered docstrings only).
- Slice 5: two now-false clauses in the SPA-artifact-export recipe
  corrected in place (spec pinned only the annotate_next_download row).

## Missed-commit incident (slice 1)

Merge `e51885e`'s message claimed the docs-day SKILL.md contract landed;
the merge actually carried only the log-hygiene half (`5f4dea6`) — the
docs commit `b49473e` was left unmerged, and the slice-3 agent's
SKILL.md-vs-code cross-check caught the gap; repaired by merge `3b8f724`
(the missed parent). Lesson: a merge commit's message is a claim, not
evidence — verify the merged tree contains the claimed content.

## Parked (open, not built this lane)

#9 fetch binary mode / cap raise; #10 L minting surface (File-mint lane,
relation-mint API, artifact delete/replace); #11 lazy-load helpers;
trigger-key read-grant widening; composite (type,created_at,uuid) index
(EXPLAIN QUERY PLAN follow-up); annotation pattern-matching arm.

Go-live: slices 6+7 wait for the api restart; shell JS + SKILL arrive at
the next natural dehydrate/rehydrate or the -40 install (HANDOVER's top
section carries current state).
