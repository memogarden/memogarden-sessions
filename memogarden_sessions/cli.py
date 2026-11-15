"""memogarden-sessions CLI.

Lifecycle v0 verbs (create/open/close/list) work fully detached; the
--governed flag and the co-control verbs (tabs/send/grant/commandeer/
release) talk to the daemon, auto-spawning one if needed.
"""

from __future__ import annotations

import argparse
import sys

from memogarden_sessions import daemon as daemon_mod
from memogarden_sessions import runtime
from memogarden_sessions.store import (
    Session,
    SessionError,
    default_root,
    list_sessions,
)


def _fmt(n: float) -> str:
    for unit in ("B", "KiB", "MiB", "GiB"):
        if n < 1024 or unit == "GiB":
            return "%.1f %s" % (n, unit)
        n /= 1024
    return "0 B"


def _remote(payload):
    """One daemon request; exits nonzero on error response."""
    try:
        resp = daemon_mod.request(default_root(), payload)
    except (ConnectionError, OSError) as exc:
        print("error: daemon unreachable (%s)" % exc, file=sys.stderr)
        sys.exit(1)
    if not resp.get("ok"):
        print("error: %s" % resp.get("error"), file=sys.stderr)
        sys.exit(1)
    return resp.get("result")


def cmd_create(args):
    Session.create(default_root(), args.name)
    print("created %s" % args.name)


def cmd_open(args):
    if args.governed:
        daemon_mod.ensure(default_root())
        result = _remote({"cmd": "open", "name": args.name, "urls": args.urls})
        print("opened %s (governed, pid %s, tabs %s)"
              % (args.name, result.get("pid"), result.get("tabs")))
        return
    pid = runtime.open_session(Session(default_root(), args.name), args.urls)
    print("opened %s (pid %d)" % (args.name, pid))


def cmd_close(args):
    root = default_root()
    if daemon_mod.is_alive(root):
        result = _remote({"cmd": "close", "name": args.name})
        print("closed %s - dehydrated, %s of cache reclaimed"
              % (args.name, _fmt(result["cache_reclaimed"])))
        return
    freed = runtime.close_session(
        Session(root, args.name), timeout=args.timeout)
    print("closed %s - dehydrated, %s of cache reclaimed"
          % (args.name, _fmt(freed)))


def cmd_list(args):
    root = default_root()
    rows = list_sessions(root)
    if not rows:
        print("no sessions")
        return
    width = max(len(r["name"]) for r in rows)
    governed = []
    if daemon_mod.is_alive(root):
        governed = _remote({"cmd": "status"}).get("governed", [])
    for r in rows:
        flag = "  [governed]" if r["name"] in governed else ""
        print("%-*s  %-10s  %s%s"
              % (width, r["name"], r["state"],
                 r["last_opened_at"] or "never opened", flag))


def cmd_tabs(args):
    rows = _remote({"cmd": "tabs", "name": args.name})
    if not rows:
        print("no tabs")
        return
    for r in rows:
        flag = "  (+pending request)" if r["pending"] else ""
        print("tab %-4s %-9s %s%s" % (r["tab"], r["state"], r["title"], flag))


def _tab_command(payload_builder):
    def run(args):
        result = _remote(payload_builder(args))
        print("ok" if result else "refused (see the session's events.jsonl)")
    return run


def cmd_daemon_start(args):
    daemon_mod.main([])  # foreground until Ctrl-C / SIGTERM


def cmd_daemon_stop(args):
    root = default_root()
    if not daemon_mod.is_alive(root):
        print("daemon not running")
        return
    _remote({"cmd": "shutdown"})
    print("daemon stopping (closes governed sessions cleanly)")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        prog="memogarden-sessions",
        description="browser session lifecycle + co-control (RFC-013)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("create", help="create a session")
    p.add_argument("name")
    p.set_defaults(fn=cmd_create)

    p = sub.add_parser("open", help="open a session (launches Chrome, returns)")
    p.add_argument("name")
    p.add_argument("urls", nargs="*", help="optional initial URLs")
    p.add_argument("--governed", action="store_true",
                   help="launch under the daemon: co-control live, clean-exit close")
    p.set_defaults(fn=cmd_open)

    p = sub.add_parser("close", help="dehydrate a session")
    p.add_argument("name")
    p.add_argument("--timeout", type=float, default=runtime.CLOSE_TIMEOUT)
    p.set_defaults(fn=cmd_close)

    p = sub.add_parser("list", help="list sessions")
    p.set_defaults(fn=cmd_list)

    p = sub.add_parser("tabs", help="list tabs + control states (governed)")
    p.add_argument("name")
    p.set_defaults(fn=cmd_tabs)

    for verb, help_text in (
            ("send", "agent requests a tab"),
            ("grant", "operator approves a pending request"),
            ("commandeer", "operator override (add --reason to record why)"),
            ("release", "agent yields a tab")):
        p = sub.add_parser(verb, help=help_text + " (governed)")
        p.add_argument("name")
        p.add_argument("tab", type=int)
        if verb == "commandeer":
            p.add_argument("--reason", default=None)
        p.set_defaults(fn=_tab_command(
            lambda a, v=verb: {"cmd": v, "name": a.name, "tab": a.tab,
                               **({"reason": a.reason} if v == "commandeer" else {})}))

    p = sub.add_parser("daemon", help="daemon controls")
    dsub = p.add_subparsers(dest="daemon_cmd", required=True)
    dstart = dsub.add_parser("start", help="run the daemon in the foreground")
    dstart.set_defaults(fn=cmd_daemon_start)
    dstop = dsub.add_parser("stop", help="stop the daemon (closes governed sessions)")
    dstop.set_defaults(fn=cmd_daemon_stop)

    args = ap.parse_args(argv)
    try:
        args.fn(args)
    except SessionError as e:
        print("error: %s" % e, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
