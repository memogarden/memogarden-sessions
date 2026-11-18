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


def test_seq_persists_across_instances(tmp_path):
    """The drain watermarks by per-session seq (register B4) - a daemon
    restart must never reset it and replay drained history."""
    path = tmp_path / "ev.jsonl"
    a = Arbiter(path)
    a.register_tab(1, "x")          # seq 1
    a.unregister_tab(1)             # seq 2
    b = Arbiter(path)               # fresh instance, e.g. daemon restart
    rec = b.emit("download_captured", filename="f.pdf")
    assert rec["seq"] == 3
    last = json.loads(path.read_text().splitlines()[-1])
    assert last["seq"] == 3


def test_emit_lifecycle_event_has_no_tab(tmp_path):
    """Lifecycle facts are session-level (RFC-013 vocabulary): envelope
    carries ts/seq/event + fields, no tab/label/from/to."""
    a = Arbiter(tmp_path / "ev.jsonl")
    rec = a.emit("download_captured", actor="operator", filename="f.pdf",
                 size=10, content_type="application/pdf")
    assert rec["event"] == "download_captured"
    assert rec["filename"] == "f.pdf"
    assert "tab" not in rec and "label" not in rec
    assert "from" not in rec and "to" not in rec
    on_disk = json.loads((tmp_path / "ev.jsonl").read_text().splitlines()[-1])
    assert on_disk == rec
