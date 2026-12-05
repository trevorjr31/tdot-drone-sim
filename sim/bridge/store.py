"""
The bridge's saved data, in one SQLite file (DB_FILE: /config/tdot.db, which docker-compose.yml
mounts from data/ in the project): user accounts and login sessions for now; route
history, templates and schedules later.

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
import os
import re
import secrets
import sqlite3
import time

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
]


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
