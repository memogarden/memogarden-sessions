"""Thin agent client for the memogarden-sessions bridge daemon (slice 3a).

mg_client pattern one layer up: agents USE and RELEASE. The operator sits
above in the hierarchy (2026-11-30 two-verb redesign): your use of THEIR
tab queues for auto-handover on their release, and never takes it away;
their use of YOUR tab takes it immediately. Both sides share the same two
verbs — the asymmetry is the hierarchy, not the verb set.

Blocking stdlib client — one connection per call, one JSON request, one
reply. Actors are client-asserted ('agent'); fs perms on daemon.sock are
the real access control (RFC-010 entity mapping deferred).

Replaces the composition-stage agent_client.py for the shell era; that one
stays for the legacy CDP daemon until it is retired.
"""
from __future__ import annotations

import json
import os
import socket as _socket
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(os.environ.get("MEMOGARDEN_SESSIONS_ROOT")
            or Path.home() / ".local" / "share" / "memogarden" / "sessions")
DAEMON_SOCK = ROOT / "daemon.sock"

# Sentinel for an EXPLICIT no-timeout call: `use` with wait=None blocks
# until the operator's release. None cannot carry that meaning — verbs
# that omit _timeout also arrive as None, so the two collided inside
# _call and blocking `use` died at the 10s constructor default while the
# daemon kept the queued ask (the 2026-11-30 `or`-fix and its ternary
# rewrite were identical no-ops for None; caught by the agent-surface
# slice, 2026-12-28).
BLOCKING = object()


class BridgeError(RuntimeError):
    pass


