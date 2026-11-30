"""CLI-ergonomics guards for bridge_agent (issue #6): help exists, bare
invocation is an error, arg mistakes produce usage — never an IndexError
traceback. Every case here exits BEFORE any daemon connection (the
client connects lazily), so these run daemon-free."""

import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent


def run_cli(*args):
    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO) + os.pathsep + env.get("PYTHONPATH", "")
    return subprocess.run(
        [sys.executable, "-m", "memogarden_sessions.bridge_agent", *args],
        capture_output=True, text=True, env=env, timeout=30,
    )


def test_help_verbs_print_usage_exit_zero():
    for h in ("-h", "--help", "help"):
        r = run_cli(h)
        assert r.returncode == 0, h
        assert "usage: bridge_agent" in r.stdout, h


def test_bare_invocation_is_an_error_not_a_silent_tabs():
    r = run_cli()
    assert r.returncode == 1
    assert "bare invocation is an error" in r.stderr
    assert "usage: bridge_agent" in r.stderr


def test_unknown_verb_names_the_verb():
    r = run_cli("frobnicate", "default")
    assert r.returncode == 1
    assert "unknown verb: frobnicate" in r.stderr


def test_snapshot_dash_arg_is_usage_not_a_traceback():
    r = run_cli("snapshot", "--help", "default")
    assert r.returncode == 1
    assert "bad argument" in r.stderr
    assert "usage: bridge_agent" in r.stderr
    assert "Traceback" not in r.stderr


def test_missing_tab_is_usage_not_a_traceback():
    r = run_cli("snapshot", "default")
    assert r.returncode == 1
    assert "missing arguments" in r.stderr
    assert "Traceback" not in r.stderr


def test_out_without_value_is_an_error():
    r = run_cli("snapshot", "default", "1", "--out")
    assert r.returncode == 1
    assert "--out needs a file argument" in r.stderr


def test_query_missing_args_is_usage_not_a_traceback():
    r = run_cli("query", "default", "1")
    assert r.returncode == 1
    assert "missing arguments" in r.stderr
    assert "Traceback" not in r.stderr


def test_query_bad_limit_is_usage_not_a_traceback():
    r = run_cli("query", "default", "1", "div", "--limit", "abc")
    assert r.returncode == 1
    assert "bad argument" in r.stderr
    assert "Traceback" not in r.stderr


def test_query_unknown_flag_is_usage():
    r = run_cli("query", "default", "1", "div", "--frob")
    assert r.returncode == 1
    assert "unknown flag: --frob" in r.stderr


def test_query_value_flag_without_value_is_usage():
    r = run_cli("query", "default", "1", "div", "--attrs")
    assert r.returncode == 1
    assert "--attrs needs a value" in r.stderr


def test_wait_for_no_condition_is_usage():
    r = run_cli("wait_for", "default", "1")
    assert r.returncode == 1
    assert "exactly one" in r.stderr


def test_wait_for_two_conditions_is_usage():
    r = run_cli("wait_for", "default", "1", "--text", "a", "--selector", "#b")
    assert r.returncode == 1
    assert "exactly one" in r.stderr


def test_wait_for_bad_timeout_is_usage_not_a_traceback():
    r = run_cli("wait_for", "default", "1", "--text", "a", "--timeout", "zzz")
    assert r.returncode == 1
    assert "bad argument" in r.stderr
    assert "Traceback" not in r.stderr


def test_screenshot_missing_args_is_usage_not_a_traceback():
    r = run_cli("screenshot", "default")
    assert r.returncode == 1
    assert "missing arguments" in r.stderr
    assert "Traceback" not in r.stderr


def test_screenshot_bad_clip_is_usage_not_a_traceback():
    r = run_cli("screenshot", "default", "1", "--clip", "1,2,3")
    assert r.returncode == 1
    assert "--clip needs x,y,w,h" in r.stderr


def test_screenshot_nonnumeric_clip_is_usage_not_a_traceback():
    r = run_cli("screenshot", "default", "1", "--clip", "1,2,x,y")
    assert r.returncode == 1
    assert "bad --clip" in r.stderr
    assert "Traceback" not in r.stderr


# ---- click --real (issue #28): flag parsing is daemon-free too — the
# parse errors below exit before any socket connect

def test_click_unknown_flag_is_usage_not_a_traceback():
    r = run_cli("click", "default", "1", "#sel", "--bogus")
    assert r.returncode == 1
    assert "unknown flag: --bogus" in r.stderr
    assert "Traceback" not in r.stderr


def test_click_real_without_target_is_usage_not_a_traceback():
    r = run_cli("click", "default", "1", "--real")
    assert r.returncode == 1
    assert "missing arguments" in r.stderr
    assert "Traceback" not in r.stderr
