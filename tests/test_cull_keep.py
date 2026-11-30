"""RFC-016 §5: the --keep cull-sweep exemption.

A provider session whose login lives in the session profile (WhatsApp
linked-device login) must never be swept by `cull --expired` — the sweep
destroys the profile and the login with it. `create --keep` stamps
manifest.keep; cullExpired skips keep-flagged sessions.
"""
import json
import os
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

CLI = str(Path(__file__).resolve().parent.parent / "shell" / "bin" / "terrarium.js")


def run_cli(root: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["node", CLI, "--root", str(root), *args],
        capture_output=True, text=True, timeout=60,
    )


def manifest(root: Path, name: str) -> dict:
    return json.loads((root / name / "session.json").read_text())


def stamp_old_close(root: Path, name: str, days: int = 30) -> None:
    """create() leaves no last_closed_at (can't date → never culled); give
    the session an old one so the sweep would take it."""
    p = root / name / "session.json"
    m = json.loads(p.read_text())
    m["last_closed_at"] = (
        datetime.now(timezone.utc) - timedelta(days=days)
    ).isoformat().replace("+00:00", "Z")
    p.write_text(json.dumps(m, indent=2) + "\n")


def test_create_keep_stamps_manifest(tmp_path):
    r = run_cli(tmp_path, "create", "wa", "--keep")
    assert r.returncode == 0, r.stderr
    assert manifest(tmp_path, "wa")["keep"] is True


def test_create_default_has_no_keep(tmp_path):
    r = run_cli(tmp_path, "create", "plain")
    assert r.returncode == 0, r.stderr
    assert not manifest(tmp_path, "plain").get("keep")


def test_keep_session_survives_expired_sweep(tmp_path):
    run_cli(tmp_path, "create", "wa", "--keep")
    run_cli(tmp_path, "create", "plain")
    stamp_old_close(tmp_path, "wa")
    stamp_old_close(tmp_path, "plain")
    r = run_cli(tmp_path, "cull", "--expired", "7", "--yes")
    assert r.returncode == 0, r.stderr
    # the keep-flagged provider session survives; the plain one is swept
    assert (tmp_path / "wa" / "session.json").exists()
    assert not manifest(tmp_path, "plain").get("keep")
    assert manifest(tmp_path, "plain")["state"] == "culled"


def test_keep_session_lives_indefinitely(tmp_path):
    run_cli(tmp_path, "create", "wa", "--keep")
    stamp_old_close(tmp_path, "wa", days=3650)
    r = run_cli(tmp_path, "cull", "--expired", "7", "--yes")
    assert r.returncode == 0, r.stderr
    m = manifest(tmp_path, "wa")
    assert m["state"] == "dehydrated"  # untouched, login intact
