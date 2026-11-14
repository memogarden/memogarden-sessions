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
from spike.arbiter import Arbiter, OPERATOR
from spike.browser import Session

HERE = Path(__file__).resolve().parent
OUT = HERE / "out"
PAGES = HERE / "pages"


def seq_of(events, event, tab):
    return [e["seq"] for e in events if e["event"] == event and e["tab"] == tab]


def main():
    OUT.mkdir(exist_ok=True)
    log = OUT / "events.jsonl"
    log.unlink(missing_ok=True)

    arbiter = Arbiter(log)
    agent = Agent(arbiter)

    with Session(arbiter) as session:
        ta, pa = session.open_tab((PAGES / "article.html").as_uri(), "docs")
        tb, pb = session.open_tab((PAGES / "form.html").as_uri(), "form")
        tc, pc = session.open_tab((PAGES / "form2.html").as_uri(), "form-2")

        print()
        print("=" * 72)
        print("SYNTHETIC DEMO - watch the browser window; summary prints here.")
        print("=" * 72)

        print("\n1. agent requests the form tab; operator grants")
        agent.request(tb)
        time.sleep(1.2)
        arbiter.operator_grant(tb)
        time.sleep(0.5)

        print("\n2. agent works the form tab (3 chunks)")
        for i in range(1, 4):
            agent.work_chunk(tb, pb, i)
            time.sleep(0.4)

        print("\n3. input on operator-held docs tab must be refused; read allowed")
        agent.dispatch(ta, pa, lambda: pa.fill("#q", "should never happen"),
                       "fill on operator tab")
        agent.read(ta, pa, "document.title", "docs title")

        print("\n4. operator seizes the form tab; agent's next input: refused")
        arbiter.operator_seize(tb)
        agent.dispatch(tb, pb, lambda: pb.fill("#q", "post-seize input"),
                       "fill after seize")

        print("\n5. operator grants again; agent resumes, then releases")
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
    seize = seq_of(events, "operator_seize", tb)
    release = seq_of(events, "agent_release", tb)
    refused_a = seq_of(events, "dispatch_refused", ta)
    refused_b = seq_of(events, "dispatch_refused", tb)

    check(len(req) == 1, "exactly one agent_request on form tab")
    check(len(grant) == 2, "two grants on form tab")
    check(len(seize) == 1, "one seize on form tab")
    check(len(release) == 1, "one release on form tab")
    check(bool(req and grant and req[0] < grant[0]), "request precedes grant")
    check(bool(refused_a), "input on operator-held docs tab refused")
    check(bool(seize and refused_b and seize[0] < refused_b[0]),
          "input refused after mid-flight seize")
    check(bool(len(grant) == 2 and len(release) == 1 and grant[1] < release[0]),
          "resume granted before agent release")
    check(clicks == "4", "form counted 4 agent clicks (3 + 1 after re-grant), got "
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
    print("      sovereignty seize took the tab mid-flight,")
    print("      request -> grant -> work -> seize -> refuse -> grant -> release")
    print("      all logged in fact shape.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
