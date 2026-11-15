"""Real-bank co-control scenario (DBS / UOB) - interactive with the operator.

Run ONLY when the operator is present (this pops a real browser window):

    .venv/bin/python -m scenarios.real_bank --bank dbs
    .venv/bin/python -m scenarios.real_bank --bank uob

What it does: creates a named session (dbs / uob), opens it GOVERNED on the
bank's login page, and hands control to the live run - the AI agent drives
AgentClient verbs, the operator does everything credential-shaped.

SAFETY POSTURE (non-negotiable for real banking):
  - The agent NEVER sees, asks for, or types credentials. The operator
    types customer ID / password / PIN / OTP themselves, always.
  - Agent verbs on a real bank are read-mostly: navigate + content
    (introspection). fill/click exist but stay unused unless the operator
    explicitly directs a specific, non-sensitive action in the moment.
  - 2FA/OTP is operator-only, full stop.
  - Sessions live in the DEFAULT sessions root (~/.local/share/memogarden/
    sessions/) - these are real sessions, custody per RFC-001.
  - Close with `daemon stop` (or close <name>) when done.
"""

from __future__ import annotations

import argparse
import sys

from memogarden_sessions import daemon as daemon_mod
from memogarden_sessions.store import Session, default_root

BANKS = {
    "dbs": {
        "session": "dbs",
        "url": "https://internet-banking.dbs.com.sg",
        "note": "DBS login = User ID + PIN (on-screen keypad) + OTP.",
    },
    "uob": {
        "session": "uob",
        "url": "https://pib.uob.com.sg",
        "note": "UOB login = username + password + OTP (pib = the refreshed Personal Internet Banking portal).",
    },
}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="real-bank-scenario")
    ap.add_argument("--bank", required=True, choices=sorted(BANKS))
    args = ap.parse_args(argv)

    cfg = BANKS[args.bank]
    root = default_root()
    name = cfg["session"]

    client_ready = daemon_mod.is_alive(root)
    Session.create(root, name) if not Session(root, name).exists() else None

    daemon_mod.ensure(root)
    try:
        daemon_mod.request(root, {"cmd": "open", "name": name,
                                  "urls": [cfg["url"] + "/"]})
    except RuntimeError as exc:
        if "already" not in str(exc).lower():
            raise
        print("[scenario] session already governed - reusing")

    print()
    print("=" * 72)
    print("REAL-BANK CO-CONTROL SCENARIO: %s" % args.bank.upper())
    print("  session  : %s (governed, browser now open)" % name)
    print("  url      : %s" % cfg["url"])
    print("  %s" % cfg["note"])
    print()
    print("  the agent (in the memo session) will:")
    print("    - introspect the login page (content read) and report structure")
    print("    - request tab control when useful - YOU grant via:")
    print("        .venv/bin/python -m memogarden_sessions.cli grant %s <tab>" % name)
    print("    - if its pane intercepts your typing, the toast has a")
    print("      Commandeer button - or you run:")
    print("        .venv/bin/python -m memogarden_sessions.cli commandeer %s <tab> --reason 'mine'" % name)
    print()
    print("  YOU: type all credentials / PIN / OTP yourself. The agent never")
    print("  sees them. Tell it what to look at; it reads, you decide.")
    print()
    print("  when done: .venv/bin/python -m memogarden_sessions.cli daemon stop")
    print("=" * 72)
    return 0


if __name__ == "__main__":
    sys.exit(main())
