"""Human-operator feel test - the point of the spike (RFC-013 section 10).

You are the operator. The agent is a slow ticking loop that fills the form
on whichever tab you have granted it.

Signaling (no page decoration):
  - agent-held tab   -> GREEN tab-group strip + green favicon dot
  - pending request  -> BLINKING YELLOW tab-group strip
  - operator tabs    -> no decoration

Soft lock: an agent-held tab intercepts your physical keyboard/pointer
(invisible pane) so stray keystrokes don't disturb the agent. The first
intercepted input pops a small toast with a "Commandeer" button - click it
to take the tab back entirely from inside the browser. Browser-level
shortcuts (Ctrl+W/T) are NOT interceptable - don't fat-finger them on an
agent-held tab.

Commands (typed into this terminal):
  send N            agent requests tab N     (then approve with grant N)
  grant N           approve the pending request on tab N
  commandeer N      take tab N back - override for a specific purpose;
                    optionally append a reason, it is recorded on the event
  status            show per-tab control state
  quit              close the browser, dump the event-log summary

Run:  .venv/bin/python -m spike.feel_test
"""

import json
import queue
import sys
import threading
import time
from pathlib import Path

from spike.agent import Agent
from memogarden_sessions.arbiter import AGENT, Arbiter
from spike.browser import Session

HERE = Path(__file__).resolve().parent
OUT = HERE / "out"

TICK_SECONDS = 1.6
OVERRIDE_POLL_SECONDS = 0.4


def reader_loop(q):
    try:
        while True:
            q.put(input().strip().lower())
    except (EOFError, KeyboardInterrupt):
        q.put("quit")


def handle(arbiter, agent, line):
    parts = line.split()
    cmd = parts[0] if parts else ""
    if cmd in ("q", "quit", "exit"):
        return "quit"
    if cmd == "status":
        for tid in sorted(arbiter.tabs):
            t = arbiter.tabs[tid]
            flag = "  (+pending request)" if t.pending_request else ""
            print("  tab %d  %-8s %s%s" % (tid, t.label, t.state, flag))
        return None
    if cmd in ("h", "help"):
        print(__doc__)
        return None
    if cmd in ("send", "grant", "commandeer"):
        if len(parts) < 2 or not parts[1].isdigit():
            print("  usage: %s <tab>%s" % (cmd, " [reason...]" if cmd == "commandeer" else ""))
            return None
        tab_id = int(parts[1])
        if tab_id not in arbiter.tabs:
            print("  no tab %d" % tab_id)
            return None
        if cmd == "send":
            if agent.request(tab_id):
                print("  agent requested tab %d - approve with: grant %d" % (tab_id, tab_id))
        elif cmd == "grant":
            arbiter.operator_grant(tab_id)
        else:
            reason = " ".join(parts[2:]) or None
            arbiter.operator_commandeer(tab_id, reason=reason)
        return None
    print("  commands: send N | grant N | commandeer N [reason] | status | help | quit")
    return None


def main():
    OUT.mkdir(exist_ok=True)
    log = OUT / "events.jsonl"
    log.unlink(missing_ok=True)

    arbiter = Arbiter(log)
    agent = Agent(arbiter)

    with Session(arbiter) as session:
        t1, p1 = session.open_tab("form.html", "lab-1")
        t2, p2 = session.open_tab("form2.html", "lab-2")
        t3, p3 = session.open_tab("article.html", "reading")

        print()
        print("=" * 72)
        print("FEEL TEST - you are the operator.")
        print("  tabs: %d = lab-1   %d = lab-2   %d = reading" % (t1, t2, t3))
        print("  suggested sequence:")
        print("    send %d  -> watch the BLINKING YELLOW strip  -> grant %d" % (t1, t1))
        print("    the strip turns GREEN while it fills the form every ~1.6s")
        print("    type/click on tab %d while the agent works: your input is" % t1)
        print("    intercepted (soft lock) and a toast offers 'Commandeer'")
        print("    take it back from the toast, or: commandeer %d some reason" % t1)
        print("    meanwhile tab %d stays clean and yours - no decoration" % t2)
        print("  commands: send N | grant N | commandeer N [reason] | status | help | quit")
        print("=" * 72)
        print()

        q = queue.Queue()
        threading.Thread(target=reader_loop, args=(q,), daemon=True).start()

        tick = 0
        next_tick = time.monotonic() + TICK_SECONDS
        next_override_poll = time.monotonic() + OVERRIDE_POLL_SECONDS
        running = True
        try:
            while running:
                try:
                    while True:
                        line = q.get_nowait()
                        if handle(arbiter, agent, line) == "quit":
                            running = False
                except queue.Empty:
                    pass

                now = time.monotonic()

                # in-browser override: the pane's Commandeer button sets a
                # flag on the page; poll for it and fire the transition
                if now >= next_override_poll:
                    next_override_poll = now + OVERRIDE_POLL_SECONDS
                    for tab_id in sorted(session.pages):
                        page = session.pages[tab_id]
                        try:
                            wants = page.evaluate(
                                "() => window.__mg_commandeer_request === true")
                        except Exception:
                            wants = False
                        if wants:
                            page.evaluate("() => { window.__mg_commandeer_request = false; }")
                            arbiter.operator_commandeer(tab_id, actor="operator",
                                                        reason="in-browser override button")

                if now >= next_tick:
                    next_tick = now + TICK_SECONDS
                    for tab_id in sorted(session.pages):
                        if arbiter.tabs[tab_id].state == AGENT:
                            tick += 1
                            agent.work_chunk(tab_id, session.pages[tab_id], tick)
                    if tick and tick % 4 == 0:
                        agent.read(t3, p3, "document.title", "reading-tab title")
                time.sleep(0.05)
        finally:
            print("\nclosing browser...")

    events = []
    if log.exists():
        events = [json.loads(line) for line in log.read_text().splitlines()]
    counts = {}
    for e in events:
        counts[e["event"]] = counts.get(e["event"], 0) + 1
    print("event log: %d records -> %s" % (len(events), log))
    for name in sorted(counts):
        print("  %-22s %d" % (name, counts[name]))


if __name__ == "__main__":
    sys.exit(main())
