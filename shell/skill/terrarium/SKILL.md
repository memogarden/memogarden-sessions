---
name: terrarium
description: Drive the Terrarium browser (memogarden-sessions session shell) — list tabs, use/release control under the operator hierarchy, dispatch (snapshot/fill/click/content), custody/trajectory awareness. Use when asked to open, read, fill, click, or automate anything in a Terrarium session, or when the operator mentions "terrarium", "session shell", "bridge daemon", or asks for browser automation in a memogarden context.
---

# Terrarium — agent-driven browsing

Terrarium is the memogarden-sessions session shell: a browser whose
trajectory (pages visited, downloads captured, control transitions) is
recorded as first-class facts in the operator's memory system. Agents drive
it through the **bridge daemon** over unix sockets. Control is a TWO-VERB
machine (2026-11-30 redesign) with the operator above you in the
hierarchy: `use` and `release` — the asymmetry is the hierarchy, not the
verb set.

## Prerequisites

- **Bridge daemon running** — listens on
  `~/.local/share/memogarden/sessions/daemon.sock`; log at
  `~/.local/state/terrarium/bridge-daemon-stdout.log` (the auto-spawn
  appends there). Any legacy `bridge-daemon.log` is renamed to
  `bridge-daemon.log.stale` at daemon startup, and every daemon log line
  is UTC-timestamped (`[YYYY-MM-DDTHH:MM:SSZ] …`). **The repo has no `.venv`**:
  the daemon runs on the memogarden-api venv's interpreter with this
  checkout importable —
  `~/memogarden/memogarden-api/.venv/bin/python -m memogarden_sessions.bridge_daemon`.
  The agent surface needs the same pairing:
  `PYTHONPATH=<this-checkout> ~/memogarden/memogarden-api/.venv/bin/python -m memogarden_sessions.bridge_agent <verb> …`.
  The daemon **auto-starts on the first agent call** when the sock is
  absent/unreachable (detached, same interpreter/env; auto-spawn failure
  surfaces as a one-line `bridge daemon unreachable` error) — but it
  must still be RESTARTED after any daemon-side code change (a stale
  daemon split-brains control state). Restart-cheap: it owns no browser
  handles, so restarting it never disturbs open sessions.
- **A session open**: `terrarium open <name>` (or the operator's live
  window). Each open session exposes `shell.sock` in its directory.
- **Roots**: sessions live under `~/.local/share/memogarden/sessions/`
  (override: `$MEMOGARDEN_SESSIONS_ROOT`).

## The one rule

Two verbs, two states, one hierarchy (you can use and release; so can
they; they outrank you):

- **`use <session> <tab> [reason]`** — take a tab for EXCLUSIVE use.
  - Open tab → yours immediately. A desktop notification pings the
    operator (your `reason` rides in it) — you don't ask, but you ARE
    visible. Don't sneak up on a tab they're actively typing in: open-tab
    dispatch (below) already covers light work; `use` when you need
    exclusivity or expect them to look.
  - Tab the OPERATOR holds → your ask **queues** (amber chip on their
    strip, nothing taken). Default: your call BLOCKS until their release
    hands the tab over — no polling. `wait=N` withdraws the ask after N
    seconds; `wait=0` queues without blocking. While queued you may
    cancel: `release` withdraws the ask.
  - Your own tab → no-op.
- **`release <session> <tab>`** — let go when done (→ open; a
  notification tells them). While only queued, it withdraws your ask.

The hierarchy, respect it: **their use of your tab takes it instantly**
(fence lifts; your next dispatch refuses with a fact — don't argue,
re-`use` to queue for its return; they can also just release it back).
**Your use of their tab never takes anything** — it queues for their
release. Tabs they hold (📌 in the strip) refuse your dispatch outright —
that hold IS their grab-proof guarantee; read the refusal, don't retry.

Reason discipline: `reason` lands in the operator's notification, the
amber chip/held banner, and the custody fact. "Because I want to" is
noise. When they take over a tab from you they can type a note the same
way — read `tabs` for it (`controlReason`).

**Tabs you CREATE (`new_tab`) are born agent-held** by design — a `use`
at birth for a tab you made (no notification: the strip shows 🤖
immediately). Still say why: `reason` lands on the held banner.

**Dispatch on OPEN tabs is allowed** (2026-11-30 ruling): light,
non-exclusive input — the operator may be typing there too, so verify via
`snapshot` and don't build long exclusive workflows on it. **Refused only
on operator-held tabs** — the refusals (`dispatch_refused`,
`transition_refused`) are facts, not suggestions.

