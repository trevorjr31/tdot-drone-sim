"""
Manage who can log in to the app. Run it inside the bridge container:

  docker compose exec bridge python users.py add NAME [--role pilot|viewer]
  docker compose exec bridge python users.py list
  docker compose exec bridge python users.py passwd NAME
  docker compose exec bridge python users.py role NAME pilot|viewer
  docker compose exec bridge python users.py logout NAME      (ends their sessions)
  docker compose exec bridge python users.py remove NAME

It asks for the password (twice) without showing it. For scripts, --password-stdin reads
it from the first line of standard input instead (docker compose exec -T …).

Roles: a viewer sees the drones and the map but can't fly or change settings; a pilot can.
Changes apply to open apps within a few seconds: a removed user, a new password or
"logout" signs them out; a new role takes effect straight away.
"""

import argparse
import getpass
import sys
import time

from store import ROLES, Store, StoreError


def read_password(from_stdin: bool) -> str:
    if from_stdin:
        return sys.stdin.readline().rstrip("\r\n")
    first = getpass.getpass("Password: ")
    if getpass.getpass("Same again: ") != first:
        raise StoreError("The passwords didn't match")
    return first


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="users.py", description="Manage who can log in to the app.")
    sub = p.add_subparsers(dest="cmd", required=True)
    add = sub.add_parser("add", help="add a user")
    add.add_argument("name")
    add.add_argument("--role", choices=ROLES, default="pilot")
    add.add_argument("--password-stdin", action="store_true")
    pw = sub.add_parser("passwd", help="set a new password (signs them out)")
    pw.add_argument("name")
    pw.add_argument("--password-stdin", action="store_true")
    role = sub.add_parser("role", help="change a user's role")
    role.add_argument("name")
    role.add_argument("role", choices=ROLES)
    sub.add_parser("list", help="list users")
    out = sub.add_parser("logout", help="end a user's sessions")
    out.add_argument("name")
    rm = sub.add_parser("remove", help="remove a user")
    rm.add_argument("name")
    args = p.parse_args(argv)

    store = Store()
    try:
        if args.cmd == "add":
            store.add_user(args.name, read_password(args.password_stdin), args.role)
            print(f"Added {args.name.lower()} ({args.role})")
        elif args.cmd == "passwd":
            store.set_password(args.name, read_password(args.password_stdin))
            print(f"New password set for {args.name.lower()}; they'll need to log in again")
        elif args.cmd == "role":
            store.set_role(args.name, args.role)
            print(f"{args.name.lower()} is now a {args.role}")
        elif args.cmd == "logout":
            n = store.end_sessions(args.name)
            print(f"Ended {n} session{'s' if n != 1 else ''} for {args.name.lower()}")
        elif args.cmd == "remove":
            store.remove_user(args.name)
            print(f"Removed {args.name.lower()}")
        elif args.cmd == "list":
            users = store.users()
            if not users:
                print("No users yet. Add one: docker compose exec bridge python users.py add NAME")
            for u in users:
                since = time.strftime("%Y-%m-%d", time.localtime(u["created_at"]))
                print(f"{u['name']:<24} {u['role']:<7} added {since}  {u['sessions']} active session(s)")
    except StoreError as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1
    finally:
        store.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
