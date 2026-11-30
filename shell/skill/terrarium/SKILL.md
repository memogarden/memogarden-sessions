---
name: terrarium
description: Drive the Terrarium browser (memogarden-sessions session shell) — list tabs, request control with a reason, gated dispatch (snapshot/fill/click/content), release etiquette, custody/trajectory awareness. Use when asked to open, read, fill, click, or automate anything in a Terrarium session, or when the operator mentions "terrarium", "session shell", "bridge daemon", or asks for browser automation in a memogarden context.
---

# Terrarium — agent-driven browsing

Terrarium is the memogarden-sessions session shell: a browser whose
trajectory (pages visited, downloads captured, control transitions) is
recorded as first-class facts in the operator's memory system. Agents drive
it through the **bridge daemon** over unix sockets. Control handovers are
operator-governed: you request (they approve in the tab UI) or claim
unclaimed tabs directly (a desktop notification pings them instead).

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

Control is operator-governed. Your acquisition paths, in order of
politeness:

1. **`request_tab`** — ask and BLOCK until they approve in the tab UI
   (or `terrarium grant`). For planned handovers ("for the form fill
   after your login") — the request marks the tab amber, a claim on
   future use.
2. **`claim`** — take an UNCLAIMED tab immediately, no grant round-trip
   (2026-11-30 operator grant of this path). The shell pings the
   operator's desktop on your behalf — you don't wait, but you ARE
   visible. Use it when the operator has already told you to go work in
   a session; don't use it to sneak up on a tab they're actively using
   (they can commandeer mid-keystroke, and you'll corrupt each other's
   work). Still say WHY: the `reason` lands in the notification AND the
   custody fact.

`grant` and `commandeer` remain operator moves — the agent client has no
such verbs *by construction*. **Operator-CLAIMED tabs** (📌 in the strip)
refuse BOTH `request_tab` and `claim` — that pin is the operator's
grab-proof guarantee. Read the refusal, don't retry; ask the operator to
unclaim if the task genuinely needs that tab.

The reason discipline is unchanged: `reason` appears in the operator's
tab UI (hover + grant flow) **and stays on the held banner** while they
watch you work. "Because I want to" is noise.

**Tabs you CREATE (`new_tab`) are born agent-held** by design — no grant
round-trip (no notification either: the tab strip shows 🤖 immediately).
Still say why: `reason` lands on the held banner, and the operator can
commandeer any time.

**Never dispatch into a tab you don't hold.** The gated verbs refuse it at
two layers (daemon arbiter + shell) — the refusals are facts, not
suggestions. An unclaimed fill invites operator/other-agent nudges that
corrupt your own work mid-stream; the handover is cheap, the bad write is
not.

## Verbs

`PYTHONPATH=<sessions-checkout> python3 -m memogarden_sessions.bridge_agent <verb> …`
(or import `BridgeAgent` — same shape; the import is preferred: the CLI
truncates nothing anymore, but the Python surface is the complete one).

| Verb | Args | Gated? | Notes |
|---|---|---|---|
| `tabs` | session | no | list tabs (id, control state, url). **Always run first** — ids renumber across session restarts |
| `new_tab` | session [url] [reason] | — | open a NEW tab in the session — **born agent-held** (the exception to request-and-yield): no grant round-trip; `reason` shows on the held banner. `url` optional (omnibox semantics — bare hosts get https). Run `tabs` after: you need the new id, and ids renumber |
| `claim` | session tab [reason] | — | take an UNCLAIMED tab NOW — immediate, no grant wait. The operator gets a desktop notification (your `reason` rides in it). Refused on operator-CLAIMED (📌 pin — never retry) and PENDING tabs (your request awaits their decision — don't self-grant) |
| `request_tab` | session tab [reason] [wait=300] | — | ask for control → **BLOCKS until the grant lands** (either grant path: tab-UI ✓ or `terrarium grant`). No polling needed. Overtaken (commandeer/tab close/**operator claim**) → error; timeout → request stays pending. `wait=0` = legacy immediate reply |
| `snapshot` | session tab | no | interactive elements with refs (`e1`, `e2`, …), values, **selection state** (`checked`/`pressed`/`selected`/`disabled`) + page text. Your targeting map AND your verification channel |
| `content` | session tab | no | page text. **BLIND to form values** — it reads textContent; JS-set values live in `.value` and verify as "vanished" here. Verify fills via `snapshot`, never `content` |
| `fill` | session tab ref value | **yes** | set a field via the native value setter (React controlled inputs commit; fires input/change) |
| `click` | session tab ref | **yes** | click an element (scrolls into view) |
| `navigate` | session tab url | **yes** | in-place navigation of the HELD tab — control persists. Refs die; re-snapshot after |
| `press_key` | session tab key [modifiers] [target] | **yes** | real keystrokes: printable chars insert text; special keys (Enter, Tab, Escape, ArrowLeft, …) fire real keydowns — the fix for slider-bound/masked inputs that revert synthetic value-sets. `target` = focus-then-type |
| `set_files` | session tab paths [target] [index] | **yes** | set files on `<input type=file>` (absolute local paths, comma-separated in CLI) — the upload-handover killer. Change events fire; upload handlers run |
| `release` | session tab | — | yield control back. Do this when done (the operator gets a desktop notification) |

- Gated = refused unless the tab is **agent-held** (granted to you).
  Refusals (`dispatch_refused`, `transition_refused`) are facts with
  reasons — read them; don't blind-retry.
- Targets: snapshot refs (`e3`) or raw CSS selectors. Refs die on
  navigation — re-snapshot after any page change.
- Introspection (`tabs`/`snapshot`/`content`) is ungated: you can always
  LOOK; acting requires the handover.
- While you hold a tab, the operator's pointer/keyboard input to the page
  is **fenced** (inert) — a banner tells them so and how to commandeer.
  Your dispatch verbs are unaffected. Do not rely on the fence as
  permission to linger: finish, verify, release.

## Session lifecycle (session-per-task)

`terrarium` (the JS CLI, `/usr/bin/terrarium` on this host) owns the
session lifecycle — sessions are first-class from birth to cull:

```
terrarium begin [--name N] [--url U] [--task TADA_URL] [--scope SCOPE] [--no-open]
terrarium begin --pick-scope        # GUI scope chooser first (cancel = no session)
terrarium dehydrate <name>          # = close: tabs + profile parked, caches purged
terrarium rehydrate <name> [url]    # = open: tab set restored, incoming URL wins
terrarium scope <name> [SCOPE]      # set/clear the scope stamp (dehydrated only)
terrarium cull <name> --yes         # destroy profile/custody, keep open-tab URLs
terrarium cull --expired <days> --yes
```

- `begin` prints a JSON summary carrying the session's **natural key**
  (`{source: 'memogarden-sessions', session, machine}`) — that's what you
  feed the linkage step.
- `--task` stamps the manifest (display only). The CANONICAL session↔task
  link is a Core user_relation:
  `memogarden link --session-name <name> <task-entity-uuid>` — the Session
  entity appears on the session's first drain — `--ensure-drained`
  summons that drain and retries in one command (live-verified):
  `memogarden link --session-name <name> --ensure-drained <target-uuid>`. Resolve a
  task entity with
  `memogarden query --type Task --filter source=tada --filter source_id=<uid>`.
  List a session's relations with
  `memogarden query --op query_relation --source <session-uuid>`.
- `--scope` makes every drained fact from this session born INTO that
  scope (SG-7 provider-wins). The sessions trigger key must hold a grant
  for it — a resolved-but-ungranted scope fails the drain run loudly; an
  unknown scope name silently falls to triage (check the run log).
  Sessions begun without a scope drain into the ordinary triage flow.
  `--pick-scope` (the desktop action "Begin New Scoped Session") opens the
  operator's GUI chooser instead: configured labels from
  `~/.config/terrarium/scopes.json` (`terrarium scopes` renders the list),
  free text, or triage; a cancel or picker failure creates no session.
- `dehydrate`/`rehydrate` are exact aliases of close/open — one lifecycle,
  two words. State survives: tabs (with per-tab history), profile, events.
  Hands can switch operator↔agent freely across dehydrate/rehydrate.
- **Cull is destructive and operator-owned**: only cull on the operator's
  explicit ask. It refuses while open, refuses undrained downloads and
  events younger than ~2h (the drain window) unless `--force`, and leaves
  state='culled' + a flat URL list. Rehydrating a culled session opens
  those URLs as fresh tabs.

## Protocols

**Claim → operator works → grant (the opening handover).** When a task
opens with operator steps in the browser (login, native dialogs), don't
"verbally hand over": send `request_tab` up front with the reason saying
WHEN you need it ("for the form fill after your login"). Your request
marks the tab pending (amber in their UI) — a claim that you'll need it
next, decoupled from acting immediately. With the default `wait`,
`request_tab` resolves the moment they grant. Do operator-side steps
first (e.g. `terrarium open`), claim, then work. When the operator has
already told you to work unattended in a session, skip the wait: `claim`
the tab outright (their desktop pings; the pin 📌 tabs still refuse).

**Re-verify after fills on AI-managed fields.** Sites with AI-suggested
copy (marketplace listing wizards are the known case) can revert your
fills asynchronously — one Carousell session had title/description wiped
when the price left the suggested band. Sequence: fill → wait a few
seconds → re-snapshot the fields → re-glance right before the final
publish click. Never trust a single post-fill snapshot on such pages.

## Etiquette

1. **List before every control action.** Tab ids are not stable.
2. **Reason on every request.** It reaches the human; make it useful.
3. **Release promptly.** The operator may commandeer at any moment — that
   override is always legitimate; don't argue, re-request if needed.
4. **Privacy**: never read authenticated page content without the
   operator's ask (standing rule — page text goes into the transcript).
5. **Timeouts** ~10s per verb (navigate 30s). A timed-out action may
   still have landed in the page — verify via `snapshot`/`content`; don't
   blind-retry.
6. **Downloads and visits are facts too**: your clicks capture custody
   artifacts the same as the operator's. You are building someone's memory
   — act like it.
7. **Verify in a scratch session — never in the operator's live one.**
   Testing shell/bridge work: `terrarium begin` a fresh session, verify
   inside it, `terrarium close` it afterwards (default = close; the
   operator will ask to keep it open when they want to look themselves).
   A live session holds work that exists only in renderer memory:
   dehydrate/rehydrate restores tab history but SPA form state dies
   (operator correction 2026-11-30 — an in-progress listing draft was
   lost to a verification restart). Same for tab grabs: don't
   request_tab/new_tab/claim into an operator's session without their
   explicit say-so for that session. Daemon restarts are always safe (it
   owns no browser handles).

## Known limitations (tell the operator, don't hide them)

- **Restored tabs** (session reopened) can hang `executeJavaScript` —
  prefer fresh tabs or probe with a cheap `content` first.
- **Single-frame walker**: iframe content is not reachable yet (CDP
  accessibility snapshot is the planned robust path).
- **printable `press_key` chars insert text without a keydown** (Electron
  `char` event) — keydown-dependent widgets need special keys or a
  click-first compose; `set_files`' change events DO fire natively.
- **set_files needs the debugger**: fails honestly if DevTools is open on
  the same tab (one CDP client at a time).
- **Actor is client-asserted** (`agent`) — per-agent identity mapping is
  pending (RFC-010).
- **Grants AND claims don't survive a daemon restart** — the arbiter is
  in-memory and a reconnect resets every tab to operator (operator pins
  included). Re-check `tabs` after touching the daemon.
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
