"""memogarden-sessions CLI - lifecycle v0 (create / open / close / list)."""

from __future__ import annotations

import argparse
import sys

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


def cmd_create(args):
    Session.create(default_root(), args.name)
    print("created %s" % args.name)


def cmd_open(args):
    pid = runtime.open_session(Session(default_root(), args.name), args.urls)
    print("opened %s (pid %d)" % (args.name, pid))


def cmd_close(args):
    freed = runtime.close_session(
        Session(default_root(), args.name), timeout=args.timeout)
    print("closed %s - dehydrated, %s of cache reclaimed"
          % (args.name, _fmt(freed)))


def cmd_list(args):
    rows = list_sessions(default_root())
    if not rows:
        print("no sessions")
        return
    width = max(len(r["name"]) for r in rows)
    for r in rows:
        print("%-*s  %-10s  %s"
              % (width, r["name"], r["state"],
                 r["last_opened_at"] or "never opened"))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        prog="memogarden-sessions",
        description="browser session lifecycle (RFC-013)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("create", help="create a session")
    p.add_argument("name")
    p.set_defaults(fn=cmd_create)

    p = sub.add_parser("open", help="open a session (launches Chrome, returns)")
    p.add_argument("name")
    p.add_argument("urls", nargs="*", help="optional initial URLs")
    p.set_defaults(fn=cmd_open)

    p = sub.add_parser("close", help="dehydrate a session")
    p.add_argument("name")
    p.add_argument("--timeout", type=float, default=runtime.CLOSE_TIMEOUT)
    p.set_defaults(fn=cmd_close)

    p = sub.add_parser("list", help="list sessions")
    p.set_defaults(fn=cmd_list)

    args = ap.parse_args(argv)
    try:
        args.fn(args)
    except SessionError as e:
        print("error: %s" % e, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
