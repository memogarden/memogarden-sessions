# ISSUES — memogarden-sessions

In-repo tracker (pre-remote heritage — the repo was local-only when this
file started; published as memogarden/memogarden-sessions 2026-11-30, so
GitHub issues are now available for NEW findings; this file stays as the
historical tracker). Findings reference the
first cooperative-session field review:
`~/sysinfo/incidents/2026-11-29-terrarium-first-coop-session-review.md`
(F = agent-side finding, O = operator observation).

Status vocabulary: `open` → `in progress` → `fixed (commit)` → `verified (e2e date)`.

---

## 1. Held-state slice: input fencing + held banner + grant notification

**Status:** fixed (21f8693 notification + cold-daemon arbiter-wipe fix, a33c31c
fence+banner) — wait-notification LIVE-VERIFIED 2026-11-29 (blocking
request_tab resolved in 3.01s on grant, granted_by recorded, clean release);
fence+banner smoke-verified (banner topmost, page unfocused, dispatch
unaffected, commandeer removes). **LIVE since 0.1.0-2 installed +
`default` restarted 2026-11-29 ~21:20 +08; 8/8 verb re-test passed on the
installed binary.**
**Findings:** O3 (operator input NOT fenced on agent-held tabs — a click
landed mid-hold and opened a modal), F4/O2 (grant produces no signal to the
agent — poll-watcher workaround), compound: no visible banner indicated the
control flip.

While a tab is agent-held:

1. **Pointer/scroll fencing** — operator clicks and wheel events on the page
   area must be inert (they currently reach the page and can disturb ongoing
   agent work). Operator override stays live: the tab strip (top 76px) is
   NOT fenced — commandeer (⬅) remains one click away (soft lock guards
   against accidents, not against the operator; arbiter docstring contract).
2. **Held-state banner** — an unmissable visual state on the fenced page:
   the operator must be able to SEE that the agent holds the tab and how to
   take it back.
3. **Keyboard fencing** — physical keystrokes must not land in the page
   while agent-held. Mechanism must NOT block agent dispatch
   (`fill`/`press_key` are per-webContents API calls, not focused-window
   input).
4. **Grant notification** — `request_tab` must resolve when the grant lands
   (daemon-side grant OR tab-UI grant), instead of the agent polling
   `tabs`. Commandeer-while-pending and tab close resolve the waiter with
   an error. Operator-side CLI `request` stays non-blocking (legacy
   behavior preserved when `wait` is absent/0).

**Acceptance:** smoke e2e — granted tab shows banner; synthetic pointer
events over the page area do not reach the page; release/commandeer
removes the fence; blocking `request_tab` resolves the moment a grant
arrives from either grant path; unit tests cover waiter resolution
(including overtake + timeout).

---

## 2. Dispatch coverage: `navigate` + `press_key` + `set_files`

**Status:** fixed (765b222) — smoke-verified: refusals while operator-held;
navigate in-place; press_key printable char + real Enter keydown; set_files
sets files AND fires the change event. **LIVE since 0.1.0-2 (11-29).**
**Findings:** F1 (no agent `navigate` — URL changes needed the
operator-side CLI, which opens a NEW tab, losing the held control),
F3 (no keyboard dispatch — slider-bound React inputs revert synthetic
value-sets), F2 (no file-input dispatch — photo upload forced a human
handover; `fill` cannot set `<input type="file">`).

Three new GATED dispatch verbs (agent-held tabs only, same gate as
fill/click):

1. **`navigate`** — in-place `webContents.loadURL` on the held tab.
   Returns the final URL; refs die as documented (re-snapshot).
2. **`press_key`** — real keystrokes via `webContents.sendInputEvent`
   (aliases for special keys, modifier support, optional `target` ref to
   focus-then-type).
3. **`set_files`** — file inputs via CDP `DOM.setFileInputFiles`
   (`webContents.debugger`): selector/ref + absolute paths; honest errors
   for missing files, non-file targets, debugger conflict (open DevTools).

**Acceptance:** smoke e2e — navigate changes the held tab's URL in place;
press_key types into a focused input and drives a keydown-bound handler;
set_files sets files on a file input and the change event fires (upload
handlers run); all three refused while operator-held (existing refusal
facts).

