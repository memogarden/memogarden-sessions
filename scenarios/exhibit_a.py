"""Exhibit A mini - login + 2FA handover co-control scenario.

A scripted agent and the operator share one governed session on a mock
bank (local, credential-free):

  1. agent navigates + fills the login form          (strip goes GREEN)
  2. agent hits the 2FA wall, RELEASES the tab        (strip clears - yours)
  3. YOU type the 2FA code in the browser and submit  (your hand; any 6 digits)
  4. YOU hand the tab back:
       .venv/bin/python -m memogarden_sessions.cli grant bank-demo <tab>
                                                     (strip GREEN again)
  5. agent verifies the statement page and finishes

Run:
  .venv/bin/python -m scenarios.exhibit_a            # interactive (you = operator)
  .venv/bin/python -m scenarios.exhibit_a --auto     # operator steps scripted (mechanism smoke)

The scenario leaves the session open afterwards; close with
`daemon stop` or `close bank-demo`.
"""

from __future__ import annotations

import sys
import time

from memogarden_sessions import daemon as daemon_mod
from memogarden_sessions.agent_client import AgentClient
from memogarden_sessions.store import Session, default_root
from scenarios.bank_mock import start_bank

SESSION = "bank-demo"


def main(argv=None) -> int:
    auto = "--auto" in (argv or sys.argv[1:])
    root = default_root()

    httpd, base = start_bank()
    print("[scenario] mock bank at %s" % base)

    client = AgentClient(root)
    client.ensure_daemon()

    if not Session(root, SESSION).exists():
        Session.create(root, SESSION)
        print("[scenario] created session %s" % SESSION)

    # operator-side bootstrap: open the session governed on the login page
    try:
        daemon_mod.request(root, {"cmd": "open", "name": SESSION,
                                  "urls": [base + "/login"]})
        time.sleep(1)
    except RuntimeError as exc:
        if "already" not in str(exc):
            raise
        print("[scenario] session already governed - reusing")

    # find the bank tab
    tab = None
    for _ in range(10):
        for row in client.tabs(SESSION):
            if row.get("url", "").startswith(base):
                tab = row["tab"]
                break
        if tab is not None:
            break
        time.sleep(0.5)
    if tab is None:
        print("[scenario] FAIL: no bank tab found")
        return 1
    print("[scenario] bank tab = %s" % tab)

    # ---- 1. agent requests the tab; OPERATOR grants (sovereignty) ----
    def must(ok, what):
        if ok is not True:
            print("[scenario] FAIL: %s refused - tab not agent-held?" % what)
            sys.exit(1)

    def wait_agent_held():
        deadline = time.time() + 120
        while time.time() < deadline:
            rows = [r for r in client.tabs(SESSION) if r["tab"] == tab]
            if rows and rows[0]["state"] == "agent":
                return True
            time.sleep(0.5)
        return False

    client.request_tab(SESSION, tab)  # pending request - needs operator grant
    if auto:
        daemon_mod.request(root, {"cmd": "grant", "name": SESSION, "tab": tab})
    else:
        print("OPERATOR: approve the agent's request (blinking yellow tab):")
        print("  .venv/bin/python -m memogarden_sessions.cli grant %s %d"
              % (SESSION, tab))
    if not wait_agent_held():
        print("[scenario] FAIL: tab never became agent-held")
        return 1

    def read_page(timeout=10):
        """Content read with retry - reads race navigations."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            page = client.content(SESSION, tab)
            if "title" in page:
                return page
            time.sleep(0.3)
        return page

    # ---- 2. agent works the login (gated dispatch) ----
    must(client.navigate(SESSION, tab, base + "/login"), "navigate")
    page = read_page()
    print("[agent] on %r - filling login" % page["title"])
    must(client.fill(SESSION, tab, "#username", "demo-operator"), "fill username")
    must(client.fill(SESSION, tab, "#password", "demo-password-not-a-secret"),
         "fill password")
    must(client.click(SESSION, tab, "#login"), "click login")

    # ---- 3. the 2FA wall: agent yields to the operator ----
    page = read_page()
    print("[agent] reached %r - 2FA needs a human" % page["title"])
    client.release(SESSION, tab)
    print("[agent] tab released to operator")

    # negative proof in BOTH modes: dispatch must be refused now
    refused = client.fill(SESSION, tab, "#code", "000000")
    print("[agent] fill while operator-held -> %s"
          % ("REFUSED (gating works)" if refused is False else "!! ALLOWED (bad)"))
    if refused is not False:
        return 1

    # ---- 4. the operator does the human part, then hands back ----
    if auto:
        print("[auto] operator steps scripted: re-grant + agent completes 2FA")
        daemon_mod.request(root, {"cmd": "grant", "name": SESSION, "tab": tab})
        time.sleep(0.5)
        must(client.fill(SESSION, tab, "#code", "654321"), "fill code")
        must(client.click(SESSION, tab, "#verify"), "click verify")
    else:
        print()
        print("OPERATOR, over to you:")
        print("  1. type any 6-digit code into the browser and click Verify")
        print("  2. hand the tab back:")
        print("       .venv/bin/python -m memogarden_sessions.cli grant %s %d"
              % (SESSION, tab))
        input("  3. press Enter here once granted... ")
        if any(r["state"] != "agent" for r in client.tabs(SESSION)
               if r["tab"] == tab):
            print("[scenario] tab not agent-held yet - waiting worked, continuing")
        time.sleep(1)

    # ---- 5. agent verifies the statement page ----
    page = read_page()
    ok = "/statement" in page.get("url", "") and "TX-" in page.get("text", "")
    print("[agent] landed on %r" % page.get("title"))
    if ok:
        print("[agent] transactions visible - scenario COMPLETE")
    else:
        print("[scenario] FAIL: expected statement page, got: %s" % page.get("url"))
        return 1

    if auto:
        daemon_mod.request(root, {"cmd": "close", "name": SESSION})
        httpd.shutdown()
        print("[auto] session closed; done")
    else:
        print("[scenario] session left open - close with "
              "`memogarden_sessions close %s` or `daemon stop`" % SESSION)
    return 0


if __name__ == "__main__":
    sys.exit(main())