class BridgeAgent:
    """Agent-side verb surface. Operator verbs are deliberately absent."""

    # LAYERING (agent-surface slice, 2026-12-28): each layer must outwait
    # the layer below so the structured error from the layer closest to
    # the failure reaches the caller. Daemon hop budgets
    # (bridge_daemon.BridgeConnection.VERB_TIMEOUTS — shell budget + 3s)
    # + 3s here: the agent's socket wait must never fire before the
    # daemon's contextual hop-timeout message (the live hit: agent
    # default 10s vs navigate hop 33s — "timed out but landed" while the
    # page was still loading). Verbs that shape their own budget
    # (use/wait_for/screenshot/save_page) pass an explicit _timeout and
    # skip this table; `use` with wait=None passes the BLOCKING sentinel
    # (no socket timeout at all).
    VERB_BUDGETS_S = {
        "tabs": 11.0, "release": 11.0, "close_tab": 11.0,
        "snapshot": 16.0, "content": 16.0, "query": 16.0,
        "fill": 16.0, "click": 16.0, "scroll": 16.0, "new_tab": 16.0,
        "navigate": 36.0,
        "press_key": 11.0, "set_files": 26.0,
        "annotate_next_download": 11.0, "fetch": 36.0,
        # daemon FAN-OUT (per-session tabs hops of 8s each) — no single
        # hop counterpart; worst case scales with the estate
        "sessions": 30.0,
        # daemon-local (no shell hop): memory + a ROOT staged-files scan —
        # tabs-class budget is generous already (slice 4)
        "drain_status": 11.0,
    }

    def __init__(self, root: Path | None = None, timeout: float = 10.0) -> None:
        self.sock_path = (root or DAEMON_SOCK)
        self.timeout = timeout

    # ---- daemon ensure (agent-surface slice #5) ----

    DAEMON_SPAWN_WAIT_S = 5.0

    def _ensure_daemon(self, log_path: Path | None = None) -> bool:
        """Auto-spawn the daemon on first agent call: sock-wait + the
        venv/PYTHONPATH incantation was the fragilest setup step. Spawns
        THIS interpreter detached (`sys.executable -m
        memogarden_sessions.bridge_daemon`, start_new_session so it
        outlives the agent; inherited env keeps the interpreter/PYTHONPATH
        pairing), stdout/stderr appended to the state log, then waits for
        the sock. Returns True when the sock exists."""
        log = log_path or (Path.home() / ".local" / "state" / "terrarium"
                           / "bridge-daemon-stdout.log")
        try:
            log.parent.mkdir(parents=True, exist_ok=True)
            with open(log, "ab") as out:
                subprocess.Popen(
                    [sys.executable, "-m", "memogarden_sessions.bridge_daemon"],
                    stdout=out, stderr=out, stdin=subprocess.DEVNULL,
                    start_new_session=True,
                )
        except OSError as e:
            print(f"bridge_agent: daemon auto-spawn failed: {e}", file=sys.stderr)
            return False
        deadline = time.time() + self.DAEMON_SPAWN_WAIT_S
        while time.time() < deadline:
            if self.sock_path.exists():
                return True
            time.sleep(0.1)
        return self.sock_path.exists()

    def _connect(self, budget: float | None) -> "_socket.socket":
        """Connect to daemon.sock; on any connect OSError (absent/REFUSED
        sock, ENOTDIR, EACCES) auto-spawn the daemon ONCE and retry the
        connect (the spawned daemon may still be binding). Raises
        BridgeError with context when still unreachable. budget=None
        means a BLOCKING socket (settimeout(None) — the BLOCKING
        sentinel's wait-for-the-operator's-release `use`)."""
        last_err: Exception | None = None
        for attempt in (0, 1):
            s = _socket.socket(_socket.AF_UNIX, _socket.SOCK_STREAM)
            s.settimeout(budget)
            try:
                s.connect(str(self.sock_path))
                return s
            except OSError as e:
                s.close()
                last_err = e
                if attempt == 0 and self._ensure_daemon():
                    continue
                break
        raise BridgeError(
            f"bridge daemon unreachable at {self.sock_path} "
            f"(auto-spawn attempted; underlying: {last_err})") from None

    def _call(self, verb: str, _timeout: float | None | object = None, **params) -> dict:
        # Timeout semantics, three ways (the sentinel disambiguates what
        # None used to swallow — the 2026-11-30 `or`-fix and its ternary
        # rewrite were identical no-ops for None, so blocking `use` died
        # at the 10s constructor default while the daemon kept the queued
        # ask; agent-surface slice, 2026-12-28):
        #   _timeout=BLOCKING → settimeout(None): blocks until the daemon
        #     replies (`use` with wait=None waits for the operator's
        #     release — the operator ruling: no timeout unless you give
        #     one);
        #   _timeout=<number> → honored exactly (verbs that shape their
        #     own budget: wait_for/screenshot/save_page/use-with-wait);
        #   _timeout omitted (None) → the layering table above (hop + 3s);
        #     unknown verbs fall back to the constructor default.
        if _timeout is BLOCKING:
            budget = None
        elif _timeout is not None:
            budget = _timeout
        else:
            budget = self.VERB_BUDGETS_S.get(verb, self.timeout)
        s = self._connect(budget)
        try:
            s.sendall((json.dumps({"verb": verb, "params": {"actor": "agent", **params}}) + "\n").encode())
            buf = b""
            while b"\n" not in buf:
                chunk = s.recv(65536)
                if not chunk:
                    break
                buf += chunk
            res = json.loads(buf.decode())
            if not res.get("ok"):
                raise BridgeError(res.get("error") or "request failed")
            return res.get("result") or {}
        finally:
            s.close()

    # ---- introspection (ungated, RFC-013 §12.4) ----

    def sessions(self) -> dict:
        """Live-session discovery (agent-surface slice #2): every session
        the daemon holds a shell bridge for, each with its tab rows
        ({session, tabs:[{id,title,url,control,...}], activeId}); a
        session whose shell is unreachable lists with `error` instead of
        vanishing. Replaces guess-and-check / ls of the sessions root."""
        return self._call("sessions")

    def drain_status(self, session: str | None = None) -> dict:
        """Daemon-local capture/drain truth (slice 4, FG-4/FG-5):
        {daemon: {pid, started_at, root}, sessions: {<name>: {staged,
        dirs, pending_drain_timer, last_trigger}}} — `staged` filenames
        are the fact-minted confirmation channel (a file listed = its
        File fact NOT yet committed; a vanishing file = committed;
        .part = capture-in-flight); `last_trigger` carries the most
        recent attempt outcome (triggered | conflict | error | skipped,
        last 64). 409 bursts = a run is already active — normal batch
        behavior, not a wedge. Post-drain run state is the api's
        (GET /providers/<name>/runs — authoritative there). `session`
        narrows to one session; default = everything the daemon knows."""
        params: dict = {}
        if session:
            params["session"] = session
        return self._call("drain_status", **params)

    def tabs(self, session: str) -> dict:
        return self._call("tabs", session=session)

    def snapshot(self, session: str, tab: int) -> dict:
        return self._call("snapshot", session=session, tab=tab)

    def content(self, session: str, tab: int) -> dict:
        return self._call("content", session=session, tab=tab)

    def query(self, session: str, tab: int, selector: str,
              limit: int = 50, attrs: list[str] | None = None,
              html: bool = False) -> dict:
        """Raw-DOM query (issue #2): CSS selector -> matched elements with
        attributes + text — sees data-* attrs (WhatsApp's per-message
        data-id) and virtualized rows the a11y snapshot structurally
        cannot. Bounded: limit (default 50, max 500) rows, 300-char text,
        200-char attr values, 2000-char html (html=True). Returns {'count',
        'returned', 'truncated', 'matches': [{ref?, tag, text?, attrs,
        html?}], title, url}; a live snapshot ref may ride in `ref` so you
        can click/fill the match directly."""
        params: dict = {"session": session, "tab": tab,
                        "selector": selector, "limit": limit, "html": html}
        if attrs:
            params["attrs"] = [str(a) for a in attrs]
        return self._call("query", **params)

    def wait_for(self, session: str, tab: int, text: str | None = None,
                 text_gone: str | None = None, selector: str | None = None,
                 quiet: float | None = None, timeout: float = 20.0) -> dict:
        """Settle/await before snapshot (issue #4) — SPAs re-render async
        after every dispatch; this replaces guess-and-re-snapshot loops.
        EXACTLY ONE condition: `text` (appears), `text_gone` (absent),
        `selector` (matches), or `quiet` (no DOM mutations for N seconds —
        live SPAs may never settle; prefer text/selector there). Resolves
        {ok: true, waitedMs}; expiry returns {ok: false, timedOut} —
        structured, not an exception (a timed-out condition may still land
        later; re-check with snapshot/query)."""
        conds = [("text", text), ("text-gone", text_gone),
                 ("selector", selector), ("quiet", quiet)]
        given = [(k, v) for k, v in conds if v is not None]
        if len(given) != 1:
            raise ValueError("exactly one condition: text / text_gone / "
                             "selector / quiet")
        kind, value = given[0]
        budget = timeout if (isinstance(timeout, (int, float)) and timeout > 0) else 20.0
        return self._call("wait_for", _timeout=min(budget, 60.0) + 30.0,
                          session=session, tab=tab, kind=kind, value=value,
                          timeout=timeout)

    def screenshot(self, session: str, tab: int, out: str | None = None,
                   clip: list[float] | None = None) -> dict:
        """Capture the tab as PNG (issue #18) — the login-flow QR show-me,
        visual verification generally. Default landing zone is the
        session's screenshots/ dir (a custody stream — it drains as
        Attachment facts like downloads); `out` is an absolute override
        path, `clip` is viewport-relative [x, y, w, h]. Returns {'path',
        'bytes'} — multimodal agents can Read the file directly."""
        params: dict = {"session": session, "tab": tab}
        if out:
            params["out"] = str(out)
        if clip:
            params["clip"] = [float(n) for n in clip]
        return self._call("screenshot", _timeout=30.0, **params)

    # ---- control: use and release (the two verbs) ----

    def use(self, session: str, tab: int, reason: str | None = None,
            wait: float | None = None) -> dict:
        """USE a tab (2026-11-30 two-verb model — the operator sits above
        you; `reason` reaches them via the desktop notification, the amber
        chip, and the custody fact — always say why).

        open tab      → yours immediately (non-exclusive dispatch is also
                        allowed on open tabs; `use` is for EXCLUSIVE use)
        your own tab  → no-op success
        operator-held → your ask QUEUES (nothing taken): with the default
                        `wait=None` this call BLOCKS until their release
                        hands the tab over (the operator ruling: no
                        timeout unless you give one); `wait=N` withdraws
                        the ask after N seconds; `wait=0` queues without
                        blocking (returns {'queued': true}). Their release
                        resolves you; their take-over does NOT — you just
                        lose the tab (next dispatch refuses; re-use to
                        re-queue).
        Returns {'control': 'agent'|'operator', ...}; run `tabs` after —
        ids renumber and the operator may have taken it meanwhile."""
        params: dict = {"session": session, "tab": tab, "wait": wait}
        if reason:
            params["reason"] = reason
        # wait=None → BLOCKING (the sentinel: settimeout(None) — block
        # until their release; passing None here would mean "unspecified"
        # and fall to the layering table, killing the queued ask);
        # wait=0/N → the daemon replies after queueing (or on withdraw),
        # so a small pad over the wait budget suffices
        timeout = BLOCKING if wait is None else max(wait, 0) + 30.0
        return self._call("use", _timeout=timeout, **params)

    def release(self, session: str, tab: int) -> dict:
        """Let go of a tab you hold → open. While only QUEUED on an
        operator-held tab, this withdraws your ask. Returns {'to':
        'open'|'agent'|'withdrawn'}."""
        return self._call("release", session=session, tab=tab)

    # ---- tab creation (born agent-held) ----

    def new_tab(self, session: str, url: str | None = None,
                reason: str | None = None) -> dict:
        """Open a NEW tab in an existing session. Agent-created tabs are
        born agent-held — the composition-era design rule (a `use` at
        birth: no ask needed for a tab you create). Pass `reason`:
        it shows on the operator's held banner. Returns {'tab': <id>,
        'control': 'agent'}; ids renumber across session restarts — run
        `tabs` after."""
        params: dict = {}
        if url:
            params["url"] = url
        if reason:
            params["reason"] = reason
        return self._call("new_tab", session=session, **params)

    def close_tab(self, session: str, tab: int) -> dict:
        """Close a tab YOU hold — the tidy-up half of new_tab. Refused on
        open and operator-held tabs: the operator's browsing is theirs
        (closing is destructive, not "light" input)."""
        return self._call("close_tab", session=session, tab=tab)

    # ---- dispatch (refused ONLY on operator-held tabs — open tabs accept
    # light, non-exclusive input; `use` is for exclusive use) ----

    def fill(self, session: str, tab: int, target: str, value: str) -> dict:
        return self._call("fill", session=session, tab=tab, target=target, value=value)

    def click(self, session: str, tab: int, target: str,
              real_click: bool | None = None) -> dict:
        """Issue #28: click via a trusted pointer sequence by default on
        snapshot refs (mouseMoved → mousePressed → mouseReleased at the
        element's bounding-box center, CDP Input.dispatchMouseEvent) —
        activates pointer-event-gated rows a synthetic el.click() cannot
        (WhatsApp Web chat rows). CSS selectors stay synthetic unless
        real_click=True; real_click=False forces synthetic on a ref. The
        synthetic click is the automatic fallback when the real path
        cannot dispatch (debugger held by DevTools, zero-size rect),
        reported as mode 'synthetic-fallback'. Results carry mode ('real'
        | 'synthetic' | 'synthetic-fallback') + a best-effort hit-check —
        the old bare {ok: true} could not tell a landed click from a
        swallowed one."""
        params = {"session": session, "tab": tab, "target": target}
        if real_click is not None:
            params["real_click"] = bool(real_click)
        return self._call("click", **params)

    def navigate(self, session: str, tab: int, url: str) -> dict:
        """In-place navigation of the HELD tab (F1) — control persists,
        refs die (re-snapshot after). Not the CLI's `open`, which spawns
        a NEW tab."""
        return self._call("navigate", session=session, tab=tab, url=url)

    def press_key(self, session: str, tab: int, key: str,
                  modifiers: list[str] | None = None, target: str | None = None) -> dict:
        """Real keystrokes (F3) — reaches React/slider-bound inputs that
        ignore synthetic value-sets. `target` (ref/CSS) is focused first.
        Special keys: Enter Tab Escape Backspace Delete ArrowUp/Down/Left/
        Right Home End PageUp PageDown Insert; single chars type literally."""
        params: dict = {"session": session, "tab": tab, "key": key}
        if modifiers:
            params["modifiers"] = list(modifiers)
        if target:
            params["target"] = target
        return self._call("press_key", **params)

    def set_files(self, session: str, tab: int, paths: list[str],
                  target: str = "input[type=file]", index: int = 0) -> dict:
        """Set files on a file input (F2) — the upload-handover killer.
        `paths` are absolute local paths (agent and shell share the fs)."""
        return self._call("set_files", session=session, tab=tab,
                          target=target, paths=[str(p) for p in paths], index=index)

    def annotate_next_download(self, session: str, tab: int,
                               annotations: dict) -> dict:
        """Arm context for the NEXT download started on this tab (the
        whatsapp-attachment slice: wa_chat_jid/wa_message_id armed before
        clicking a message's download button). One slot per tab, consumed
        by the first download, TTL-guarded (~90s) — arm immediately before
        the click."""
        return self._call("annotate_next_download", session=session,
                          tab=tab, annotations=annotations)

    def save_page(self, session: str, tab: int, *, mode: str = "mhtml",
                  name: str | None = None,
                  annotation: dict | None = None) -> dict:
        """Save the tab's page into the session downloads/ custody stream
        (save-page slice R5): MHTML (default) / HTML / HTML+assets per
        `mode`; the capture drains as File facts like any download.
        `annotation` rides the verb arg DIRECTLY — annotate_next_download's
        slot is consumed on will-download, which savePage never fires.
        Returns {ok, mode, filename, filenames, resources} (filenames lists
        main + resource captures so you can correlate). There is NO actor
        argument: the actor resolves from tab control state at capture time
        (agent-held → 'agent', open → 'operator') — never trust a verb
        param for provenance."""
        params: dict = {"session": session, "tab": tab, "mode": mode}
        if name:
            params["name"] = name
        if annotation is not None:
            params["annotation"] = annotation
        # client budget pads the daemon's 60s save_page class (a reply
        # arriving after the client gave up would be discarded)
        return self._call("save_page", _timeout=70.0, **params)

    def fetch(self, session: str, tab: int, url: str,
              max_bytes: int | None = None) -> dict:
        """Page-context authenticated fetch (agent-surface slice #4): runs
        in the tab's origin via the same execution mechanism content/query
        use — the session's cookies ride along, NO navigation happens;
        CORS applies exactly as the page's own fetch would (a cross-origin
        read needs the server's allow — read the failure honestly, don't
        blind-retry). DISPATCH-class: in-page JS can mutate page state
        (service workers, caches) — refused on operator-held tabs.
        Returns {status, ok, contentType, body, bytes, total, truncated,
        url} — body capped (max_bytes, default 100k, hard cap 1M),
        truncation honest."""
        params: dict = {"session": session, "tab": tab, "url": url}
        if max_bytes is not None:
            params["max_bytes"] = int(max_bytes)
        return self._call("fetch", **params)

    def scroll(self, session: str, tab: int, selector: str | None = None,
               *, top: float | None = None, by: float | None = None) -> dict:
        """Pure-JS scroll on a container (or the page when selector is None).
        Sets scrollTop = top, or scrollTop += by, and returns
        {ok, scrollTop, scrollHeight, clientHeight}. Unmapped-safe in
        --background sessions (zero compositor involvement)."""
        params: dict = {"session": session, "tab": tab}
        if selector:
            params["selector"] = selector
        if top is not None:
            params["top"] = float(top)
        if by is not None:
            params["by"] = float(by)
        return self._call("scroll", **params)


