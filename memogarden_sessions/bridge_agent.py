"""Thin agent client for the memogarden-sessions bridge daemon (slice 3a).

mg_client pattern one layer up: agents REQUEST and YIELD — operator verbs
(grant/commandeer) are ABSENT by construction, so an agent cannot seize
control even by misusing this client (RFC-013 §7: operator sovereignty).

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
import sys
from pathlib import Path

ROOT = Path(os.environ.get("MEMOGARDEN_SESSIONS_ROOT")
            or Path.home() / ".local" / "share" / "memogarden" / "sessions")
DAEMON_SOCK = ROOT / "daemon.sock"


class BridgeError(RuntimeError):
    pass


class BridgeAgent:
    """Agent-side verb surface. Operator verbs are deliberately absent."""

    def __init__(self, root: Path | None = None, timeout: float = 10.0) -> None:
        self.sock_path = (root or DAEMON_SOCK)
        self.timeout = timeout

    def _call(self, verb: str, _timeout: float | None = None, **params) -> dict:
        s = _socket.socket(_socket.AF_UNIX, _socket.SOCK_STREAM)
        s.settimeout(_timeout or self.timeout)
        try:
            s.connect(str(self.sock_path))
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

    def tabs(self, session: str) -> dict:
        return self._call("tabs", session=session)

    def snapshot(self, session: str, tab: int) -> dict:
        return self._call("snapshot", session=session, tab=tab)

    def content(self, session: str, tab: int) -> dict:
        return self._call("content", session=session, tab=tab)

    # ---- control: request, direct-claim, and yield ----

    def request_tab(self, session: str, tab: int, reason: str | None = None,
                    wait: float = 300.0) -> dict:
        """Request control of a tab. `reason` surfaces to the operator in
        the tab UI (hover + grant flow) — always say why you want it.

        BLOCKS until the grant lands (either grant path: tab-UI ✓ or
        `terrarium grant`) — no polling needed. Also returns on overtake
        (commandeer / tab closed → BridgeError) or after `wait` seconds
        (the request stays pending; the grant may still arrive later).
        wait=0 restores the legacy immediate `state='pending'` reply."""
        params: dict = {"session": session, "tab": tab, "wait": wait}
        if reason:
            params["reason"] = reason
        return self._call("request_tab", _timeout=wait + 30.0, **params)

    def release(self, session: str, tab: int) -> dict:
        return self._call("release", session=session, tab=tab)

    def claim(self, session: str, tab: int, reason: str | None = None) -> dict:
        """Take control of an UNCLAIMED tab immediately — no grant
        round-trip (2026-11-30 operator request). The shell pings the
        operator's desktop instead of blocking you, so `reason` still
        matters: it lands in the notification AND the custody fact.

        Refused (BridgeError) when the tab is operator-CLAIMED (the pin
        holds — read the refusal, don't retry) or PENDING (your earlier
        request awaits the operator's decision — wait for the grant or
        let it time out) or already agent-held."""
        params: dict = {"session": session, "tab": tab}
        if reason:
            params["reason"] = reason
        return self._call("claim", **params)

    # ---- tab creation (born agent-held) ----

    def new_tab(self, session: str, url: str | None = None,
                reason: str | None = None) -> dict:
        """Open a NEW tab in an existing session. Agent-created tabs are
        born agent-held — the one exception to request-and-yield (the
        composition-era design rule): no grant round-trip. Pass `reason`:
        it shows on the operator's held banner. Returns {'tab': <id>,
        'control': 'agent'}; ids renumber across session restarts — run
        `tabs` after."""
        params: dict = {}
        if url:
            params["url"] = url
        if reason:
            params["reason"] = reason
        return self._call("new_tab", session=session, **params)

    # ---- gated dispatch (refused unless the tab is agent-held) ----

    def fill(self, session: str, tab: int, target: str, value: str) -> dict:
        return self._call("fill", session=session, tab=tab, target=target, value=value)

    def click(self, session: str, tab: int, target: str) -> dict:
        return self._call("click", session=session, tab=tab, target=target)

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


if __name__ == "__main__":
    a = BridgeAgent()
    argv = sys.argv[1:]
    out_file = None
    if "--out" in argv:
        i = argv.index("--out")
        out_file = argv[i + 1]
        argv = argv[:i] + argv[i + 2:]
    verb = argv[0] if argv else "tabs"
    args = argv[1:]
    session = args[0] if args else "default"
    if verb == "tabs":
        print(json.dumps(a.tabs(session), indent=2))
    elif verb == "request_tab":
        # CLI form stays NON-blocking (wait=0): agents that want the
        # grant-notification wait should import BridgeAgent.request_tab
        print(json.dumps(a.request_tab(session, int(args[1]),
                                       args[2] if len(args) > 2 else None, wait=0)))
    elif verb == "release":
        print(json.dumps(a.release(session, int(args[1]))))
    elif verb == "claim":
        # claim <session> <tab> [reason] — immediate (no grant wait)
        print(json.dumps(a.claim(session, int(args[1]),
                                 args[2] if len(args) > 2 else None)))
    elif verb == "new_tab":
        # new_tab [session] [url] [reason]
        print(json.dumps(a.new_tab(session, args[1] if len(args) > 1 else None,
                                   args[2] if len(args) > 2 else None)))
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
    elif verb == "fill":
        print(json.dumps(a.fill(session, int(args[1]), args[2], args[3])))
    elif verb == "click":
        print(json.dumps(a.click(session, int(args[1]), args[2])))
    elif verb == "navigate":
        print(json.dumps(a.navigate(session, int(args[1]), args[2])))
    elif verb == "press_key":
        print(json.dumps(a.press_key(session, int(args[1]), args[2])))
    elif verb == "set_files":
        paths = args[3].split(",")
        print(json.dumps(a.set_files(session, int(args[1]), paths, target=args[2])))
    else:
        print("verbs: tabs|new_tab|request_tab|claim|release|snapshot|content|fill|"
              "click|navigate|press_key|set_files [session] [tab] ...",
              file=sys.stderr)
        sys.exit(1)
