"""UOB credit-card statement download — the automation half of the live run.

Preconditions: operator logged into UOB PIB in the governed `uob` session
and has GRANTED tab 1 to the agent (this script requests it first).

Flow: hamburger menu -> Apply & Services -> eStatements -> credit card
statements -> latest statement -> download (captured into the session's
downloads/ dir). Releases the tab back to the operator when done.

Run: .venv/bin/python -m scenarios.uob_statement
"""

from __future__ import annotations

import sys
import time

from memogarden_sessions.agent_client import AgentClient
from memogarden_sessions.store import default_root

SESSION = "uob"


def main() -> int:
    c = AgentClient(default_root())

    print("[agent] requesting tab 1 - approve with:")
    print("  .venv/bin/python -m memogarden_sessions.cli grant %s 1" % SESSION)
    if not c.request_tab(SESSION, 1):
        print("[agent] request refused (already pending or held)")
    deadline = time.time() + 240
    while time.time() < deadline:
        rows = [r for r in c.tabs(SESSION) if r["tab"] == 1]
        if rows and rows[0]["state"] == "agent":
            break
        time.sleep(1)
    else:
        print("[agent] TIMEOUT waiting for grant")
        return 1
    print("[agent] tab 1 GRANTED - driving to the statements")

    def elems():
        r = c._req({"cmd": "elements", "name": SESSION, "tab": 1})
        if isinstance(r, dict):
            raise RuntimeError("elements error: %s" % r)
        return r

    def dump(label, limit=30):
        print("[dump] %s:" % label)
        for x in elems()[:limit]:
            print("   [%s] %s %r label=%r cls=%r"
                  % (x["i"], x["tag"], (x["text"] or "")[:36],
                     (x["label"] or "")[:28], (x.get("cls") or "")[:30]))

    def find(elements, *needles, exclude=()):
        for e in elements:
            hay = ((e["text"] or "") + " " + (e["label"] or "") + " "
                   + (e.get("cls") or "")).lower()
            if any(n.lower() in hay for n in needles) and \
                    not any(x.lower() in hay for x in exclude):
                return e
        return None

    def click(e, what):
        print("[agent] click %s: %r" % (what, (e["text"] or e["label"] or "")[:40]),
              flush=True)
        ok = c._req({"cmd": "click_at", "name": SESSION, "tab": 1,
                     "index": e["i"]})
        if not ok:
            raise RuntimeError("click refused: " + what)
        time.sleep(3)

    def content():
        for _ in range(8):
            p = c.content(SESSION, 1)
            if "title" in p:
                return p
            time.sleep(0.4)
        return p

    def die(label):
        dump(label)
        print("[agent] FAIL at: " + label)
        return 1

    # 1. hamburger menu
    e = find(elems(), "menu", "hamburger", "navigation")
    if e is None:
        return die("hamburger menu not found")
    click(e, "hamburger menu")
    time.sleep(1.5)

    # 2. Apply & Services
    e = find(elems(), "apply & services", "apply and services")
    if e is None:
        return die("Apply & Services not found (menu open?)")
    click(e, "Apply & Services")
    time.sleep(3)

    # 3. eStatements entry
    e = find(elems(), "estatements", "e-statements", "statements")
    if e is None:
        page = content()
        print("[agent] page now: %r | %s" % (page.get("title"),
                                             page.get("url", "")[:60]))
        return die("eStatements entry not found")
    click(e, "eStatements")
    time.sleep(4)
    page = content()
    print("[agent] landed: %r | %s" % (page.get("title"),
                                       page.get("url", "")[:60]))

    # 4. credit card statements section
    e = find(elems(), "credit card", exclude=("combine",))
    if e is None:
        return die("credit card statements section not found")
    click(e, "credit card statements")
    time.sleep(3)
    page = content()
    print("[agent] statements page: %r" % page.get("title"))
    if "credit card" not in page.get("text", "").lower():
        print("[agent] note: page text lacks 'credit card' - continuing anyway")

    # 5. latest statement: first download-looking element on the list
    els = elems()
    e = find(els, "download", "pdf")
    if e is None:
        # dump candidates for a manual pick
        print("[agent] no obvious download control - candidates:")
        for x in els[:40]:
            hay = ((x["text"] or "") + " " + (x["label"] or "")).lower()
            if hay.strip() or x["tag"] in ("button", "a"):
                print("   [%s] %s %r label=%r"
                      % (x["i"], x["tag"], (x["text"] or "")[:36],
                         (x["label"] or "")[:36]))
        return die("no download control found for the latest statement")
    click(e, "latest statement download")
    time.sleep(6)

    # 6. verify capture
    downloads = c._req({"cmd": "downloads", "name": SESSION})
    print("[agent] captured downloads: %s" % downloads)
    if not downloads:
        print("[agent] FAIL: nothing captured - check download prefs")
        return 1

    # 7. hand the tab back to the operator (hygiene)
    c.release(SESSION, 1)
    print("[agent] tab released to operator - automation complete")
    print("[agent] statements live in ~/.local/share/memogarden/sessions/"
          "%s/downloads/" % SESSION)
    return 0


if __name__ == "__main__":
    sys.exit(main())
