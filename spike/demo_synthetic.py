"""Scripted two-controller scenario - RFC-013 section 10 spike.

A synthetic operator and a synthetic agent exercise the per-tab control
state machine end to end; the human feel-test lives in feel_test.py.

Run:  .venv/bin/python -m spike.demo_synthetic
"""

import json
import sys
import time
from pathlib import Path

from spike.agent import Agent
from memogarden_sessions.arbiter import Arbiter
from spike.browser import Session

HERE = Path(__file__).resolve().parent
OUT = HERE / "out"


def seq_of(events, event, tab):
    return [e["seq"] for e in events if e["event"] == event and e["tab"] == tab]


def raw_click(page, selector):
    """A raw Input-domain click - the same path physical input takes."""
    box = page.locator(selector).bounding_box()
    page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)


def main():
    OUT.mkdir(exist_ok=True)
    log = OUT / "events.jsonl"
    log.unlink(missing_ok=True)

    arbiter = Arbiter(log)
    agent = Agent(arbiter)

    with Session(arbiter) as session:
        ta, pa = session.open_tab("article.html", "docs")
        tb, pb = session.open_tab("form.html", "form")
        tc, pc = session.open_tab("form2.html", "form-2")

        print()
        print("=" * 72)
        print("SYNTHETIC DEMO - watch the browser window; summary prints here.")
        print("=" * 72)

        print("\n1. agent requests the form tab; operator grants")
        agent.request(tb)
        time.sleep(1.2)
        arbiter.operator_grant(tb)
        time.sleep(0.8)

        print("\n2. agent works the form tab (3 chunks, Runtime path)")
        for i in range(1, 4):
            agent.work_chunk(tb, pb, i)
            time.sleep(0.4)

        print("\n3. input on operator-held docs tab must be refused; read allowed")
        agent.dispatch(ta, pa, lambda: pa.fill("#q", "should never happen"),
                       "fill on operator tab")
        agent.read(ta, pa, "document.title", "docs title")

        print("\n4. agent-held tab is SOFT-LOCKED: a raw (physical-path) click")
        print("   is swallowed by the pane; the agent's Runtime path still works")
        pane_present = pb.evaluate("() => !!document.getElementById('__mg_pane')")
        raw_click(pb, "#go")
        time.sleep(0.3)
        count_after_raw = pb.evaluate("() => document.getElementById('count').textContent")
        print("    raw click while agent-held -> count stayed at %s" % count_after_raw)

        print("\n5. operator COMMANDEERS the form tab (override for a specific purpose)")
        arbiter.operator_commandeer(tb, reason="demo: mid-flight override")
        pane_gone = pb.evaluate("() => !document.getElementById('__mg_pane')")
        print("    pane removed: %s" % pane_gone)
        agent.dispatch(tb, pb, lambda: pb.fill("#q", "post-commandeer input"),
                       "fill after commandeer")
        raw_click(pb, "#go")
        time.sleep(0.3)
        count_after_override = pb.evaluate("() => document.getElementById('count').textContent")
        print("    raw click after commandeer lands -> count %s" % count_after_override)

        print("\n6. operator grants again; agent resumes, then releases")
        arbiter.operator_grant(tb)
        time.sleep(0.4)
        agent.work_chunk(tb, pb, 4)
        agent.release(tb)
        time.sleep(0.8)

        clicks = pb.evaluate("() => document.getElementById('count').textContent")

    events = [json.loads(line) for line in log.read_text().splitlines()]

    failures = []

    def check(cond, what):
        if not cond:
            failures.append(what)

    req = seq_of(events, "agent_request", tb)
    grant = seq_of(events, "operator_grant", tb)
    commandeer = seq_of(events, "operator_commandeer", tb)
    release = seq_of(events, "agent_release", tb)
    refused_a = seq_of(events, "dispatch_refused", ta)
    refused_b = seq_of(events, "dispatch_refused", tb)

    check(len(req) == 1, "exactly one agent_request on form tab")
    check(len(grant) == 2, "two grants on form tab")
    check(len(commandeer) == 1, "one commandeer on form tab")
    check(bool(commandeer) and events[commandeer[0] - 1].get("reason") == "demo: mid-flight override",
          "commandeer event records its reason")
    check(len(release) == 1, "one release on form tab")
    check(bool(req and grant and req[0] < grant[0]), "request precedes grant")
    check(bool(refused_a), "input on operator-held docs tab refused")
    check(bool(commandeer and refused_b and commandeer[0] < refused_b[0]),
          "agent input refused after commandeer")
    check(bool(len(grant) == 2 and len(release) == 1 and grant[1] < release[0]),
          "resume granted before agent release")
    check(bool(pane_present), "soft-lock pane present on agent-held tab")
    check(count_after_raw == "3", "raw (physical-path) click swallowed while agent-held")
    check(bool(pane_gone), "pane removed on commandeer")
    check(count_after_override == "4", "raw click lands again after commandeer")
    check(clicks == "5", "form counted 5 clicks total (3 runtime + 1 raw + 1 runtime), got "
          + str(clicks))

    print()
    print("=" * 72)
    print("EVENT LOG: %d records -> %s" % (len(events), log))
    if failures:
        print("FAIL:")
        for f in failures:
            print("  - %s" % f)
        return 1
    print("PASS: gating refused operator-held input (input gated, read allowed),")
    print("      soft-lock pane swallowed the physical-path click while agent-held,")
    print("      commandeer (with reason) removed the pane and restored input,")
    print("      request -> grant -> work -> commandeer -> refuse -> grant -> release")
    print("      all logged in fact shape.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
