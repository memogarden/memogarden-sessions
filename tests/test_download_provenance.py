"""Download provenance (ingestion register C1): _save_download persists
the file AND emits a download_captured event carrying everything the
Core drain folds into the Attachment fact's metadata."""

import asyncio
import json
from pathlib import Path

from memogarden_sessions.arbiter import AGENT
from memogarden_sessions.governed import GovernedSession
from memogarden_sessions.store import Session

PDF_BYTES = b"%PDF-1.5 fake statement"


class FakeDownload:
    url = "https://pib.uob.com.sg/estatements/nov.pdf"
    suggested_filename = "statement.pdf"
    page = None

    async def save_as(self, path):
        Path(path).write_bytes(PDF_BYTES)


def _session(tmp_path, name="t"):
    return Session.create(tmp_path, name)


def _last_event(session) -> dict:
    lines = (session.dir / "events.jsonl").read_text().splitlines()
    return json.loads(lines[-1])


def test_download_emits_provenance_event(tmp_path):
    s = _session(tmp_path)
    gs = GovernedSession(s, pw=None)
    asyncio.run(gs._save_download(FakeDownload()))

    saved = s.dir / "downloads" / "statement.pdf"
    assert saved.read_bytes() == PDF_BYTES

    rec = _last_event(s)
    assert rec["event"] == "download_captured"
    assert rec["filename"] == "statement.pdf"
    assert rec["url"] == FakeDownload.url
    assert rec["size"] == len(PDF_BYTES)
    assert rec["content_type"] == "application/pdf"
    assert rec["captured_at"]
    assert rec["session"] == "t"
    assert rec["machine"]  # from the manifest
    assert "tab" not in rec


def test_download_controller_agent_held_tab(tmp_path):
    s = _session(tmp_path)
    gs = GovernedSession(s, pw=None)
    gs.arbiter.register_tab(2, "tab")
    gs.arbiter.tabs[2].state = AGENT
    gs.pages[2] = object()          # registered page == the download's page

    dl = FakeDownload()
    dl.page = gs.pages[2]
    asyncio.run(gs._save_download(dl))
    assert _last_event(s)["actor"] == "agent"


def test_download_controller_unknown_page(tmp_path):
    s = _session(tmp_path)
    gs = GovernedSession(s, pw=None)
    asyncio.run(gs._save_download(FakeDownload()))   # page None / unregistered
    assert _last_event(s)["actor"] == "unknown"
