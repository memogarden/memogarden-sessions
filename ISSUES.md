# ISSUES — memogarden-sessions

**This tracker was drained into GitHub issues on 2026-11-30.** The repo was
published as memogarden/memogarden-sessions the same day; GitHub issues are
now the tracker of record. New findings go there, not here.

Mapping of the former in-repo sections:

| Former section | GitHub issue | Status at drain |
|---|---|---|
| 1. Held-state slice: input fencing + held banner + grant notification | [#9](https://github.com/memogarden/memogarden-sessions/issues/9) | fixed + live-verified 2026-11-29 |
| 2. Dispatch coverage: `navigate` + `press_key` + `set_files` | [#10](https://github.com/memogarden/memogarden-sessions/issues/10) | fixed + live-verified 2026-11-29 |
| 3. Client fixes: truthful fill, truthful snapshot, honest CLI output | [#11](https://github.com/memogarden/memogarden-sessions/issues/11) | fixed + live-verified 2026-11-29 |
| 4. URL-drop on non-http(s) schemes | [#13](https://github.com/memogarden/memogarden-sessions/issues/13) | open → fix in flight |
| 5. Session-lifecycle slice: live-verification findings | [#12](https://github.com/memogarden/memogarden-sessions/issues/12) | fixed 2026-11-29/30 |

Post-drain status note (added 2026-12-29): every issue mapped above is
CLOSED on GitHub — #9/#10/#11/#12 as archived-fixed, and #13 (the one
"open → fix in flight" row at drain) closed 2026-11-30T14:49Z the same
day. The table keeps the historical at-drain snapshot; GitHub remains
the tracker of record, and later work (the agent-surface lanes and the
2026-12-28 footgun analysis,
~/ngjunsiang/terrarium-surface-analysis-20261228/) tracked its findings
there, not in this file.

The original sections referenced the first cooperative-session field
review (an internal working note; F = agent-side finding, O = operator
observation) — that context is summarized inside each migrated issue.

Historical note kept for the record: statuses in the original file
flipped fixed→verified as chunks landed on 2026-11-29 evening (commits
a3712b5 → 48e17ee); all three fix clusters shipped in package 0.1.0-2.
Sections 1–3 predate the two-verb control redesign (1a08713, use/release)
— their request/grant/commandeer vocabulary is retired; the delivered
mechanisms persist under the new verbs.