def _scan_flags(args: list[str], value_flags: tuple[str, ...],
                bool_flags: tuple[str, ...] = ()) -> tuple[list[str], dict]:
    """Pull --flag value / --bool flags out of the tail args, preserving
    positional order. Unknown or value-less flags are usage errors (the
    CLI is strict: a typo must not silently change meaning)."""
    pos: list[str] = []
    fl: dict = {}
    i = 0
    while i < len(args):
        a = args[i]
        if a in value_flags:
            if i + 1 >= len(args):
                _usage(f"{a} needs a value")
            fl[a] = args[i + 1]
            i += 2
        elif a in bool_flags:
            fl[a] = True
            i += 1
        elif a.startswith("--"):
            _usage(f"unknown flag: {a}")
        else:
            pos.append(a)
            i += 1
    return pos, fl


def _tabs_compact_lines(res: dict) -> list[str]:
    """`tabs --compact` renderer (agent-surface slice): id/control/title/url
    TSV — one row per tab, glanceable on a phone, still paste-able."""
    lines = []
    for row in res.get("tabs", []):
        lines.append("\t".join([
            str(row.get("id")),
            str(row.get("control", "open")),
            str(row.get("title", "") or ""),
            str(row.get("url") or ""),
        ]))
    return lines


def _usage(err: str | None = None) -> None:
    """Usage text. With `err`: stderr + exit 1; without: stdout (help).
    Bare invocation is an ERROR — it used to fall through to `tabs`
    silently (issue #6)."""
    text = (
        "usage: bridge_agent <verb> [session] [args...]\n"
        "\n"
        "  sessions                                list live sessions + their tabs\n"
        "                                          (daemon-known; unreachable shells\n"
        "                                          list with an error, not silently)\n"
        "  tabs <session> [--compact]              list tabs + control state (run first);\n"
        "                                          --compact prints id/control/title/url TSV\n"
        "  use <session> <tab> [reason]            exclusive use; CLI form queues without blocking\n"
        "  release <session> <tab>                 let go / withdraw a queued ask\n"
        "  new_tab [session] [--url U] [--reason R]\n"
        "                                          new tab, born agent-held ([url] [reason]\n"
        "                                          positionals still work — the flags are\n"
        "                                          strict-scanned aliases: a stray --verb\n"
        "                                          errors instead of opening a search)\n"
        "  close_tab <session> <tab>               close a tab YOU hold (new_tab's tidy-up half)\n"
        "  snapshot <session> <tab> [--out F]      a11y-ish refs (full JSON; --out writes the file)\n"
        "  content <session> <tab> [--out F]       page text (untruncated; --out writes the file)\n"
        "  query <session> <tab> <selector>        raw-DOM matches + attrs [--limit N] [--attrs a,b] [--html]\n"
        "  wait_for <session> <tab> (--text S | --text-gone S | --selector CSS | --quiet SEC)\n"
        "                                   [--timeout N] — settle before snapshot\n"
        "  screenshot <session> <tab> [--out F]    tab -> PNG (default: the session's\n"
        "                                   screenshots/ custody stream); --clip x,y,w,h\n"
        "  fill <session> <tab> <ref|sel> <value>  agent dispatch (refused on operator-held tabs)\n"
        "  click <session> <tab> <ref|sel> [--real]  refs dispatch a REAL pointer\n"
        "                                   sequence (issue #28); [--real] forces it on\n"
        "                                   a CSS selector; results carry mode + hit\n"
        "  navigate <session> <tab> <url>\n"
        "  press_key <session> <tab> <key>\n"
        "  set_files <session> <tab> <selector> <comma,paths>\n"
        "  annotate_next_download <session> <tab> <json>  arm context consumed by\n"
        "                                   the tab's next download (whatsapp slice)\n"
        "  save_page <session> <tab> [--mode mhtml|html|html+assets]\n"
        "                                   [--name N] [--annotation JSON]  capture the\n"
        "                                   page into downloads/ (drains as File facts)\n"
        "  scroll <session> <tab> [sel] [--top N | --by N]  pure-JS container/page scroll\n"
        "  fetch <session> <tab> <url> [--max-bytes N]  page-context authenticated\n"
        "                                   fetch (cookies ride along; CORS applies;\n"
        "                                   DISPATCH-class — refused on operator-held;\n"
        "                                   returns {status, body} capped + truncated)\n"
        "  drain_status [session]                  capture/drain truth (daemon-local):\n"
        "                                   staged filenames (a vanishing file = its\n"
        "                                   File fact committed), pending drain\n"
        "                                   timers, last trigger outcome (last 64)\n"
        "\n"
        "help: -h | --help | help.  Import BridgeAgent for the complete surface\n"
        "(blocking use with wait=None, exceptions instead of exit codes).\n"
    )
    if err:
        print("bridge_agent: " + err, file=sys.stderr)
        print(text, file=sys.stderr)
        sys.exit(1)
    print(text)
    sys.exit(0)


