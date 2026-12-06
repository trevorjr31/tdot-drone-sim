"""
The bridge's saved data, in one SQLite file (DB_FILE: /config/tdot.db, which docker-compose.yml
mounts from data/ in the project): user accounts and login sessions, the route history
(every run: who, which drone, when, the plan, how it went, distance and battery) and
templates (named plans to fly again) and schedules (routes flown at set times, see
schedule.py). Plans are JSON (see plans.py).

No database server: SQLite is a file and Python's standard library. Only the bridge process
writes to it, plus the users.py command (run inside the bridge container) for accounts.

Passwords are stored as scrypt hashes (salted, deliberately slow to compute). A session
token is a random string the app keeps and sends back to stay logged in; only its SHA-256
is stored, so the file alone can't be used to log in.

The schema is versioned with SQLite's user_version: MIGRATIONS[n] takes the file from
version n to n + 1, so a newer bridge upgrades an older file in place.
"""

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time

import schedule

DB_FILE = os.environ.get("DB_FILE", "/config/tdot.db")

ROLES = ("viewer", "pilot")
# viewer: sees the drones and the map, can't fly or change anything. pilot: flies.
USERNAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,31}$")
MIN_PASSWORD_LEN = 8
MAX_PASSWORD_LEN = 256
SESSION_DAYS = float(os.environ.get("SESSION_DAYS", "30"))

# scrypt cost: ~50 ms and 16 MB per check, which makes guessing slow.
SCRYPT_N, SCRYPT_R, SCRYPT_P = 2**14, 8, 1

MIGRATIONS = [
    """
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('viewer', 'pilot')),
      created_at REAL NOT NULL
    );
    CREATE TABLE sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at REAL NOT NULL,
      expires_at REAL NOT NULL
    );
    CREATE INDEX sessions_user ON sessions(user_id);
    """,
    # Route history and templates. A run keeps the pilot's and drone's names as they were
    # (removing a user later doesn't rewrite the history).
    """
    CREATE TABLE runs (
      id INTEGER PRIMARY KEY,
      drone_id INTEGER NOT NULL,
      drone_name TEXT NOT NULL,
      user TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('route', 'return')),
      plan TEXT NOT NULL,
      started_at REAL NOT NULL,
      ended_at REAL,
      result TEXT CHECK (result IN ('done', 'stopped', 'interrupted')),
      note TEXT,
      distance_m REAL NOT NULL DEFAULT 0,
      battery_start REAL,
      battery_end REAL
    );
    CREATE INDEX runs_started ON runs(started_at);
    CREATE TABLE templates (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      plan TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at REAL NOT NULL,
      updated_at REAL NOT NULL
    );
    """,
    # Schedules, and runs that were skipped (a scheduled route that couldn't start) or started
    # by a schedule. SQLite can't change a CHECK, so runs is rebuilt.
    """
    CREATE TABLE schedules (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      drone_id INTEGER NOT NULL,
      plan TEXT NOT NULL,
      points TEXT NOT NULL,
      battery_needed REAL NOT NULL,
      spec TEXT NOT NULL,
      next_at REAL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL,
      created_at REAL NOT NULL,
      last_at REAL,
      last_result TEXT,
      last_note TEXT
    );
    CREATE TABLE runs_new (
      id INTEGER PRIMARY KEY,
      drone_id INTEGER NOT NULL,
      drone_name TEXT NOT NULL,
      user TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('route', 'return')),
      plan TEXT NOT NULL,
      started_at REAL NOT NULL,
      ended_at REAL,
      result TEXT CHECK (result IN ('done', 'stopped', 'interrupted', 'skipped')),
      note TEXT,
      distance_m REAL NOT NULL DEFAULT 0,
      battery_start REAL,
      battery_end REAL,
      schedule_id INTEGER,
      schedule_name TEXT
    );
    INSERT INTO runs_new (id, drone_id, drone_name, user, kind, plan, started_at, ended_at, result, note, distance_m, battery_start, battery_end)
      SELECT id, drone_id, drone_name, user, kind, plan, started_at, ended_at, result, note, distance_m, battery_start, battery_end FROM runs;
    DROP TABLE runs;
    ALTER TABLE runs_new RENAME TO runs;
    CREATE INDEX runs_started ON runs(started_at);
    """,
    # A scheduled route that ends by "landing" on a roof (simulated): the building, JSON.
    """
    ALTER TABLE schedules ADD COLUMN roof TEXT;
    """,
    # Settings shared by everyone (which drones are on), multi-drone missions: the runs of
    # one mission share a group, and a multi-drone schedule keeps its parts (JSON).
    """
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    ALTER TABLE runs ADD COLUMN group_id TEXT;
    ALTER TABLE runs ADD COLUMN group_name TEXT;
    ALTER TABLE runs ADD COLUMN group_size INTEGER;
    ALTER TABLE runs ADD COLUMN group_part INTEGER;
    CREATE INDEX runs_group ON runs(group_id);
    ALTER TABLE schedules ADD COLUMN parts TEXT;
    """,
]
MAX_TEMPLATE_NAME_CHARS = 60
MAX_TEMPLATES = 500
HISTORY_LIMIT = 200


