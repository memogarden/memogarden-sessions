import json

from memogarden_sessions.arbiter import Arbiter, OPERATOR


def test_unregister(tmp_path):
    a = Arbiter(tmp_path / "ev.jsonl")
    a.register_tab(1, "x")
    a.unregister_tab(1)
    assert 1 not in a.tabs
    lines = (tmp_path / "ev.jsonl").read_text().splitlines()
    last = json.loads(lines[-1])
    assert last["event"] == "unregister_tab"
    assert last["from"] == OPERATOR
    assert last["to"] == "closed"


def test_unregister_unknown_tab(tmp_path):
    a = Arbiter(tmp_path / "ev.jsonl")
    assert a.unregister_tab(42) is False