if __name__ == "__main__":
    a = BridgeAgent()
    argv = sys.argv[1:]
    out_file = None
    if "--out" in argv:
        i = argv.index("--out")
        if i + 1 >= len(argv):
            _usage("--out needs a file argument")
        out_file = argv[i + 1]
        argv = argv[:i] + argv[i + 2:]
    verb = argv[0] if argv else None
    if verb in ("-h", "--help", "help"):
        _usage()
    if verb is None:
        _usage("bare invocation is an error — name a verb (-h for usage)")
    args = argv[1:]
    session = args[0] if args else "default"
    try:
        if verb == "sessions":
            print(json.dumps(a.sessions(), indent=2))
        elif verb == "drain_status":
            # drain_status [session] — session OPTIONAL (default: all the
            # daemon knows); unlike tabs-class verbs there is no implicit
            # "default" session. _scan_flags keeps the CLI strict (a stray
            # --flag is a usage error, not a session name).
            pos, _fl = _scan_flags(args, ())
            if len(pos) > 1:
                _usage("drain_status: too many arguments (expected [session])")
            print(json.dumps(a.drain_status(pos[0] if pos else None), indent=2))
        elif verb == "tabs":
            pos, fl = _scan_flags(args, (), ("--compact",))
            res = a.tabs(pos[0] if pos else "default")
            if "--compact" in fl:
                for line in _tabs_compact_lines(res):
                    print(line)
            else:
                print(json.dumps(res, indent=2))
        elif verb == "use":
            # use <session> <tab> [reason] — CLI form queues WITHOUT blocking
            # (wait=0): the import surface is the complete one (default there
            # blocks until the operator's release).
            print(json.dumps(a.use(session, int(args[1]),
                                   args[2] if len(args) > 2 else None, wait=0)))
        elif verb == "release":
            print(json.dumps(a.release(session, int(args[1]))))
        elif verb == "new_tab":
            # new_tab [session] [url] [reason] — --url/--reason are strict-
            # scanned value-flag aliases for the positionals: `new_tab default
            # --url X` opens X (the old bypass fed the literal "--url" to the
            # omnibox and DuckDuckGo searched it), and a stray --flag errors
            # loudly instead of silently changing meaning.
            pos, fl = _scan_flags(args, ("--url", "--reason"))
            if len(pos) > 3:
                _usage("new_tab: too many arguments (expected [session] [url] [reason])")
            if "--url" in fl and len(pos) > 1:
                _usage("new_tab: url given twice (positional and --url)")
            if "--reason" in fl and len(pos) > 2:
                _usage("new_tab: reason given twice (positional and --reason)")
            ntab_session = pos[0] if pos else "default"
            ntab_url = fl.get("--url", pos[1] if len(pos) > 1 else None)
            ntab_reason = fl.get("--reason", pos[2] if len(pos) > 2 else None)
            print(json.dumps(a.new_tab(ntab_session, ntab_url, ntab_reason)))
        elif verb == "close_tab":
            print(json.dumps(a.close_tab(session, int(args[1]))))
        elif verb == "snapshot":
            res = a.snapshot(session, int(args[1]))
            # FULL JSON — the old [:4000] slice cut mid-object and produced
            # unparseable output (F7); --out redirects the payload to a file
            text = json.dumps(res, indent=2)
            if out_file:
                Path(out_file).write_text(text)
                print(f"snapshot -> {out_file} ({len(res.get('entries', []))} entries)")
            else:
                print(text)
        elif verb == "content":
            text = a.content(session, int(args[1])).get("text", "")
            if out_file:
                Path(out_file).write_text(text)
                print(f"content -> {out_file} ({len(text)} chars)")
            else:
                print(text)  # untruncated (F7)
        elif verb == "query":
            pos, fl = _scan_flags(args, ("--limit", "--attrs"), ("--html",))
            if len(pos) < 3:
                _usage("query: missing arguments (need session, tab, selector)")
            limit = int(fl.get("--limit", "50"))
            attrs = ([a.strip() for a in fl["--attrs"].split(",") if a.strip()]
                     if "--attrs" in fl else None)
            res = a.query(pos[0], int(pos[1]), pos[2],
                          limit=limit, attrs=attrs, html="--html" in fl)
            if out_file:
                Path(out_file).write_text(json.dumps(res, indent=2))
                print(f"query -> {out_file} ({res.get('returned', 0)}/{res.get('count', 0)} matches)")
            else:
                print(json.dumps(res, indent=2))
        elif verb == "wait_for":
            pos, fl = _scan_flags(args, ("--text", "--text-gone", "--selector",
                                         "--quiet", "--timeout"))
            if len(pos) < 2:
                _usage("wait_for: missing arguments (need session, tab)")
            conds = [k for k in ("--text", "--text-gone", "--selector", "--quiet") if k in fl]
            if len(conds) != 1:
                _usage("wait_for: exactly one of --text / --text-gone / --selector / --quiet")
            timeout = float(fl.get("--timeout", "20"))
            kw = {"--text": "text", "--text-gone": "text_gone",
                  "--selector": "selector", "--quiet": "quiet"}
            res = a.wait_for(pos[0], int(pos[1]), timeout=timeout,
                             **{kw[conds[0]]: fl[conds[0]]})
            print(json.dumps(res, indent=2))
        elif verb == "screenshot":
            pos, fl = _scan_flags(args, ("--clip",))
            if len(pos) < 2:
                _usage("screenshot: missing arguments (need session, tab)")
            clip = None
            if "--clip" in fl:
                try:
                    clip = [float(x) for x in fl["--clip"].split(",")]
                except ValueError as exc:
                    _usage(f"screenshot: bad --clip ({exc})")
                if len(clip) != 4:
                    _usage("screenshot: --clip needs x,y,w,h")
            res = a.screenshot(pos[0], int(pos[1]), out=out_file, clip=clip)
            print(json.dumps(res, indent=2))
        elif verb == "fill":
            print(json.dumps(a.fill(session, int(args[1]), args[2], args[3])))
        elif verb == "click":
            pos, fl = _scan_flags(args, (), ("--real",))
            if len(pos) < 3:
                _usage("click: missing arguments (need session, tab, target)")
            real = fl.get("--real", False) or None  # absent = shell decides
            print(json.dumps(a.click(session, int(pos[1]), pos[2], real_click=real)))
        elif verb == "navigate":
            print(json.dumps(a.navigate(session, int(args[1]), args[2])))
        elif verb == "press_key":
            print(json.dumps(a.press_key(session, int(args[1]), args[2])))
        elif verb == "set_files":
            paths = args[3].split(",")
            print(json.dumps(a.set_files(session, int(args[1]), paths, target=args[2])))
        elif verb == "annotate_next_download":
            # annotate_next_download <session> <tab> '<json>'
            if len(args) < 3:
                _usage("annotate_next_download needs <session> <tab> <json>")
            try:
                annotations = json.loads(args[2])
            except ValueError as exc:
                _usage(f"annotations is not valid JSON: {exc}")
            print(json.dumps(a.annotate_next_download(session, int(args[1]), annotations)))
        elif verb == "save_page":
            # save_page <session> <tab> [--mode mhtml|html|html+assets]
            #           [--name N] [--annotation JSON]
            pos, fl = _scan_flags(args, ("--mode", "--name", "--annotation"))
            if len(pos) < 2:
                _usage("save_page: missing arguments (need session, tab)")
            annotation = None
            if "--annotation" in fl:
                try:
                    annotation = json.loads(fl["--annotation"])
                except ValueError as exc:
                    _usage(f"annotation is not valid JSON: {exc}")
            print(json.dumps(a.save_page(pos[0], int(pos[1]),
                                         mode=fl.get("--mode", "mhtml"),
                                         name=fl.get("--name"),
                                         annotation=annotation)))
        elif verb == "scroll":
            pos, fl = _scan_flags(args, ("--top", "--by"))
            if len(pos) < 2:
                _usage("scroll: missing arguments (need session, tab)")
            sel = pos[2] if len(pos) > 2 else None
            top = float(fl["--top"]) if "--top" in fl else None
            by = float(fl["--by"]) if "--by" in fl else None
            print(json.dumps(a.scroll(pos[0], int(pos[1]), sel, top=top, by=by)))
        elif verb == "fetch":
            # fetch <session> <tab> <url> [--max-bytes N]
            pos, fl = _scan_flags(args, ("--max-bytes",))
            if len(pos) < 3:
                _usage("fetch: missing arguments (need session, tab, url)")
            mb = int(fl["--max-bytes"]) if "--max-bytes" in fl else None
            print(json.dumps(a.fetch(pos[0], int(pos[1]), pos[2], max_bytes=mb)))
        else:
            _usage("unknown verb: " + str(verb))
    except IndexError:
        _usage(f"{verb}: missing arguments")
    except ValueError as exc:
        _usage(f"{verb}: bad argument ({exc})")
    except BridgeError as exc:
        # one line, no traceback (agent-surface slice): the daemon's error
        # message IS the content — a stack of agent frames is noise on a
        # CLI surface agents read
        print(f"bridge_agent: {exc}", file=sys.stderr)
        sys.exit(1)
