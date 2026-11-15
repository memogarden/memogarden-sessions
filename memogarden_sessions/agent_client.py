"""Thin agent client for the session daemon (mg_client-pattern seed).

Prototype surface: same-machine unix socket, `actor='agent'` as a plain
string - real agent identity (RFC-010 keys -> daemon sessions) lands with
the API extraction step.

Deliberately NO operator verbs here: agents request (`request_tab`) and
yield (`release`); `grant`/`commandeer` are operator actions and live in
the CLI only. The daemon enforces this regardless; the client shape just
makes the model visible.
"""

from __future__ import annotations

from memogarden_sessions import daemon as daemon_mod
from memogarden_sessions.store import default_root


class AgentClient:
    def __init__(self, root=None):
        self.root = root

    def _req(self, payload):
        resp = daemon_mod.request(self.root or default_root(), payload)
        if not resp.get("ok"):
            raise RuntimeError(resp.get("error"))
        return resp.get("result")

    # ---------------------------------------------------------------- setup

    def ensure_daemon(self):
        daemon_mod.ensure(self.root or default_root())

    # ------------------------------------------------------- introspection

    def ping(self):
        return self._req({"cmd": "ping"})

    def status(self):
        return self._req({"cmd": "status"})

    def tabs(self, name):
        return self._req({"cmd": "tabs", "name": name})

    def content(self, name, tab):
        """Ungated introspection: page title/url/text."""
        return self._req({"cmd": "content", "name": name, "tab": tab})

    # ------------------------------------------------- gated agent dispatch

    def navigate(self, name, tab, url):
        """Returns True, or False when refused (tab not agent-held)."""
        return self._req({"cmd": "navigate", "name": name, "tab": tab,
                          "url": url})

    def fill(self, name, tab, selector, value):
        return self._req({"cmd": "fill", "name": name, "tab": tab,
                          "selector": selector, "value": value})

    def click(self, name, tab, selector):
        return self._req({"cmd": "click", "name": name, "tab": tab,
                          "selector": selector})

    def paste(self, name, tab, selector):
        """Clipboard -> field inside the browser; only the char count
        returns. Secret never crosses the agent/daemon boundary."""
        return self._req({"cmd": "paste", "name": name, "tab": tab,
                          "selector": selector})

    def type_clipboard(self, name, tab, selector):
        """Trusted keystrokes from the OS clipboard (defeats keystroke-
        tracking forms); secret lives in daemon memory only."""
        return self._req({"cmd": "type_clipboard", "name": name, "tab": tab,
                          "selector": selector})

    # ------------------------------------------------------ control requests

    def request_tab(self, name, tab):
        """Agent asks for control of a tab (operator must grant)."""
        return self._req({"cmd": "send", "name": name, "tab": tab})

    def release(self, name, tab):
        """Agent yields the tab back to the operator."""
        return self._req({"cmd": "release", "name": name, "tab": tab})
