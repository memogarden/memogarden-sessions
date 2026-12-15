import json

import pytest

from memogarden_sessions.store import Session, SessionError


def test_create_and_manifest(tmp_path):
    s = Session.create(tmp_path, "finances")
    assert s.exists()
    m = s.read_manifest()
    assert m["name"] == "finances"
    assert m["state"] == "dehydrated"
    prefs = json.loads((s.profile / "Default" / "Preferences").read_text())
    assert prefs["session"]["restore_on_startup"] == 1


def test_create_refuses_duplicate(tmp_path):
    Session.create(tmp_path, "finances")
    with pytest.raises(SessionError):
        Session.create(tmp_path, "finances")


def test_invalid_name(tmp_path):
    with pytest.raises(SessionError):
        Session(tmp_path, "../evil")
    with pytest.raises(SessionError):
        Session(tmp_path, "Upper")


def test_create_refuses_reserved_default(tmp_path):
    # the desktop entry hands every external link click to 'default' -
    # minting another session by that name would split the contract
    with pytest.raises(SessionError, match="is reserved for the link-handoff session"):
        Session.create(tmp_path, "default")
    assert not (tmp_path / "default").exists(), "refusal left no directory behind"


def test_reserved_name_blocked_only_at_creation(tmp_path):
    # one control case: creating and addressing any other name is unaffected
    Session.create(tmp_path, "link-handoff")
    assert Session(tmp_path, "link-handoff").exists()


def test_stale_open_recovery(tmp_path):
    s = Session.create(tmp_path, "stale")
    m = s.read_manifest()
    m["state"] = "open"
    m["pid"] = 999999  # almost certainly not ours
    s.write_manifest(m)
    assert s.recover_stale() is True
    assert s.read_manifest()["state"] == "dehydrated"


def test_purge_cache(tmp_path):
    s = Session.create(tmp_path, "cachy")
    d = s.profile / "Default" / "Cache" / "entry"
    d.mkdir(parents=True)
    (d / "blob").write_bytes(b"x" * 1024)
    freed = s.purge_cache()
    assert freed >= 1024
    assert not (s.profile / "Default" / "Cache").exists()