class StoreError(ValueError):
    """Something the caller asked for that can't be done (bad name, unknown user, …)."""


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    key = hashlib.scrypt(password.encode(), salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P, dklen=32)
    b64 = lambda b: base64.b64encode(b).decode()  # noqa: E731
    return f"scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${b64(salt)}${b64(key)}"


def check_password(password: str, stored: str) -> bool:
    try:
        kind, n, r, p, salt, key = stored.split("$")
        if kind != "scrypt":
            return False
        want = base64.b64decode(key)
        got = hashlib.scrypt(
            password.encode(), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p), dklen=len(want)
        )
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(got, want)


# Compared against when a user doesn't exist, so a wrong name takes as long as a wrong password.
_DUMMY_HASH = hash_password(secrets.token_urlsafe(16))


def check_username(name: str) -> str:
    name = (name or "").strip().lower()
    if not USERNAME_RE.match(name):
        raise StoreError("A user name is 1-32 letters, digits, dots, dashes or underscores")
    return name


def check_new_password(password: str) -> str:
    if not isinstance(password, str) or not MIN_PASSWORD_LEN <= len(password) <= MAX_PASSWORD_LEN:
        raise StoreError(f"A password needs at least {MIN_PASSWORD_LEN} characters")
    return password


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class Store:
    def __init__(self, path: str | None = None) -> None:
        path = path or DB_FILE
        if path != ":memory:":
            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        self.db = sqlite3.connect(path, isolation_level=None)  # autocommit; transactions where needed
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.execute("PRAGMA busy_timeout = 5000")  # the users.py command may write at the same time
        if path != ":memory:":
            self.db.execute("PRAGMA journal_mode = WAL")
        self.migrate()

    def migrate(self) -> None:
        version = self.db.execute("PRAGMA user_version").fetchone()[0]
        for n in range(version, len(MIGRATIONS)):
            self.db.executescript(f"BEGIN; {MIGRATIONS[n]}; PRAGMA user_version = {n + 1}; COMMIT;")

    def close(self) -> None:
        self.db.close()

    # --- users ---------------------------------------------------------------

    def add_user(self, name: str, password: str, role: str = "pilot") -> None:
        name = check_username(name)
        if role not in ROLES:
            raise StoreError(f"A role is one of: {', '.join(ROLES)}")
        try:
            self.db.execute(
                "INSERT INTO users (name, password_hash, role, created_at) VALUES (?, ?, ?, ?)",
                (name, hash_password(check_new_password(password)), role, time.time()),
            )
        except sqlite3.IntegrityError:
            raise StoreError(f"There's already a user called {name}") from None

    def _user_id(self, name: str) -> int:
        row = self.db.execute("SELECT id FROM users WHERE name = ?", (check_username(name),)).fetchone()
        if not row:
            raise StoreError(f"No user called {name}")
        return row["id"]

    def set_password(self, name: str, password: str) -> None:
        """A new password, which also logs the user out everywhere."""
        uid = self._user_id(name)
        self.db.execute("UPDATE users SET password_hash = ? WHERE id = ?", (hash_password(check_new_password(password)), uid))
        self.db.execute("DELETE FROM sessions WHERE user_id = ?", (uid,))

    def set_role(self, name: str, role: str) -> None:
        if role not in ROLES:
            raise StoreError(f"A role is one of: {', '.join(ROLES)}")
        self.db.execute("UPDATE users SET role = ? WHERE id = ?", (role, self._user_id(name)))

    def remove_user(self, name: str) -> None:
        self.db.execute("DELETE FROM users WHERE id = ?", (self._user_id(name),))  # sessions go with it

    def end_sessions(self, name: str) -> int:
        return self.db.execute("DELETE FROM sessions WHERE user_id = ?", (self._user_id(name),)).rowcount

    def users(self) -> list[dict]:
        rows = self.db.execute(
            """SELECT u.name, u.role, u.created_at,
                      (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS sessions
               FROM users u ORDER BY u.name""",
            (time.time(),),
        ).fetchall()
        return [dict(r) for r in rows]

    def user_count(self) -> int:
        return self.db.execute("SELECT COUNT(*) FROM users").fetchone()[0]

    # --- logging in ----------------------------------------------------------

    def password_hash(self, name: str) -> str:
        """The stored hash to check a login against (a dummy one for an unknown name)."""
        try:
            name = check_username(name)
        except StoreError:
            return _DUMMY_HASH
        row = self.db.execute("SELECT password_hash FROM users WHERE name = ?", (name,)).fetchone()
        return row["password_hash"] if row else _DUMMY_HASH

    def start_session(self, name: str) -> tuple[str, dict]:
        """A new session for a user whose password checked out: (token, user)."""
        token = secrets.token_urlsafe(32)
        now = time.time()
        uid = self._user_id(name)
        self.db.execute("DELETE FROM sessions WHERE expires_at <= ?", (now,))
        self.db.execute(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
            (_token_hash(token), uid, now, now + SESSION_DAYS * 86400),
        )
        return token, self.session_user(token)

    def session_user(self, token: str, extend: bool = False) -> dict | None:
        """The user a token is logged in as ({name, role, expiresAt}), or None (unknown, expired)."""
        if not isinstance(token, str) or not 20 <= len(token) <= 100:
            return None
        th = _token_hash(token)
        now = time.time()
        row = self.db.execute(
            """SELECT u.name, u.role, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
               WHERE s.token_hash = ? AND s.expires_at > ?""",
            (th, now),
        ).fetchone()
        if not row:
            return None
        expires = row["expires_at"]
        if extend:  # logging back in with a token keeps it alive for another SESSION_DAYS
            expires = now + SESSION_DAYS * 86400
            self.db.execute("UPDATE sessions SET expires_at = ? WHERE token_hash = ?", (expires, th))
        return {"name": row["name"], "role": row["role"], "expiresAt": int(expires * 1000)}

    def end_session(self, token: str) -> None:
        if isinstance(token, str):
            self.db.execute("DELETE FROM sessions WHERE token_hash = ?", (_token_hash(token),))

    # --- settings -----------------------------------------------------------------

    def setting(self, key: str, default=None):
        r = self.db.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
        return json.loads(r["value"]) if r else default

    def set_setting(self, key: str, value) -> None:
        self.db.execute("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (key, json.dumps(value)))

    # --- route history -----------------------------------------------------------

    def start_run(
        self, drone_id: int, drone_name: str, user: str, plan: dict, battery: float | None, schedule: dict | None = None,
        group: dict | None = None,
    ) -> int:
        """
        A route (or flight home) started: its row, open until finish_run. `schedule`: {"id", "name"}
        if one started it; `group`: {"id", "name", "size", "part"} if it's part of a multi-drone mission.
        """
        cur = self.db.execute(
            """INSERT INTO runs (drone_id, drone_name, user, kind, plan, started_at, battery_start, schedule_id, schedule_name,
                                 group_id, group_name, group_size, group_part)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (drone_id, drone_name, user, plan.get("kind", "route"), json.dumps(plan), time.time(), battery,
             schedule and schedule["id"], schedule and schedule["name"], *_group_values(group)),
        )
        return cur.lastrowid

    def skipped_run(
        self, drone_id: int, drone_name: str, user: str, plan: dict, battery: float | None, schedule: dict, note: str,
        group: dict | None = None,
    ) -> int:
        """A scheduled route that couldn't start: in the history, with why."""
        now = time.time()
        return self.db.execute(
            """INSERT INTO runs (drone_id, drone_name, user, kind, plan, started_at, ended_at, result, note,
                                 battery_start, battery_end, schedule_id, schedule_name, group_id, group_name, group_size, group_part)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'skipped', ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (drone_id, drone_name, user, plan.get("kind", "route"), json.dumps(plan), now, now, note, battery, battery,
             schedule["id"], schedule["name"], *_group_values(group)),
        ).lastrowid

    def finish_run(self, run_id: int, result: str, distance_m: float, battery: float | None, note: str | None = None) -> None:
        self.db.execute(
            """UPDATE runs SET ended_at = ?, result = ?, note = ?, distance_m = ?, battery_end = ?
               WHERE id = ? AND ended_at IS NULL""",
            (time.time(), result, note, round(distance_m, 1), battery, run_id),
        )

    def interrupt_open_runs(self) -> int:
        """Runs left open by a bridge that stopped mid-route (on start-up): marked interrupted."""
        return self.db.execute(
            "UPDATE runs SET ended_at = started_at, result = 'interrupted', note = 'the bridge restarted' WHERE ended_at IS NULL"
        ).rowcount

    def runs(self, limit: int = 50, drone_id: int | None = None, before: tuple[int, int] | None = None) -> list[dict]:
        """
        The latest runs, newest first. `before`: (startedAt in ms, id) of the last run of the
        page before, for the next (older) page: unlike an offset, runs started meanwhile
        don't shift it.

        A multi-drone mission is one entry (unless only one drone's runs are asked for): its
        newest run, with "parts", every run of the mission by part, so a page never splits it.
        """
        limit = max(1, min(HISTORY_LIMIT, int(limit)))
        conditions, args = [], []
        if drone_id is not None:
            conditions.append("drone_id = ?")
            args.append(drone_id)
        if before is not None:
            # started_at is stored in seconds; the app has it in whole ms (see below).
            conditions.append("(CAST(ROUND(started_at * 1000) AS INTEGER) < ? OR (CAST(ROUND(started_at * 1000) AS INTEGER) = ? AND id < ?))")
            args += [before[0], before[0], before[1]]
        grouped = drone_id is None
        if grouped:
            conditions.append(
                """(group_id IS NULL OR NOT EXISTS (SELECT 1 FROM runs g WHERE g.group_id = runs.group_id
                   AND (g.started_at > runs.started_at OR (g.started_at = runs.started_at AND g.id > runs.id))))"""
            )
        where = f"WHERE {' AND '.join(conditions)}" if conditions else ""
        rows = self.db.execute(f"SELECT * FROM runs {where} ORDER BY started_at DESC, id DESC LIMIT ?", (*args, limit))
        out = [self._run_row(r) for r in rows]
        groups = [r["group"]["id"] for r in out if r["group"]]
        if grouped and groups:
            parts: dict[str, list[dict]] = {}
            marks = ",".join("?" * len(groups))
            for m in self.db.execute(f"SELECT * FROM runs WHERE group_id IN ({marks}) ORDER BY group_part, id", groups):
                parts.setdefault(m["group_id"], []).append(self._run_row(m))
            for r in out:
                if r["group"]:
                    r["parts"] = parts.get(r["group"]["id"], [])
        return out

    def _run_row(self, r) -> dict:
        return {
            "id": r["id"],
            "droneId": r["drone_id"],
            "droneName": r["drone_name"],
            "user": r["user"],
            "kind": r["kind"],
            "plan": json.loads(r["plan"]),
            "startedAt": int(round(r["started_at"] * 1000)),
            "endedAt": int(r["ended_at"] * 1000) if r["ended_at"] is not None else None,
            "result": r["result"],
            "note": r["note"],
            "distanceM": r["distance_m"],
            "batteryStart": r["battery_start"],
            "batteryEnd": r["battery_end"],
            "scheduleId": r["schedule_id"],
            "scheduleName": r["schedule_name"],
            "group": {"id": r["group_id"], "name": r["group_name"], "size": r["group_size"], "part": r["group_part"]}
            if r["group_id"] else None,
        }

    # --- templates (named plans) -------------------------------------------------

    @staticmethod
    def check_template_name(name) -> str:
        if not isinstance(name, str) or not name.strip():
            raise StoreError("Give the mission a name")
        name = " ".join(name.split())
        if len(name) > MAX_TEMPLATE_NAME_CHARS:
            raise StoreError(f"Keep the name under {MAX_TEMPLATE_NAME_CHARS} characters")
        return name

    def save_template(self, name: str, plan: dict, user: str, replace: bool = False) -> dict:
        """Saves a named plan; a name already used is refused unless `replace`."""
        name = self.check_template_name(name)
        now = time.time()
        row = self.db.execute("SELECT id FROM templates WHERE name = ?", (name,)).fetchone()
        if row and not replace:
            raise StoreError(f"There's already a mission called {name!r}")
        if row:
            self.db.execute("UPDATE templates SET name = ?, plan = ?, updated_at = ? WHERE id = ?", (name, json.dumps(plan), now, row["id"]))
            template_id = row["id"]
        else:
            if self.db.execute("SELECT COUNT(*) FROM templates").fetchone()[0] >= MAX_TEMPLATES:
                raise StoreError(f"There are already {MAX_TEMPLATES} saved missions: delete some first")
            template_id = self.db.execute(
                "INSERT INTO templates (name, plan, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                (name, json.dumps(plan), user, now, now),
            ).lastrowid
        return next(t for t in self.templates() if t["id"] == template_id)

    def delete_template(self, template_id) -> None:
        if not isinstance(template_id, int) or not self.db.execute("DELETE FROM templates WHERE id = ?", (template_id,)).rowcount:
            raise StoreError("No such saved mission")

    def templates(self) -> list[dict]:
        rows = self.db.execute("SELECT * FROM templates ORDER BY name COLLATE NOCASE")
        return [
            {
                "id": r["id"],
                "name": r["name"],
                "plan": json.loads(r["plan"]),
                "createdBy": r["created_by"],
                "createdAt": int(r["created_at"] * 1000),
                "updatedAt": int(r["updated_at"] * 1000),
            }
            for r in rows
        ]

    # --- schedules (schedule.py) ---------------------------------------------------

    def add_schedule(
        self, name, drone_id: int, plan: dict, points: list, battery_needed: float, spec: dict, user: str, roof: dict | None = None,
        parts: list[dict] | None = None,
    ) -> dict:
        """
        A route to fly at set times (spec, checked by schedule.clean_spec): refused if it never would.
        `parts`: a multi-drone mission's, each {"droneId", "plan", "points", "batteryNeeded", "roof",
        "offsetS"} (then drone_id, points and so on are its first part's).
        """
        name = self.check_template_name(name)
        next_at = schedule.next_after(spec, time.time())
        if next_at is None:
            raise StoreError("That time has passed")
        if self.db.execute("SELECT COUNT(*) FROM schedules").fetchone()[0] >= schedule.MAX_SCHEDULES:
            raise StoreError(f"There are already {schedule.MAX_SCHEDULES} schedules: delete some first")
        schedule_id = self.db.execute(
            """INSERT INTO schedules (name, drone_id, plan, points, battery_needed, spec, next_at, created_by, created_at, roof, parts)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (name, drone_id, json.dumps(plan), json.dumps(points), battery_needed, json.dumps(spec), next_at, user, time.time(),
             json.dumps(roof) if roof else None, json.dumps(parts) if parts else None),
        ).lastrowid
        return self.schedule(schedule_id)

    def _schedule_row(self, r) -> dict:
        return {
            "id": r["id"],
            "name": r["name"],
            "droneId": r["drone_id"],
            "plan": json.loads(r["plan"]),
            "batteryNeeded": r["battery_needed"],
            "spec": json.loads(r["spec"]),
            "nextAt": int(r["next_at"] * 1000) if r["next_at"] is not None else None,
            "enabled": bool(r["enabled"]),
            "createdBy": r["created_by"],
            "createdAt": int(r["created_at"] * 1000),
            "lastAt": int(r["last_at"] * 1000) if r["last_at"] is not None else None,
            "lastResult": r["last_result"],
            "lastNote": r["last_note"],
            "roof": json.loads(r["roof"]) if r["roof"] else None,
            # A multi-drone mission's parts, without their mission points (schedule_parts has them).
            "parts": [{k: v for k, v in p.items() if k != "points"} for p in json.loads(r["parts"])] if r["parts"] else None,
        }

    def schedule(self, schedule_id) -> dict:
        r = self.db.execute("SELECT * FROM schedules WHERE id = ?", (schedule_id,)).fetchone()
        if not r:
            raise StoreError("No such schedule")
        return self._schedule_row(r)

    def schedules(self) -> list[dict]:
        """All schedules, the next to run first (paused and finished ones last)."""
        rows = self.db.execute("SELECT * FROM schedules ORDER BY enabled DESC, next_at IS NULL, next_at, id")
        return [self._schedule_row(r) for r in rows]

    def schedule_points(self, schedule_id: int) -> list:
        return json.loads(self.db.execute("SELECT points FROM schedules WHERE id = ?", (schedule_id,)).fetchone()["points"])

    def schedule_parts(self, schedule_id: int) -> list[dict] | None:
        r = self.db.execute("SELECT parts FROM schedules WHERE id = ?", (schedule_id,)).fetchone()
        return json.loads(r["parts"]) if r and r["parts"] else None

    def due_schedules(self, now: float) -> list[dict]:
        rows = self.db.execute("SELECT * FROM schedules WHERE enabled = 1 AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at", (now,))
        return [self._schedule_row(r) for r in rows]

    def schedule_ran(self, schedule_id: int, due: float, result: str, note: str | None, now: float, advance: bool = True) -> None:
        """
        A run happened (or was skipped): record it and move on to the next time (None: a one-off
        is finished). advance=False: flown now by hand, the next time stays as it was.
        """
        if not advance:
            self.db.execute("UPDATE schedules SET last_at = ?, last_result = ?, last_note = ? WHERE id = ?", (due, result, note, schedule_id))
            return
        spec = json.loads(self.db.execute("SELECT spec FROM schedules WHERE id = ?", (schedule_id,)).fetchone()["spec"])
        next_at = schedule.next_after(spec, max(now, due))
        self.db.execute(
            "UPDATE schedules SET next_at = ?, enabled = ?, last_at = ?, last_result = ?, last_note = ? WHERE id = ?",
            (next_at, int(next_at is not None), due, result, note, schedule_id),
        )

    def set_schedule_enabled(self, schedule_id, enabled: bool) -> dict:
        """Pause or resume. Resuming picks the next time from now (a finished one-off can't be resumed)."""
        current = self.schedule(schedule_id)
        if not enabled:
            self.db.execute("UPDATE schedules SET enabled = 0 WHERE id = ?", (schedule_id,))
            return self.schedule(schedule_id)
        next_at = schedule.next_after(current["spec"], max(time.time(), (current["lastAt"] or 0) / 1000))
        if next_at is None:
            raise StoreError("That time has passed: schedule it again")
        self.db.execute("UPDATE schedules SET enabled = 1, next_at = ? WHERE id = ?", (next_at, schedule_id))
        return self.schedule(schedule_id)

    def delete_schedule(self, schedule_id) -> None:
        if not isinstance(schedule_id, int) or not self.db.execute("DELETE FROM schedules WHERE id = ?", (schedule_id,)).rowcount:
            raise StoreError("No such schedule")


def _group_values(group: dict | None) -> tuple:
    if not group:
        return (None, None, None, None)
    return (group["id"], group["name"], group["size"], group["part"])
