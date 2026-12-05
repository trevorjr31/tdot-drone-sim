"""
Tests for store.py and users.py, on a throwaway SQLite file.

  docker run --rm --entrypoint python tdot/px4-bridge:dev -m unittest store_test -v
"""

import io
import os
import sqlite3
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

import store
import users


class StoreTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "sub", "tdot.db")
        self.store = store.Store(self.path)

    def tearDown(self):
        self.store.close()
        self.dir.cleanup()

    def test_passwords_are_hashed_and_checked(self):
        self.store.add_user("Trevor", "correct horse", "pilot")
        stored = self.store.password_hash("trevor")
        self.assertNotIn("correct horse", stored)
        self.assertTrue(stored.startswith("scrypt$"))
        self.assertTrue(store.check_password("correct horse", stored))
        self.assertFalse(store.check_password("correct horsE", stored))
        # Same password, different salt.
        self.assertNotEqual(stored, store.hash_password("correct horse"))

    def test_unknown_user_gets_a_hash_that_never_matches(self):
        for name in ("nobody", "", "Bad Name!"):
            self.assertFalse(store.check_password("anything", self.store.password_hash(name)))
        self.assertFalse(store.check_password("x", "not a hash"))

    def test_refuses_bad_users(self):
        self.store.add_user("ann", "password1")
        cases = [
            (lambda: self.store.add_user("ann", "password2"), "already"),
            (lambda: self.store.add_user("bad name", "password1"), "user name"),
            (lambda: self.store.add_user("bob", "short"), "8 characters"),
            (lambda: self.store.add_user("bob", "password1", "admin"), "role"),
            (lambda: self.store.set_role("nobody", "pilot"), "No user"),
        ]
        for fn, message in cases:
            with self.subTest(message=message), self.assertRaisesRegex(store.StoreError, message):
                fn()

    def test_sessions(self):
        self.store.add_user("ann", "password1", "viewer")
        token, user = self.store.start_session("ann")
        self.assertEqual((user["name"], user["role"]), ("ann", "viewer"))
        self.assertEqual(self.store.session_user(token)["name"], "ann")
        # Only the token's hash is saved.
        raw = sqlite3.connect(self.path).execute("SELECT token_hash FROM sessions").fetchone()[0]
        self.assertNotEqual(raw, token)
        self.assertIsNone(self.store.session_user("x" * 43))
        self.assertIsNone(self.store.session_user(None))
        # A role change shows up on the next check.
        self.store.set_role("ann", "pilot")
        self.assertEqual(self.store.session_user(token)["role"], "pilot")
        self.store.end_session(token)
        self.assertIsNone(self.store.session_user(token))

    def test_sessions_expire_and_resuming_extends_them(self):
        self.store.add_user("ann", "password1")
        token, user = self.store.start_session("ann")
        later = time.time() + (store.SESSION_DAYS - 1) * 86400
        with mock.patch("store.time.time", return_value=later):
            resumed = self.store.session_user(token, extend=True)
        self.assertGreater(resumed["expiresAt"], user["expiresAt"])
        with mock.patch("store.time.time", return_value=later + (store.SESSION_DAYS + 1) * 86400):
            self.assertIsNone(self.store.session_user(token))

    def test_new_password_or_removal_ends_sessions(self):
        self.store.add_user("ann", "password1")
        t1, _ = self.store.start_session("ann")
        self.store.set_password("ann", "password2")
        self.assertIsNone(self.store.session_user(t1))
        self.assertTrue(store.check_password("password2", self.store.password_hash("ann")))
        t2, _ = self.store.start_session("ann")
        self.store.remove_user("ann")
        self.assertIsNone(self.store.session_user(t2))
        self.assertEqual(self.store.user_count(), 0)

    def test_reopening_keeps_data_and_schema_version(self):
        self.store.add_user("ann", "password1")
        self.store.close()
        self.store = store.Store(self.path)
        self.assertEqual([u["name"] for u in self.store.users()], ["ann"])
        version = self.store.db.execute("PRAGMA user_version").fetchone()[0]
        self.assertEqual(version, len(store.MIGRATIONS))


class UsersCommandTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.patch = mock.patch("store.DB_FILE", os.path.join(self.dir.name, "tdot.db"))
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.dir.cleanup()

    def run_cmd(self, *args, stdin=""):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch("sys.stdin", io.StringIO(stdin)), redirect_stdout(out), redirect_stderr(err):
            code = users.main(list(args))
        return code, out.getvalue() + err.getvalue()

    def test_add_list_role_remove(self):
        self.assertEqual(self.run_cmd("add", "Ann", "--role", "viewer", "--password-stdin", stdin="password1\n")[0], 0)
        code, out = self.run_cmd("list")
        self.assertIn("ann", out)
        self.assertIn("viewer", out)
        self.run_cmd("role", "ann", "pilot")
        self.assertIn("pilot", self.run_cmd("list")[1])
        code, out = self.run_cmd("add", "ann", "--password-stdin", stdin="password1\n")
        self.assertEqual(code, 1)
        self.assertIn("already", out)
        self.assertEqual(self.run_cmd("remove", "ann")[0], 0)
        self.assertIn("No users yet", self.run_cmd("list")[1])


if __name__ == "__main__":
    unittest.main()
