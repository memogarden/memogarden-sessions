# Agent-surface slice — ratified omissions (2026-12-28)

Status: LANDED — the lane's items shipped (screenshot P1 capturePage fix,
sessions verb, fetch verb, CLI polish, daemon auto-spawn); HANDOVER.md and
shell/skill/terrarium/SKILL.md supersede this note for current state; the
body below is the historical record of the diagnosis, kept as-is. (Original
status: work-in-progress on `feat/agent-surface-screenshot`, worktree
`~/memogarden/memogarden-sessions-wt-surface`.) Operator ratified the
omissions list from the 2026-12-28 router-admin surface review; screenshot
bridge bug is P1, surface additions follow. Slice tag for commit tails:
`[agent-surface]`.

## 1. The backlog (operator-ratified 2026-12-28)

1. **P1 — screenshot bridge bug**: `bridge_agent screenshot` → generic
   `request failed` after ~20.1s on every session, mapped or background.
   The skill promises screenshot as the pixel-truth channel that reaches
   what the single-frame walker cannot; it was globally broken.
2. **`sessions` verb** — no live-session discovery (guess-and-check cost
   real calls in the router session; discovery ran through `ls` of the
   sessions root).
3. **CLI polish** — (a) `new_tab` bypasses the strict flag scanner so
   `new_tab default --url X` opened a DuckDuckGo search for the literal
   string `--url`; (b) `tabs --compact`; (c) BridgeError → one-line error,
   no traceback.
4. **`fetch` verb** — the emergent asset-reader trick (navigate to a .js
   and read it as page text) wants to be a designed verb.
5. **daemon ensure** — sock-wait + venv/PYTHONPATH incantation is the
   fragilest setup step; auto-spawn on first agent call.
6. **navigate timeout mismatch** — agent default timeout is 10s while
   daemon/shell give navigate 30s: the agent always gives up first
   (live-hit during the router session: "timed out but landed").

**Frame targeting = the big rock, NOT this slice** — tracked as a GitHub
issue (sketch in §4).

## 2. P1 diagnosis (all live-verified 2026-12-28, scratch repros)

Symptom chain, all confirmed empirically:

1. **Agent layer**: CLI `screenshot` passes `_timeout=30.0`; agent table
   (`bridge_agent.py` `_scan`-adjacent table near line 294) sets screenshot
   20.0 — but the CLI call overrides with 30.0, so the agent waits 30s.
2. **Daemon hop**: `BridgeConnection.request` (`bridge_daemon.py:340-348`)
   `await asyncio.wait_for(fut, timeout)` with
   `VERB_TIMEOUTS["screenshot"] = 20.0`. On expiry asyncio raises **bare
   `asyncio.TimeoutError`, whose `str()` is the empty string** → daemon
   `_client` serializes `{"ok": False, "error": ""}` → agent
   `res.get("error") or "request failed"` renders the generic.
3. **Shell**: `bridge.cjs` `withTimeout(screenshot, 20000ms)` replies at
   exactly +20.0s with the structured message
   `{"ok": false, "error": "screenshot timed out after 20000ms"}` — but the
   daemon's bare timeout fires microseconds earlier and discards the late
   structured reply (late-reply discard is by-design, `_read_loop`).
   **Empirical proof**: raw-socket probe of scratch `shell.sock` (client
   timeout 28s) → `+20.0s FRAME {"ok": false, "error": "screenshot timed
   out after 20000ms"}`.
4. **Underlying hang**: `Page.captureScreenshot` never returns on this
   Electron/Wayland stack — reproduced deterministically on a **mapped**
   scratch window and a **never-mapped (--background)** one. Visibility is
   not the variable; the CDP call itself hangs waiting for a compositor
   surface frame that never arrives.
5. **Navigate mismatch** (same class): agent default `self.timeout = 10.0`
   (`bridge_agent.py:36`) vs daemon/shell navigate budget 30s — the agent
   gives up first (live-hit: "timed out but landed" on the router admin).

Layering principle violated: **each layer must outwait the layer below**, so
the layer closest to the failure — the one holding the structured message —
replies first. Current: shell 20s == daemon 20s (tie → bare empty error
wins). Target: shell 20 < daemon hop 23 < agent ≥26.

## 3. Fix plan

### Fix A — daemon + agent timeout semantics (python; commit B)

- `BridgeConnection.request`: wrap the `wait_for` — on `asyncio.TimeoutError`
  raise `RuntimeError(f"{verb} timed out on the daemon→shell hop after {t}s")`.
- Introduce an explicit shell-budget mirror table (mirroring
  `bridge.cjs VERB_TIMEOUT_MS`) and set daemon hop = shell budget + 3s, so
  a structured shell reply always wins the race against the hop timeout.
  Precedent: the `wait_for` branch already pads (client budget + 5.0).
- Agent table: align to hop + 3s (agent outwaits the hop); navigate/press_key
  etc. all follow. Keep `_timeout=None` = blocking semantics untouched.
