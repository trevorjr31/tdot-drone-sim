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


PLAN = {"kind": "route", "stops": [{"lat": 43.65, "lon": -79.38, "label": "Union"}], "ending": "hover", "altM": 30.0, "text": None}


class HistoryTest(unittest.TestCase):
    def setUp(self):
        self.store = store.Store(":memory:")

    def test_a_run_is_recorded_and_finished(self):
        run_id = self.store.start_run(2, "Drone 2", "ann", PLAN, 0.95)
        self.store.finish_run(run_id, "done", 312.44, 0.91)
        (run,) = self.store.runs()
        self.assertEqual((run["droneId"], run["droneName"], run["user"], run["kind"]), (2, "Drone 2", "ann", "route"))
        self.assertEqual((run["result"], run["distanceM"], run["batteryStart"], run["batteryEnd"]), ("done", 312.4, 0.95, 0.91))
        self.assertEqual(run["plan"], PLAN)
        self.assertIsNotNone(run["endedAt"])
        # Finished once: a second finish changes nothing.
        self.store.finish_run(run_id, "stopped", 999, 0.5)
        self.assertEqual(self.store.runs()[0]["result"], "done")

    def test_newest_first_by_drone_and_open_runs_interrupted(self):
        a = self.store.start_run(1, "Drone 1", "ann", PLAN, 1.0)
        self.store.finish_run(a, "stopped", 10, 0.99, "landed by the pilot")
        self.store.start_run(2, "Drone 2", "bob", PLAN, 1.0)  # left open: the bridge stopped
        self.assertEqual([r["droneId"] for r in self.store.runs()], [2, 1])
        self.assertEqual([r["droneId"] for r in self.store.runs(drone_id=1)], [1])
        self.assertEqual(self.store.interrupt_open_runs(), 1)
        self.assertEqual(self.store.runs()[0]["result"], "interrupted")
        self.assertEqual(len(self.store.runs(limit=1)), 1)


class TemplateTest(unittest.TestCase):
    def setUp(self):
        self.store = store.Store(":memory:")

    def test_save_list_replace_delete(self):
        t = self.store.save_template("  Union   loop ", PLAN, "ann")
        self.assertEqual((t["name"], t["createdBy"], t["plan"]), ("Union loop", "ann", PLAN))
        # Same name (any case): refused unless replacing.
        with self.assertRaisesRegex(store.StoreError, "already"):
            self.store.save_template("union LOOP", PLAN, "bob")
        moved = {**PLAN, "altM": 50.0}
        t2 = self.store.save_template("union LOOP", moved, "bob", replace=True)
        self.assertEqual((t2["id"], t2["plan"]["altM"], t2["createdBy"]), (t["id"], 50.0, "ann"))
        self.store.save_template("Another", PLAN, "ann")
        self.assertEqual([x["name"] for x in self.store.templates()], ["Another", "union LOOP"])
        self.store.delete_template(t["id"])
        self.assertEqual([x["name"] for x in self.store.templates()], ["Another"])
        with self.assertRaises(store.StoreError):
            self.store.delete_template(t["id"])
        for bad in ("", "   ", "x" * 61, None):
            with self.assertRaises(store.StoreError):
                self.store.save_template(bad, PLAN, "ann")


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
