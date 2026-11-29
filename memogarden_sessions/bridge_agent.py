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

    # ---- control: request and yield only ----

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

    # ---- gated dispatch (refused unless the tab is agent-held) ----

    def fill(self, session: str, tab: int, target: str, value: str) -> dict:
        return self._call("fill", session=session, tab=tab, target=target, value=value)

    def click(self, session: str, tab: int, target: str) -> dict:
        return self._call("click", session=session, tab=tab, target=target)


if __name__ == "__main__":
    a = BridgeAgent()
    verb = sys.argv[1] if len(sys.argv) > 1 else "tabs"
    args = sys.argv[2:]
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
    elif verb == "snapshot":
        print(json.dumps(a.snapshot(session, int(args[1])), indent=2)[:4000])
    elif verb == "content":
        print(a.content(session, int(args[1])).get("text", "")[:2000])
    elif verb == "fill":
        print(json.dumps(a.fill(session, int(args[1]), args[2], args[3])))
    elif verb == "click":
        print(json.dumps(a.click(session, int(args[1]), args[2])))
    else:
        print("verbs: tabs|request_tab|release|snapshot|content|fill|click [session] [tab] ...",
              file=sys.stderr)
        sys.exit(1)
