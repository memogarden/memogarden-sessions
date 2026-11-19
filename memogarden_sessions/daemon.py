"""memogarden-sessions daemon - governs live sessions.

One daemon per machine/user; the CLI (and later the agent SDK) talk to it
over a unix socket at <root>/daemon.sock - filesystem permissions are the
access control; no network ports anywhere (RFC-013 §4: pipes for the
browser, local socket for the daemon).

The daemon owns the CDP connection for every governed session. Shutdown
(`shutdown` command or SIGTERM) closes governed browsers via SIGTERM -
Chromium crash-classifies every programmatic close anyway, but SIGTERM
snapshots the COMPLETE session (CDP teardown snapshots partially), and
restore works from the recovery path (verified) - then marks their
manifests dehydrated. A hard-killed daemon leaves stale manifests, which
recover exactly like detached sessions do.

Wire format: one JSON request per connection, one JSON response back,
newline-terminated. Internal and boring by design - the HTTP API step is
an adapter over the same handlers.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

from memogarden_sessions.arbiter import AGENT
from memogarden_sessions.governed import GovernedSession
from memogarden_sessions.runtime import find_browser_pid
from memogarden_sessions.store import Session, default_root, list_sessions
from memogarden_sessions.trigger import maybe_trigger_after_close

SOCK_NAME = "daemon.sock"
PID_NAME = "daemon.pid"
LOG_NAME = "daemon.log"
CLIENT_TIMEOUT = 30.0


# ------------------------------------------------------------- client side

def _sock_path(root) -> Path:
    return Path(root) / SOCK_NAME


def request(root, payload, timeout=CLIENT_TIMEOUT) -> dict:
    """One JSON request over the unix socket; returns the response dict."""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(str(_sock_path(root)))
        s.sendall((json.dumps(payload) + "\n").encode())
        buf = b""
        while not buf.endswith(b"\n"):
            chunk = s.recv(65536)
            if not chunk:
                break
            buf += chunk
    finally:
        s.close()
    if not buf:
        raise ConnectionError("daemon closed the connection")
    return json.loads(buf.decode())


def is_alive(root) -> bool:
    try:
        return bool(request(root, {"cmd": "ping"}, timeout=2.0).get("ok"))
    except (ConnectionError, OSError, ValueError):
        return False


def ensure(root, spawn_timeout: float = 15.0) -> None:
    """Make sure a daemon is running (spawn detached if not)."""
    if is_alive(root):
        return
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    log = (root / LOG_NAME).open("a")
    subprocess.Popen(
        [sys.executable, "-m", "memogarden_sessions.daemon", "--root", str(root)],
        stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    log.close()
    deadline = time.monotonic() + spawn_timeout
    while time.monotonic() < deadline:
        if is_alive(root):
            return
        time.sleep(0.25)
    raise ConnectionError(
        "daemon did not become reachable - see %s" % (root / LOG_NAME))


# -------------------------------------------------------------- daemon side

class Daemon:
    def __init__(self, root, pw):
        self.root = Path(root)
        self.pw = pw
        self.gov = {}  # name -> GovernedSession
        self.stopping = False

    async def serve(self):
        sock = _sock_path(self.root)
        self.root.mkdir(parents=True, exist_ok=True)
        if sock.exists():
            try:
                request(self.root, {"cmd": "ping"}, timeout=1.0)
                raise RuntimeError(
                    "another daemon is already serving %s" % sock)
            except (ConnectionError, OSError, ValueError):
                sock.unlink()  # stale socket from a dead daemon
        (self.root / PID_NAME).write_text(str(os.getpid()) + "\n")

        server = await asyncio.start_unix_server(self._handle, path=str(sock))
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, self._begin_stop)
        print("[daemon] serving at %s (pid %d)" % (sock, os.getpid()), flush=True)
        last_poll = 0.0
        try:
            while not self.stopping:
                now = asyncio.get_running_loop().time()
                if now - last_poll >= 0.5:
                    last_poll = now
                    await self._poll_commandeer_requests()
                await asyncio.sleep(0.2)
        finally:
            server.close()
            await self._shutdown()

    async def _poll_commandeer_requests(self):
        """The soft-lock pane's Commandeer button sets a page flag; the
        daemon polls agent-held pages for it (this is what makes the
        in-browser override work outside the spike's feel loop)."""
        for name, gov in list(self.gov.items()):
            for tab_id, page in list(gov.pages.items()):
                t = gov.arbiter.tabs.get(tab_id)
                if t is None or t.state != AGENT:
                    continue
                try:
                    wants = await page.evaluate(
                        "() => window.__mg_commandeer_request === true")
                except Exception:
                    continue
                if wants:
                    try:
                        await page.evaluate(
                            "() => { window.__mg_commandeer_request = false; }")
                    except Exception:
                        pass
                    gov.arbiter.operator_commandeer(
                        tab_id, actor="operator",
                        reason="in-browser override button")

    def _begin_stop(self):
        self.stopping = True

    async def _shutdown(self):
        closed = []
        for name, gov in list(self.gov.items()):
            try:
                await gov.close()
                s = self.s_for(name)
                s.purge_cache()
                s.mark_clean_exit()
                s.mark_dehydrated()
                closed.append(name)
            except Exception as exc:
                print("[daemon] error closing %s: %s" % (name, exc), flush=True)
        self.gov.clear()
        # Post-close drain trigger (D-2): ask MemoGarden to run the
        # sessions provider now; fire-and-forget, heartbeat is the
        # fallback. Never blocks shutdown (INV-4).
        if closed:
            try:
                await maybe_trigger_after_close(self.root, closed)
            except Exception as exc:
                print("[daemon] drain trigger error: %s" % exc, flush=True)
        for path in (_sock_path(self.root), self.root / PID_NAME):
            try:
                path.unlink()
            except OSError:
                pass
        print("[daemon] stopped", flush=True)

    def s_for(self, name) -> Session:
        return Session(self.root, name)

    def _gov(self, req) -> GovernedSession:
        name = req["name"]
        gov = self.gov.get(name)
        if gov is None:
            raise RuntimeError(
                "session %r is not governed (open it with --governed)" % name)
        return gov

    async def _handle(self, reader, writer):
        try:
            line = await asyncio.wait_for(reader.readline(), timeout=CLIENT_TIMEOUT)
            if not line:
                return
            try:
                req = json.loads(line.decode())
                resp = await self._dispatch(req)
            except Exception as exc:
                resp = {"ok": False, "error": str(exc)}
            writer.write((json.dumps(resp) + "\n").encode())
            await writer.drain()
        except Exception:
            pass
        finally:
            writer.close()

    async def _dispatch(self, req) -> dict:
        cmd = req.get("cmd")
        if cmd == "shutdown":
            self.stopping = True
            return {"ok": True, "result": "stopping"}
        handler = getattr(self, "cmd_%s" % cmd, None) if cmd else None
        if handler is None:
            return {"ok": False, "error": "unknown command %r" % cmd}
        result = await handler(req)
        return {"ok": True, "result": result}

    # --------------------------------------------------------- handlers

    async def cmd_ping(self, req):
        return "pong"

    async def cmd_open(self, req):
        name = req["name"]
        urls = req.get("urls", [])
        s = self.s_for(name)
        if not s.exists():
            raise RuntimeError("no session %r - create it first" % name)
        if name in self.gov:
            raise RuntimeError("session %r is already governed here" % name)
        if s.is_running():
            raise RuntimeError(
                "session %r is already open (detached? close it first)" % name)
        gov = GovernedSession(s, self.pw)
        await gov.launch(urls)
        self.gov[name] = gov
        pid = find_browser_pid(s.profile)
        s.mark_open(pid)
        return {"pid": pid, "tabs": sorted(gov.pages)}

    async def cmd_close(self, req):
        name = req["name"]
        gov = self.gov.pop(name, None)
        if gov is None:
            raise RuntimeError("session %r is not governed here" % name)
        await gov.close()
        s = self.s_for(name)
        freed = s.purge_cache()
        s.mark_clean_exit()
        s.mark_dehydrated()
        # Post-close drain trigger (D-2): fire-and-forget, never blocks
        # the close reply (INV-4); heartbeat is the fallback.
        try:
            await maybe_trigger_after_close(self.root, [name])
        except Exception as exc:
            print("[daemon] drain trigger error: %s" % exc, flush=True)
        return {"cache_reclaimed": freed}

    async def cmd_status(self, req):
        return {"sessions": list_sessions(self.root), "governed": sorted(self.gov)}

    async def cmd_tabs(self, req):
        return await self._gov(req).tab_states()

    async def cmd_send(self, req):
        return self._gov(req).arbiter.agent_request(int(req["tab"]))

    async def cmd_grant(self, req):
        return self._gov(req).arbiter.operator_grant(int(req["tab"]))

    async def cmd_commandeer(self, req):
        return self._gov(req).arbiter.operator_commandeer(
            int(req["tab"]), actor="operator", reason=req.get("reason"))

    async def cmd_release(self, req):
        return self._gov(req).arbiter.agent_release(int(req["tab"]))

    # ---- agent work verbs (gated: agent dispatch on agent-held tabs only) ----

    async def cmd_navigate(self, req):
        return await self._gov(req).agent_navigate(int(req["tab"]), req["url"])

    async def cmd_fill(self, req):
        # target = CSS selector or 'ref:eN' (from snapshot)
        return await self._gov(req).agent_fill(
            int(req["tab"]), req.get("target") or req.get("selector"),
            req.get("value", ""))

    async def cmd_click(self, req):
        return await self._gov(req).agent_click(
            int(req["tab"]), req.get("target") or req.get("selector"))

    async def cmd_paste(self, req):
        # clipboard -> field INSIDE the browser; the daemon/agent only
        # learn the character count, never the secret
        return await self._gov(req).agent_paste(
            int(req["tab"]), req.get("target") or req.get("selector"))

    async def cmd_type_clipboard(self, req):
        # trusted keystrokes from the OS clipboard, fed in daemon memory;
        # the daemon/agent only learn the character count, never the secret
        return await self._gov(req).agent_type_clipboard(
            int(req["tab"]), req.get("target") or req.get("selector"))

    async def cmd_content(self, req):
        # ungated introspection - control gates input, not reads
        return await self._gov(req).read_content(int(req["tab"]))

    async def cmd_snapshot(self, req):
        # ungated introspection: a11y-ish tree with element refs, all frames
        return await self._gov(req).snapshot(int(req["tab"]))

    async def cmd_wait_for(self, req):
        # ungated: poll every frame for text or selector
        return await self._gov(req).wait_for(
            int(req["tab"]), text=req.get("text"),
            selector=req.get("target") or req.get("selector"),
            timeout=float(req.get("timeout", 10)))

    async def cmd_new_tab(self, req):
        gov = self._gov(req)
        page = await gov.context.new_page()
        if req.get("url"):
            try:
                await page.goto(req["url"], wait_until="load")
            except Exception:
                pass
        tab_id = None
        for _ in range(10):
            tab_id = next((t for t, p in gov.pages.items() if p is page), None)
            if tab_id is not None:
                break
            await asyncio.sleep(0.2)
        if tab_id is None:
            raise RuntimeError("new tab adoption failed")
        # Exhibit B: agent-created tabs belong to the branching agent
        gov.arbiter.operator_grant(tab_id, actor="daemon:new_tab")
        return {"tab": tab_id}

    async def cmd_close_tab(self, req):
        gov = self._gov(req)
        tab_id = int(req["tab"])
        t = gov.arbiter.tabs.get(tab_id)
        if t is None:
            raise RuntimeError("no tab %d" % tab_id)
        if t.state != AGENT:
            raise RuntimeError("agents close only agent-held tabs; "
                               "operators close tabs in the browser")
        page = gov.pages.get(tab_id)
        if page:
            await page.close()  # close event -> unregister_tab fact
        return {"closed": tab_id}

    async def cmd_screenshot(self, req):
        return await self._gov(req).screenshot(
            int(req["tab"]), full_page=bool(req.get("full_page")))

    async def cmd_inspect_listeners(self, req):
        # ungated introspection (read-only DevTools query)
        return await self._gov(req).inspect_listeners(int(req["tab"]),
                                                      req["selector"])

    async def cmd_elements(self, req):
        # ungated introspection: interactive elements + stable indices
        return await self._gov(req).list_elements(int(req["tab"]))

    async def cmd_click_at(self, req):
        return await self._gov(req).click_element_at(int(req["tab"]),
                                                     int(req["index"]))

    async def cmd_downloads(self, req):
        name = req["name"]
        ddir = self.s_for(name).dir / "downloads"
        if not ddir.exists():
            return []
        return sorted(p.name for p in ddir.iterdir() if p.is_file())


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="memogarden-sessions-daemon")
    ap.add_argument("--root", default=None)
    args = ap.parse_args(argv)
    root = args.root or default_root()

    from playwright.async_api import async_playwright

    async def run():
        pw = await async_playwright().start()
        try:
            await Daemon(root, pw).serve()
        finally:
            await pw.stop()

    asyncio.run(run())
    return 0


if __name__ == "__main__":
    sys.exit(main())
