"""Thin agent client for the session daemon (mg_client-pattern seed).

Prototype surface: same-machine unix socket, `actor='agent'` as a plain
string - real agent identity (RFC-010 keys -> daemon sessions) lands with
the API extraction step.

Deliberately NO operator privileges here: two-verb control (2026-11-30
redesign) — agents `use` and `release`. The asymmetry is the
operator-over-agent hierarchy, not the verb set: an agent `use` on an
operator-held tab QUEUES (their release hands over); their `use` on an
agent-held tab PREEMPTS instantly (hand-back on their release). The
daemon enforces this regardless; the client shape just makes the model
visible.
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

    def snapshot(self, name, tab):
        """Ungated: a11y-ish tree with element refs, ALL frames. Act on
        refs with target='ref:eN'; refs valid until next snapshot/nav."""
        return self._req({"cmd": "snapshot", "name": name, "tab": tab})

    def wait_for(self, name, tab, text=None, selector=None, timeout=10):
        """Ungated: poll every frame for text or selector."""
        payload = {"cmd": "wait_for", "name": name, "tab": tab,
                   "timeout": timeout}
        if text:
            payload["text"] = text
        if selector:
            payload["target"] = selector
        return self._req(payload)

    def screenshot(self, name, tab, full_page=False):
        """PNG into the session's screenshots/ dir; returns the path."""
        return self._req({"cmd": "screenshot", "name": name, "tab": tab,
                          "full_page": full_page})

    def new_tab(self, name, url=None):
        """Branch out a new tab (agent-held, Exhibit B); returns its id."""
        return self._req({"cmd": "new_tab", "name": name, "url": url})

    def close_tab(self, name, tab):
        """Close an agent-held tab."""
        return self._req({"cmd": "close_tab", "name": name, "tab": tab})

    # ------------------------------------------------- gated agent dispatch

    def navigate(self, name, tab, url):
        """Returns True, or False when refused (tab not agent-held).
        ENTRY/PUBLIC URLs only on authed sites - deep-linking authed SPA
        routes trips session-integrity defenses (verified live on UOB)."""
        return self._req({"cmd": "navigate", "name": name, "tab": tab,
                          "url": url})

    def fill(self, name, tab, target, value):
        """target = CSS selector or 'ref:eN' (from snapshot)."""
        return self._req({"cmd": "fill", "name": name, "tab": tab,
                          "target": target, "value": value})

    def click(self, name, tab, target):
        return self._req({"cmd": "click", "name": name, "tab": tab,
                          "target": target})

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
