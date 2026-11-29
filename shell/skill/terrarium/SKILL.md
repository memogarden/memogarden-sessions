---
name: terrarium
description: Drive the Terrarium browser (memogarden-sessions session shell) — list tabs, request control with a reason, gated dispatch (snapshot/fill/click/content), release etiquette, custody/trajectory awareness. Use when asked to open, read, fill, click, or automate anything in a Terrarium session, or when the operator mentions "terrarium", "session shell", "bridge daemon", or asks for browser automation in a memogarden context.
---

# Terrarium — agent-driven browsing

Terrarium is the memogarden-sessions session shell: a browser whose
trajectory (pages visited, downloads captured, control transitions) is
recorded as first-class facts in the operator's memory system. Agents drive
it through the **bridge daemon** over unix sockets. Every control handover
is operator-governed — you request, they approve in the tab UI.

## Prerequisites

- **Bridge daemon running** (repo checkout):
  `python3 -m memogarden_sessions.bridge_daemon` — listens on
  `~/.local/share/memogarden/sessions/daemon.sock`; log at
  `~/.local/state/terrarium/bridge-daemon.log`. Restart-cheap: it owns no
  browser handles, so restarting it never disturbs open sessions. NOTE: it
  must be restarted after any daemon-side code change (a stale daemon
  split-brains control state).
- **A session open**: `terrarium open <name>` (or the operator's live
  window). Each open session exposes `shell.sock` in its directory.
- **Roots**: sessions live under `~/.local/share/memogarden/sessions/`
  (override: `$MEMOGARDEN_SESSIONS_ROOT`).

## The one rule

Control is operator-governed. You **request** and **yield**; `grant` and
`commandeer` are operator moves — the agent client has no such verbs *by
construction*. Always say WHY:
`request_tab <session> <tab> "<reason>"` — the reason appears in the
operator's tab UI (hover + grant flow). "Because I want to" is noise.

## Verbs

`PYTHONPATH=<sessions-checkout> python3 -m memogarden_sessions.bridge_agent <verb> …`
(or import `BridgeAgent` — same shape).

| Verb | Args | Gated? | Notes |
|---|---|---|---|
| `tabs` | session | no | list tabs (id, control state, url). **Always run first** — ids renumber across session restarts |
| `request_tab` | session tab [reason] | — | ask for control → state `pending`; operator grants (✓ in tab UI) |
| `snapshot` | session tab | no | interactive elements with refs (`e1`, `e2`, …) + page text (≤2000 chars). Your targeting map |
| `content` | session tab | no | full page text |
| `fill` | session tab ref value | **yes** | set a field (fires input/change events) |
| `click` | session tab ref | **yes** | click an element (scrolls into view) |
| `release` | session tab | — | yield control back. Do this when done |

- Gated = refused unless the tab is **agent-held** (granted to you).
  Refusals (`dispatch_refused`, `transition_refused`) are facts with
  reasons — read them; don't blind-retry.
- Targets: snapshot refs (`e3`) or raw CSS selectors. Refs die on
  navigation — re-snapshot after any page change.
- Introspection (`tabs`/`snapshot`/`content`) is ungated: you can always
  LOOK; acting requires the handover.

## Etiquette

1. **List before every control action.** Tab ids are not stable.
2. **Reason on every request.** It reaches the human; make it useful.
3. **Release promptly.** The operator may commandeer at any moment — that
   override is always legitimate; don't argue, re-request if needed.
4. **Privacy**: never read authenticated page content without the
   operator's ask (standing rule — page text goes into the transcript).
5. **Timeouts** ~10s per verb. A timed-out action may still have landed in
   the page — verify via `snapshot`/`content`; don't blind-retry.
6. **Downloads and visits are facts too**: your clicks capture custody
   artifacts the same as the operator's. You are building someone's memory
   — act like it.

## Known limitations (tell the operator, don't hide them)

- **Restored tabs** (session reopened) can hang `executeJavaScript` —
  prefer fresh tabs or probe with a cheap `content` first.
- **Single-frame walker**: iframe content is not reachable yet (CDP
  accessibility snapshot is the planned robust path).
- **Actor is client-asserted** (`agent`) — per-agent identity mapping is
  pending (RFC-010).
- Ghost-tab guard pending: a request against a stale tab id may be
  accepted by the arbiter but not exist in the shell — `tabs` first, always.

## Harness installation (this file is the template)

- Source of truth: `<memogarden-sessions>/shell/skill/terrarium/SKILL.md`.
- Packaged copy: `/usr/lib/terrarium/skill/SKILL.md` (`terrarium skill`
  prints the path).
- Harnesses install by **symlink** (stays current with the repo — no sync
  step). ZCode: `ln -s <repo>/shell/skill/terrarium ~/.zcode/skills/terrarium`
  and the same under `~/.agents/skills/`. Copy instead if your harness
  can't symlink; then re-copy after Terrarium updates.
