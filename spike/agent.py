"""The agent side of the spike.

All input dispatch goes through Arbiter.guarded (gated per action);
introspection reads are deliberately ungated - control gates input,
not reads.
"""

import time


class Agent:
    def __init__(self, arbiter):
        self.arbiter = arbiter

    def request(self, tab_id):
        return self.arbiter.agent_request(tab_id)

    def release(self, tab_id):
        return self.arbiter.agent_release(tab_id)

    def dispatch(self, tab_id, page, action, description):
        ok = self.arbiter.guarded(tab_id, page, action, description)
        print("    agent: %-28s tab %d -> %s"
              % (description, tab_id, "ok" if ok else "REFUSED"))
        return ok

    def work_chunk(self, tab_id, page, tick):
        """One visible chunk of work: fill the form field, click Submit.

        Uses Runtime-level DOM actions rather than Input-domain hit-tested
        events, so the soft-lock pane on agent-held tabs intercepts the
        OPERATOR's physical input without obstructing the agent. The real
        daemon chooses the dispatch path per control state.
        """
        text = "agent tick %d (%s)" % (tick, time.strftime("%H:%M:%S"))

        def action():
            page.evaluate(
                """(t) => {
                    const q = document.getElementById('q');
                    q.value = t;
                    q.dispatchEvent(new Event('input', { bubbles: true }));
                    document.getElementById('go').click();
                }""",
                text,
            )

        return self.dispatch(tab_id, page, action, "fill+submit (runtime)")

    def read(self, tab_id, page, expr, description):
        """Introspection - allowed regardless of control state."""
        try:
            val = page.evaluate(expr)
        except Exception as exc:
            val = "<failed: %s>" % exc
        print("    agent: read %-24s tab %d (held by %s) -> %r"
              % (description, tab_id, self.arbiter.tabs[tab_id].state, val))
        return val
