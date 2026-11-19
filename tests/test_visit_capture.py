"""Visit-history capture (ingestion register C3): main-frame navigations
and adoption URLs land in events.jsonl as page_visited; chrome/blank
URLs and iframes don't."""

import asyncio
import json
from pathlib import Path

from memogarden_sessions.arbiter import AGENT
from memogarden_sessions.governed import GovernedSession, _visitable_url
from memogarden_sessions.store import Session


class FakeFrame:
    def __init__(self, url):
        self.url = url


class FakePage:
    def __init__(self, url="https://example.com/"):
        self.url = url
        self.main_frame = FakeFrame(url)

    async def wait_for_load_state(self, state):
        pass

    async def title(self):
        return "Example"


def _last_events(session, n=3) -> list[dict]:
    lines = (session.dir / "events.jsonl").read_text().splitlines()
    return [json.loads(line) for line in lines[-n:]]


def _drain_tasks():
    """Let scheduled visit tasks run to completion."""
    asyncio.get_event_loop_policy()
    # within asyncio.run below the sleep yields to the tasks


def test_edge_policy():
    assert _visitable_url("https://pib.uob.com.sg/estatements")
    assert _visitable_url("https://bank.example/x?q=1#frag")
    assert not _visitable_url("chrome://new-tab-page/")
    assert not _visitable_url("chrome-error://chromewebdata/")
    assert not _visitable_url("about:blank")
    assert not _visitable_url("")


def test_main_frame_navigation_recorded(tmp_path):
    s = Session.create(tmp_path, "t")
    gs = GovernedSession(s, pw=None)
    gs.arbiter.register_tab(2, "tab")
    page = FakePage("https://example.com/post")
    gs.pages[2] = page

    async def scenario():
        # production delivers the real frame object; identity compare vs
        # page.main_frame is the iframe filter
        gs._on_frame_navigated(page, 2, page.main_frame)
        await asyncio.sleep(0.05)                # let it run

    asyncio.run(scenario())

    events = _last_events(s)
    visit = [e for e in events if e["event"] == "page_visited"]
    assert len(visit) == 1
    rec = visit[0]
    assert rec["url"] == "https://example.com/post"
    assert rec["title"] == "Example"
    assert rec["actor"] == "operator"            # tab registered, default state
    assert rec["session"] == "t"
    assert "visited_at" in rec and "nav_ts" in rec


def test_agent_held_tab_records_actor(tmp_path):
    s = Session.create(tmp_path, "t")
    gs = GovernedSession(s, pw=None)
    gs.arbiter.register_tab(1, "tab")
    gs.arbiter.tabs[1].state = AGENT
    page = FakePage()
    gs.pages[1] = page

    async def scenario():
        gs._on_frame_navigated(page, 1, page.main_frame)
        await asyncio.sleep(0.05)

    asyncio.run(scenario())
    visit = [e for e in _last_events(s) if e["event"] == "page_visited"]
    assert visit[0]["actor"] == "agent"


def test_iframe_navigation_ignored(tmp_path):
    s = Session.create(tmp_path, "t")
    gs = GovernedSession(s, pw=None)
    page = FakePage()
    gs.pages[1] = page

    async def scenario():
        gs._on_frame_navigated(page, 1, FakeFrame("https://cdn.example/iframe"))
        await asyncio.sleep(0.05)

    asyncio.run(scenario())
    assert not (s.dir / "events.jsonl").exists() or all(
        e["event"] != "page_visited" for e in _last_events(s))


def test_chrome_url_not_recorded(tmp_path):
    s = Session.create(tmp_path, "t")
    gs = GovernedSession(s, pw=None)
    page = FakePage("chrome://new-tab-page/")
    gs.pages[1] = page

    async def scenario():
        gs._on_frame_navigated(page, 1, page.main_frame)
        await asyncio.sleep(0.05)

    asyncio.run(scenario())
    exists = (s.dir / "events.jsonl").exists()
    assert not exists or all(e["event"] != "page_visited"
                             for e in _last_events(s))


def test_title_failure_leaves_none(tmp_path):
    s = Session.create(tmp_path, "t")
    gs = GovernedSession(s, pw=None)
    gs.arbiter.register_tab(1, "tab")

    class DeadPage(FakePage):
        async def title(self):
            raise RuntimeError("navigated away")

        async def wait_for_load_state(self, state):
            raise RuntimeError("gone")

    page = DeadPage()
    gs.pages[1] = page

    async def scenario():
        gs._on_frame_navigated(page, 1, page.main_frame)
        await asyncio.sleep(0.05)

    asyncio.run(scenario())
    visit = [e for e in _last_events(s) if e["event"] == "page_visited"]
    assert visit[0]["title"] is None
    assert visit[0]["url"]  # URL survives the failed title read
