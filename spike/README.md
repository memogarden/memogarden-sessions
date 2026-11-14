# RFC-013 spike — two-controller co-control over one headed browser

Design: [RFC-013](../../plan/rfc_013_browser_session_host_v1.md) (root repo `plan/`).
This spike answers one question: **does per-tab operator⇄agent handover feel
right over stock Chrome + Playwright?** No schema is cut before its verdict.

## Run

```bash
# from the repo/worktree root
.venv/bin/python -m spike.demo_synthetic   # scripted two-controller scenario, asserts
.venv/bin/python -m spike.feel_test        # YOU are the operator; REPL in terminal
```

## What maps to RFC-013

| Spike piece | RFC-013 concept |
|---|---|
| `arbiter.py` — per-tab state machine, JSONL events | §5 invariants 1–5; the fact vocabulary dry-run |
| `arbiter.guarded()` — refuses input on operator-held tabs | agent-side gating; operator never locked out |
| `agent.read()` — ungated reads | introspection ≠ control: control gates input, not reads |
| `browser.py` — one window, N tabs, badge signaling | session entity; signaling, not jailing |
| `events.jsonl` (fact-shaped records) | Core facts, later — async history, local arbitration |

## Files

- `arbiter.py` — control states (`operator`/`agent` + pending request), named
  transition events (`agent_request`, `operator_grant`, `operator_seize`,
  `agent_release`, refusals), per-action input gating.
- `browser.py` — launches google-chrome-stable (pinned Playwright drives it),
  injects the control badge (re-injected on load).
- `agent.py` — agent behaviors: request, work chunks, ungated reads.
- `demo_synthetic.py` — scripted scenario + assertions against the event log.
- `feel_test.py` — human operator REPL: `send/grant/seize/status/quit`.
- `pages/` — local test pages (forms count their clicks; articles are read targets).
- `out/events.jsonl` — the transition record (gitignored).