---

## 3. Client fixes: truthful fill, truthful snapshot, honest CLI output

**Status:** fixed (1ff0998 + skill half 48e17ee) — fill native-setter
smoke-verified against a React-style revert-loop canary; snapshot
selection state smoke-verified (chip aria-pressed + checkbox checked after
clicks); CLI --out LIVE-VERIFIED 2026-11-29 (full parseable JSON, summary
on stdout). **All LIVE in 0.1.0-2 (installed 11-29, 8/8 re-test).**
**Findings:** F5 (React controlled inputs revert `fill`s — framework value
tracker dedupes direct `.value` assignment, so the synthetic `input` event
is ignored and a re-render silently reverts), F8 (snapshot exposes no
selection state — checkbox/radio/chip picks unverifiable), F7 (agent CLI
`snapshot` output truncated mid-JSON at 4000 chars — unparseable), F6
(`content` is blind to form values — reads textContent, not `.value`;
verification channel lies).

1. **fill** — set values through the NATIVE value setter
   (`Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set`)
   so React's value tracker records the change; then input/change events.
   Works for input/textarea/select.
2. **snapshot** — add `checked` (bool | "mixed"), `pressed`, `selected`,
   `disabled` to walker entries.
3. **bridge_agent CLI** — full JSON by default (no mid-JSON truncation);
   `--out FILE` writes the full payload and prints a one-line summary;
   `content` untruncated.
4. **Skill documents the `content` blind spot** (form values live in
   `snapshot`, not `content`) — see issue 3's skill half in the same
   commit series as the SKILL.md update.

**Acceptance:** unit-level: snapshot entries carry selection fields (smoke
page with checkbox/chip); CLI snapshot emits parseable full JSON;
`--out` works. fill fix verified against a React-controlled input in the
live re-test (F5/F6/F7 are the review's regression canaries).

---

## 4. URL-drop on non-http(s) schemes (F1 family, found live 2026-11-29)

**Status:** open

While verifying the CLI this surfaced as a two-path gap, wider than the
review's cold-start URL-drop note:

- **Second-instance forward** (`bin/terrarium.js open <name> <url>` on an
  already-open session): `extractForwardedUrl` accepts ONLY
  `/^https?:\/\//` — `file://` and `data:` URLs forwarded to a running
  window are silently dropped (found live: a file:// forward produced no
  tab).
- **First-instance cold start**: `schemeArg` accepts any `<scheme>://` —
  file:// works, but `data:` URLs (no `://`) are dropped.

The first-instance shell-side extractor (`--mg-url` shape scan in
main.cjs) is already scheme-liberal; align the other two with it (same
shape regex), and consider `data:` support (a `:`-scheme test rather than
`://`).

**Acceptance:** `terrarium open <open-session> file://…` forwards and
opens a tab; `data:` URLs open on both paths.

---

*Filed: 2026-11-29, from the first coop-session field review.*
*Tracker note: statuses flipped to fixed/verified as chunks landed on
2026-11-29 evening (commits a3712b5 → 48e17ee); all three fix clusters
ship in package 0.1.0-2.*

---

## 5. Session-lifecycle slice: live-verification findings (found + fixed same session)

**Status:** fixed (b269a4f: blank initial tab + begin-summary open-flip wait;
8cbb957: broken `items` verb require — extensionless `.cjs`; 04d7033: wrong
content_path shard; 46a209e: machine from hostname not manifest) — all
merged to main; the blank-tab + summary fixes ship in package 0.1.0-4
(built, install pending operator tap). Found by the full live session-per-task
verification (begin/scope-guards/dehydrate/rehydrate/cull-drain-window-guard/
force-cull on a real session) and by the new cross-language parity test
(root repo test_items_parity.py) on its first runs.
**Findings:** fresh session opened an EMPTY window (tabs [] — no initial
tab); begin's JSON summary raced the shell's async open-flip; `items`
verb's extensionless require never resolved items.cjs (verb broken since
the rename); relPathInStore computed [:2]/[:2] — no real AttachmentStore
residence; items labeled machine from os.hostname() instead of the
manifest (drain parity).