## Verbs

`PYTHONPATH=<sessions-checkout> ~/memogarden/memogarden-api/.venv/bin/python -m memogarden_sessions.bridge_agent <verb> …`
(or import `BridgeAgent` with the same interpreter/PYTHONPATH — the
import is preferred: the CLI truncates nothing anymore, but the Python
surface is the complete one).

| Verb | Args | Gated? | Notes |
|---|---|---|---|
| `sessions` | — | no | list live sessions with tab titles/urls/control — the discovery verb; run it before guessing session names (daemon-known + ROOT-scanned sessions — a live session the daemon never served still lists via lazy-connect; a session whose shell is unreachable lists with an error, not silently) |
| `tabs` | session | no | list tabs (id, `control`: open/operator/agent, `useQueued`, url). **Always run first** — ids renumber across session restarts |
| `use` | session tab [reason] [wait] | — | exclusive use: open → yours now (operator pinged); operator-held → **queues and BLOCKS until their release** (default `wait=None` = no timeout; `wait=N` withdraws after N s; `wait=0` queue-and-return). Overtaken by their take-over or tab close → error; re-`use` to re-queue |
| `release` | session tab | — | let go → open. While only queued: withdraws your ask |
| `new_tab` | session [url] [reason] | — | open a NEW tab in the session — **born agent-held** (a `use` at birth); `reason` shows on the held banner. `url` optional (omnibox semantics — bare hosts get https; absolute paths `/x`, `~/x` resolve to `file://`). The result CARRIES the new tab (`{tab, control}`) — no `tabs` round-trip for the tab you just made; ids still renumber across session restarts, so `tabs` before touching OTHER tabs remains right |
| `close_tab` | session tab | — | close a tab YOU hold — the tidy-up half of `new_tab`; scratch tabs don't linger. Refused on open and operator-held tabs (the operator's browsing is theirs) |
| `snapshot` | session tab | no | interactive elements with refs (`e1`, `e2`, …), values, **selection state** (`checked`/`pressed`/`selected`/`disabled`) + page text. Your targeting map AND your verification channel |
| `content` | session tab | no | page text. **BLIND to form values** — it reads textContent; JS-set values live in `.value` and verify as "vanished" here. Verify fills via `snapshot`, never `content` |
| `query` | session tab selector [--limit N] [--attrs a,b] [--html] | no | **Raw-DOM query** — CSS selector → matched elements with their attributes + text. Sees what `snapshot` structurally cannot: `data-*` attributes (WhatsApp Web's per-message `data-id` — the scraper-v2 delta key) and virtualized-list rows. Bounded: ≤500 rows (default 50), 300-char text, 200-char attr values, 2000-char `--html`. A live snapshot ref rides in `ref` when the element has one — click/fill it directly |
| `wait_for` | session tab --text S \| --text-gone S \| --selector CSS \| --quiet SEC [--timeout N] | no | **Settle before snapshot** — SPAs re-render async after every dispatch; replaces guess-and-re-snapshot loops. Exactly one condition; resolves `{ok, waitedMs}` (expiry: `{ok:false, timedOut}` — re-check with snapshot/query, a timed-out condition may still land later). `--quiet` = no DOM mutations for N s and never settles on live SPAs — prefer `--text`/`--selector` there. Composes: click → wait_for → snapshot |
| `fill` | session tab ref value | dispatch | set a field via the native value setter (React controlled inputs commit; fires input/change). Allowed on open + agent-held; refused on operator-held |
| `click` | session tab ref \| sel [--real] | dispatch | click an element (scrolls into view). **Refs dispatch a REAL pointer sequence** (issue #28: trusted mouseMove→mouseDown→mouseUp at the element's center — activates pointer-gated rows like WhatsApp Web chat rows that ignore synthetic `el.click()`); CSS selectors stay synthetic unless `--real`. Results tell the truth: `mode` = `real` \| `synthetic` \| `synthetic-fallback` (auto-fallback when the real path can't deliver), `delivered`/`hit` on real clicks. Works on background (`--background`, never-mapped) sessions too — the shell ships `allow-pre-commit-input` (0.1.0-15, 3fc30d4) because Chromium's paint holding otherwise suppresses input forever on unmapped windows for http(s) tabs; a `synthetic-fallback` result there means an OLD build (<0.1.0-15), not a platform limit. **BUT a real click on a never-mapped window MAPS it** — one operator-visible popup carrying focus, per dispatch (the #27×#28 conflict). Background ticks default to synthetic; opt into `--real` deliberately |
| `scroll` | session tab [selector] [--top N] [--by N] | dispatch | pure-JS scroll on a container (`selector`) or the page — sets `scrollTop = --top` or `scrollTop += --by` (exactly one). Returns {ok, scrollTop, scrollHeight, clientHeight} so you can compute the next step. NO lazy-load settle guarantee — newly revealed content may still be loading; follow with `wait_for`/`snapshot`. Unmapped-safe in `--background` sessions |
| `navigate` | session tab url | dispatch | in-place navigation — control persists. Url as in `new_tab`: absolute paths (`/x`, `~/x`) resolve to `file://`. Refs die; re-snapshot after |
| `press_key` | session tab key [modifiers] [target] | dispatch | real keystrokes: printable chars insert text; special keys (Enter, Tab, Escape, ArrowLeft, …) fire real keydowns — the fix for slider-bound/masked inputs that revert synthetic value-sets. `target` = focus-then-type |
| `set_files` | session tab paths [target] [index] | dispatch | set files on `<input type=file>` (absolute local paths, comma-separated in CLI) — the upload-handover killer. Change events fire; upload handlers run |
| `annotate_next_download` | session tab '<json>' | dispatch | arm a per-tab context entry for that tab's downloads (e.g. `{"wa_chat_jid":…, "wa_message_id":…}`) — per-tab FIFO queue, up to 16 entries, ~90s TTL per entry, consumed in arm order. "Download all" fan-outs attribute per-file when you arm N entries BEFORE the click; the arm result carries `queued` (depth after your push) / `expires_at` (epoch ms), queue-full throws `annotation queue full (16)`. Arm IMMEDIATELY before the triggering click. Refused on operator-held tabs |
| `save_page` | session tab [--mode mhtml\|html\|html+assets] [--name N] [--annotation '<json>'] | dispatch | capture the WHOLE page into the downloads/ custody stream (drains as File facts). Modes: `mhtml` (default, single file) / `html` / `html+assets` (main + resources). `--annotation` rides the verb DIRECTLY — it does NOT consume annotate_next_download's slot (savePage never fires will-download). ~60s budget (the client waits 70s). Result {ok, mode, filename, filenames, resources}. NO actor param — the actor resolves from tab control state at capture time. Large media pages can be hundreds of MB — check disk budget first. Result also carries size/total_size/duration_ms/path (size = main file bytes; total_size = main + all resources; duration_ms = the awaited savePage call; path = absolute staging path of the main file) — budget disk from the return, not listings |
| `fetch` | session tab url [--max-bytes N] | dispatch | page-context authenticated fetch from the tab (cookies apply); CORS applies cross-origin; returns {status, ok, contentType, body, bytes, total, truncated}; default cap 100k, hard cap 1M |
| `screenshot` | session tab [--out F] [--clip x,y,w,h] | no | tab → PNG file. Default lands in the session's `screenshots/` dir — **a custody stream**: it drains as Attachment facts like downloads, so a login-QR capture becomes trajectory. `--out` = absolute override; `--clip` = viewport-relative CSS pixels. Multimodal agents can Read the returned `path` directly. Debugger-free (no DevTools conflict). Captures the session's ACTIVE tab — an inactive tab of a shown window is a detached view with no capture surface and fails fast with `no capture surface` (a `--background` boot's active tab captures fine) |
| `drain_status` | [session] | no | daemon-local capture/drain truth: per session, `staged` filenames (a file listed = its File fact NOT yet committed; a vanishing file = committed; `.part` = capture-in-flight), `dirs` (which custody dirs exist), `pending_drain_timer` (debounce armed), `last_trigger` {ts, outcome: triggered\|conflict\|error\|skipped, run_id?} — the last 64 attempts. Repeated 409s (`conflict`) = a run is already active — normal batch behavior, not a wedge; the authoritative post-drain run state is the api provider-runs surface (pollable via the memogarden CLI once it exposes it) |

- Refusals (`dispatch_refused`, `transition_refused`) are facts with
  reasons — read them; don't blind-retry.
- Targets: snapshot refs (`e3`) or raw CSS selectors. Refs die on
  navigation — re-snapshot after any page change.
- Introspection (`tabs`/`snapshot`/`content`) is always ungated: you can
  always LOOK.
- While you hold a tab, the operator's pointer/keyboard input to the page
  is **fenced** (inert) — a banner tells them so and that ⬅ takes over
  instantly (returning to you when they release). Your dispatch verbs are
  unaffected. Do not rely on the fence as permission to linger: finish,
  verify, release.

## Session lifecycle (session-per-task)

`terrarium` (the JS CLI, `/usr/bin/terrarium` on this host) owns the
session lifecycle — sessions are first-class from birth to cull:

```
terrarium begin [--name N] [--url U] [--task TADA_URL] [--scope SCOPE] [--no-open]
terrarium begin --pick-scope        # GUI scope chooser first (cancel = no session)
terrarium dehydrate <name>          # = close: tabs + profile parked, caches purged
terrarium rehydrate <name> [url]    # = open: tab set restored, incoming URL wins
terrarium scope <name> [SCOPE]      # set/clear the scope stamp (dehydrated only)
terrarium rename <old> <new>        # move a parked session to a new name (Core keeps the old entity name)
terrarium cull <name> --yes         # destroy profile/custody, keep open-tab URLs
terrarium cull --expired <days> --yes
```

- `default` is RESERVED (external link handoff — the desktop entry targets
  it): begin/create refuse it in any case variant, so don't task it; open
  normalizes case-variants onto it and cull needs `--force`. `rename <old>
  <new>` legally claims/releases it (both sessions parked) — the Core
  Session entity keeps its old name; future drains resolve under the new.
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

### Background sessions (`--background`): the never-map contract

`terrarium open <name> --background` (agent-driven unparks — scheduled
scrapers, unattended flows) boots the shell WITHOUT ever mapping its
window: no show/showInactive/minimize call, so nothing can appear on
screen or take focus, on any platform (the alternatives were proven
broken live: `showInactive()` raises — electron#7259; `minimize()` maps
a never-shown window — Wayland has no start-minimized state;
memogarden-sessions#27 has the full research + the FSP levels table).
Presence = a **Tray (SNI) icon**: the session appears in the Plasma
system tray, menu → Show; a hidden window has no taskbar entry, so the
tray is the only presence signal and the one-click reveal.

**Works unmapped**: `snapshot`, `content`, `query`, `wait_for`,
`screenshot` (on builds with the capturePage fix — see known
limitations), synthetic clicks/fills/press_key (pure JS — no compositor
involvement). `allow-pre-commit-input` (0.1.0-15) keeps input flowing
past Chromium's paint holding.

**Maps the window (operator-visible)**: real clicks (`--real` on CSS
targets; refs are real by default) — one popup carrying focus per
dispatch (#27×#28). Background ticks default to synthetic; opt into
`--real` only when the operator accepts the visual interruption.

**Host context (this machine)**: KWin FSP=Medium + a minimize-Apply
window rule on the terrarium class (sysinfo incident
`2026-12-01-kwin-focus-stealing-prevention.md` has the levels table +
rule provisioning). Effect: maps land below the active window or
minimized — contained, not eliminated. Medium's intended cost:
operator-initiated activations may land as demand-attention flashes
instead of raises (stale xdg-activation serials) — a taskbar/Overview
click always recovers.

## Protocols

**Queue → operator works → auto-handover (the opening handover).** When a
task opens with operator steps in the browser (login, native dialogs),
`use` the tab up front with the reason saying WHEN you need it ("for the
form fill after your login"). If they hold the tab, your ask shows as an
amber chip on their strip and your call blocks until their release hands
it over — decoupled from acting immediately, no polling. Do operator-side
steps first (e.g. `terrarium open`), use, then work. On an OPEN tab the
use lands immediately (they still get the desktop ping).

**Re-verify after fills on AI-managed fields.** Sites with AI-suggested
copy (marketplace listing wizards are the known case) can revert your
fills asynchronously — one Carousell session had title/description wiped
when the price left the suggested band. Sequence: fill → wait a few
seconds → re-snapshot the fields → re-glance right before the final
publish click. Never trust a single post-fill snapshot on such pages.

## Etiquette

1. **List before every control action.** Tab ids are not stable.
2. **Reason on every use.** It reaches the human; make it useful.
3. **Release promptly.** The operator may take over at any moment — that
   is always legitimate (they outrank you); don't argue, re-`use` to
   queue for its return.
4. **Privacy**: never read authenticated page content without the
   operator's ask (standing rule — page text goes into the transcript).
5. **Timeouts are layered** (each layer outwaits the one below — the
   agent's socket wait exceeds the daemon→shell hop, which exceeds the
   shell's per-verb budget, so the structured message from the layer
   closest to the failure reaches you): per-verb, ~11s tabs-class,
   ~16s snapshot-class, navigate/fetch ~36s, screenshot ~30s. A
   timed-out action may still have landed in the page — verify via
   `snapshot`/`content`; don't blind-retry.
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
   use/new_tab into an operator's session without their explicit say-so
   for that session. Daemon restarts are always safe (it owns no browser
   handles).

## Recipes

**SPA artifact export** (claude.ai-style): inventory via the site's own
API from page context (`fetch` — expect truncation above the 1 MB hard
cap), then walk docs one by one through the UI path (side panel →
more-options menu → "Download as MD"). `annotate_next_download`
IMMEDIATELY before each activation — per-tab queue (up to 16 entries,
~90s TTL per entry, consumed in arm order). "Download all" fan-outs
attribute per-file when you arm N entries before the click.

**Whole-page capture** (`save_page`): pick the mode deliberately; large
media pages can be hundreds of MB — check disk budget first; the result
carries size/total_size/duration_ms/path (budget disk from the return),
and sizes are also visible in the `download_captured` events
(events.jsonl).

**Staging is ephemeral, verify by events**: staging is swept ~12s after
capture (ack-delete = the File fact committed) — copy files out
immediately; recovery if you missed the window = AttachmentStore via
the File fact sha. Verify by counting `download_captured` events in
events.jsonl, never staging dir listings (files vanish mid-run).

**Capture/drain status** (`drain_status`): staged files are the
fact-minted confirmation channel — a file listed = not yet committed; a
vanishing file = its File fact committed (presence is the pending-queue
truth; completed-capture TALLIES still come from `download_captured`
events, per the recipe above). 409 bursts = a run is active
(authoritative run state: the api provider-runs surface, pollable via
the memogarden CLI once it exposes it — until then treat repeated 409s
+ staged churn as normal batch behavior, not a wedge).

## Known limitations (tell the operator, don't hide them)

- **Restored tabs** (session reopened) can hang `executeJavaScript` —
  prefer fresh tabs or probe with a cheap `content` first.
- **Single-frame walker**: iframe content is not reachable yet in
  snapshot/query (CDP accessibility snapshot is the planned robust path).
- **printable `press_key` chars insert text without a keydown** (Electron
  `char` event) — keydown-dependent widgets need special keys or a
  click-first compose; `set_files`' change events DO fire natively.
- **set_files needs the debugger**: fails honestly if DevTools is open on
  the same tab (one CDP client at a time). `screenshot` is debugger-free
  (capturePage) and has no such conflict.
- **Background `screenshot` needs the capturePage shell build**: the
  old CDP `Page.captureScreenshot` path never returns on this
  Electron/Wayland stack (no compositor surface frame) — builds
  WITHOUT the capturePage fix (pre feat/agent-surface-screenshot; the
  fix first shipped in pkgrel 0.1.0-37 and 0.1.0-37+ include it) hang
  there and only surface the structured 20s `screenshot timed out
  after 20000ms` shell timeout, which the agent DOES receive now that
  the daemon-side hop outwaits the shell (agent-surface layering
  fix). capturePage builds (feat/agent-surface-screenshot and later)
  capture the active tab of a `--background` boot and mapped windows'
  active tab; an inactive tab of a shown window is a detached view
  and fails fast with `no capture surface`.
- **Actor is client-asserted** (`agent`) — per-agent identity mapping is
  pending (RFC-010); with one agent lane, "the agent" is whoever calls.
- **Holds and queues don't survive a daemon restart** — the arbiter is
  in-memory and a reconnect resets every tab to open. Re-check `tabs`
  after touching the daemon.
- Ghost-tab guard pending: a `use` against a stale tab id may be accepted
  by the arbiter but not exist in the shell — `tabs` first, always.

## Harness installation (this file is the template)

- Source of truth: `<memogarden-sessions>/shell/skill/terrarium/SKILL.md`.
- Packaged copy: `/usr/lib/terrarium/skill/terrarium/SKILL.md`
  (`terrarium skill` prints the path — note the nested `terrarium/` dir).
- Harnesses install by **symlink** (stays current with the repo — no sync
  step). ZCode: `ln -s <repo>/shell/skill/terrarium ~/.zcode/skills/terrarium`
  and the same under `~/.agents/skills/`. Copy instead if your harness
  can't symlink; then re-copy after Terrarium updates.