- Tests in `tests/test_bridge_daemon.py` / `test_bridge_agent_cli.py`
  (existing files): hop-timeout now carries context; layering holds.

### Fix B — shell capture (JS; commit C)

In `shell/src/tabs.cjs` `Tabs.screenshot` (`:1283-1317`): replace the
primary capture path. Two candidates, **pick empirically** — verify both on
scratch sessions, mapped AND `--background` (never-mapped):

- (a) native `wc.capturePage(rect)` → NativeImage → `toPNG()` — no debugger
  needed; on backgrounded views may need `setBackgroundThrottling(false)`
  (verify) or may return empty (verify).
- (b) CDP `Page.captureScreenshot` with `{fromSurface: false,
  captureBeyondViewport: true}` — reads the backing store, skipping the
  surface-frame wait that hangs today.

Preserve: `out`/`clip` semantics, the screenshotsDir custody-stream landing
(STREAM_DIRS + staged_captures), the structured timeout message, the
unknown-tab error, and DevTools-conflict honesty for whichever CDP path
survives. Add a repro test following `shell/test/` patterns: a
background-session screenshot must SUCCEED (the current bug shape).

### Phase 2 items

- **`sessions` verb** (daemon aggregates `{session, tabs:[{id,title,url,control}]}`
  across `self.bridges`; CLI verb prints it — live-session discovery, the
  router-session fix).
- **CLI polish**: wire `new_tab` through `_scan_flags` (value_flags
  `url`,`reason` — aliases for the positionals, so `--url` works AND a stray
  `--verb` errors loudly); `tabs --compact` (id/control/title/url);
  BridgeError → one-line stderr + exit 1 (no traceback).
- **`fetch` verb**: page-context fetch via the same execution mechanism
  `content`/`query` use; result `{status, body}` (cap + truncation flag);
  gate as DISPATCH-class (in-page JS can mutate page state — daemon
  `DISPATCH_VERBS` + shell `canDispatch`); document CORS honestly in the
  skill table.
  - In the skill table: `fetch | session tab url [--max-bytes N] | dispatch | page-context authenticated fetch; CORS applies; returns {status, body} (capped)`.
- **daemon ensure**: `bridge_agent.main()`: on daemon-sock absent/REFUSED,
  auto-spawn the daemon detached (`sys.executable -m
  memogarden_sessions.bridge_daemon`, inherited interpreter/PYTHONPATH,
  `start_new_session=True`, stdout/stderr appended to
  `~/.local/state/terrarium/bridge-daemon-stdout.log`), wait ≤5s for the
  sock, retry the call once. Note in skill: daemon auto-starts on first
  agent call.

## 4. Frame targeting — issue sketch (file AFTER this slice lands)

Single-frame walker: snapshot/query/content cannot reach iframe content
(appliance UIs are frameset-era; the router session burned ~9/14 calls on
workarounds). Recommended design: **WebFrameMain traversal** —
`wc.mainFrame.framesInAllFrames` (name/src match) + `frame.executeJavaScript()`
DOM-walk per frame, `--frame <name|url-substring>` selector on
snapshot/query/content/fill/click/fetch. No CDP needed; consistent with how
the verbs already read DOM. (Alternative rejected for now: per-context CDP
evaluate — more plumbing, same result.)

## 5. Constraints for the implementer

- Scratch sessions ONLY (`terrarium begin scratch-*`; close/dehydrate when
  done). NEVER the operator's live `default`/`whatsapp` sessions.
- The RUNNING daemon serves the operator's estate — python-fix verification
  restarts it with the WORKTREE on PYTHONPATH (it owns no browser handles,
  restart is safe; holds/queues reset — none exist). Kill by explicit pid
  (captured via `ps -eo pid,cmd | grep "[b]ridge_daemon"` in a prior
  command; kill in its OWN invocation; verify in a separate command).
- The installed shell (0.1.0-36) is byte-identical to main; JS-fix
  verification runs from source via the `shell/test/` harness. Do NOT
  rebuild/reinstall the package (operator-gated step, cert-gate lane flow).
- **Concurrent lane on this repo**: `feat/agent-held-hotkeys` at
  `.wt/sessions-hotkey-gate` touches shell main/UI — keep shell-side diffs
  confined to `tabs.cjs screenshot` + `bridge.cjs` timeout table to minimize
  rebase pain; do NOT touch keymap/main UI files.
- Commit style: `fix:`/`feat:` prefixes, one fix per commit, tail
  `[agent-surface]`. Commit + `awt heartbeat` per phase. Do not push (the
  parent reviews then pushes).
- Shell discipline (mandatory, AGENTS.md): kill by explicit pid in its own
  invocation; verify in a separate command; recursive deletes with absolute
  literal paths; never end a compound command inside a directory a later
  step deletes.

Test command: from the worktree, `PYTHONPATH=<worktree>
~/memogarden/memogarden-api/.venv/bin/python -m pytest tests/ -q` (worktree
first on PYTHONPATH per the memogarden worktree convention).
