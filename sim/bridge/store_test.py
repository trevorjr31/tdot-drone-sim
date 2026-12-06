"""
Tests for store.py and users.py, on a throwaway SQLite file.

  docker run --rm --entrypoint python tdot/px4-bridge:dev -m unittest store_test -v
"""

import datetime
import io
import os
import sqlite3
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

import schedule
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

    def test_pages_of_runs_by_the_last_one_seen(self):
        ids = [self.store.start_run(1, "Drone 1", "ann", PLAN, 1.0) for _ in range(5)]
        first = self.store.runs(limit=2)
        self.assertEqual([r["id"] for r in first], [ids[4], ids[3]])
        last = first[-1]
        # A run started meanwhile doesn't shift the older pages.
        self.store.start_run(2, "Drone 2", "bob", PLAN, 1.0)
        second = self.store.runs(limit=2, before=(last["startedAt"], last["id"]))
        self.assertEqual([r["id"] for r in second], [ids[2], ids[1]])
        third = self.store.runs(limit=2, before=(second[-1]["startedAt"], second[-1]["id"]))
        self.assertEqual([r["id"] for r in third], [ids[0]])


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


class ScheduleTest(unittest.TestCase):
    def setUp(self):
        self.store = store.Store(":memory:")
        self.points = [{"lat": 43.65, "lon": -79.38, "relAltM": 30, "action": "takeoff"}, {"lat": 43.651, "lon": -79.38, "relAltM": 30}]

    def test_add_run_skip_pause_delete(self):
        sc = self.store.add_schedule(" Morning  check ", 2, PLAN, self.points, 0.4, {"at": "09:00", "days": [0, 1, 2, 3, 4, 5, 6]}, "ann")
        self.assertEqual((sc["name"], sc["droneId"], sc["batteryNeeded"], sc["enabled"], sc["createdBy"]), ("Morning check", 2, 0.4, True, "ann"))
        self.assertGreater(sc["nextAt"], time.time() * 1000)
        self.assertEqual(self.store.schedule_points(sc["id"]), self.points)
        self.assertIsNone(sc["roof"])
        roofed = self.store.add_schedule("Roof", 2, PLAN, self.points, 0.4, {"at": "10:00", "days": [0]}, "ann", {"name": "City Hall", "heightM": 99})
        self.assertEqual(roofed["roof"], {"name": "City Hall", "heightM": 99})
        self.store.delete_schedule(roofed["id"])
        due = sc["nextAt"] / 1000
        self.assertEqual(self.store.due_schedules(due - 1), [])
        self.assertEqual([x["id"] for x in self.store.due_schedules(due)], [sc["id"]])
        # Skipped: in the history with why, and on to tomorrow.
        self.store.skipped_run(2, "Drone 2", "ann", PLAN, 0.3, {"id": sc["id"], "name": sc["name"]}, "not enough battery")
        self.store.schedule_ran(sc["id"], due, "skipped", "not enough battery", due + 1)
        (run,) = self.store.runs()
        self.assertEqual((run["result"], run["note"], run["scheduleId"], run["scheduleName"]), ("skipped", "not enough battery", sc["id"], "Morning check"))
        after = self.store.schedule(sc["id"])
        self.assertEqual((after["lastResult"], after["lastNote"], after["lastAt"]), ("skipped", "not enough battery", int(due * 1000)))
        self.assertAlmostEqual(after["nextAt"] / 1000 - due, 86400, delta=3600)  # a clock change can make it 23 or 25 h
        # Paused: never due; resumed: due at the next 09:00.
        self.assertFalse(self.store.set_schedule_enabled(sc["id"], False)["enabled"])
        self.assertEqual(self.store.due_schedules(after["nextAt"] / 1000 + 1), [])
        self.assertTrue(self.store.set_schedule_enabled(sc["id"], True)["enabled"])
        self.store.delete_schedule(sc["id"])
        self.assertEqual(self.store.schedules(), [])
        with self.assertRaises(store.StoreError):
            self.store.delete_schedule(sc["id"])

    def test_a_one_off_finishes_and_a_past_one_is_refused(self):
        tomorrow = (datetime.datetime.now(schedule.TZ) + datetime.timedelta(days=1)).date().isoformat()
        sc = self.store.add_schedule("Once", 1, PLAN, self.points, 0.3, {"at": "12:00", "date": tomorrow}, "ann")
        due = sc["nextAt"] / 1000
        run_id = self.store.start_run(1, "Drone 1", "ann", PLAN, 1.0, {"id": sc["id"], "name": "Once"})
        self.store.schedule_ran(sc["id"], due, "started", None, due)
        after = self.store.schedule(sc["id"])
        self.assertEqual((after["nextAt"], after["enabled"], after["lastResult"]), (None, False, "started"))
        self.assertEqual(self.store.runs()[0]["id"], run_id)
        with self.assertRaisesRegex(store.StoreError, "passed"):
            self.store.set_schedule_enabled(sc["id"], True)
        with self.assertRaisesRegex(store.StoreError, "passed"):
            self.store.add_schedule("Past", 1, PLAN, self.points, 0.3, {"at": "12:00", "date": "2020-01-01"}, "ann")


class MissionTest(unittest.TestCase):
    def setUp(self):
        self.store = store.Store(":memory:")

    def tearDown(self):
        self.store.close()

    def test_settings(self):
        self.assertEqual(self.store.setting("enabledDrones", [1]), [1])
        self.store.set_setting("enabledDrones", [1, 3])
        self.store.set_setting("enabledDrones", [1, 2])
        self.assertEqual(self.store.setting("enabledDrones"), [1, 2])

    def test_a_multi_drone_mission_is_one_history_entry(self):
        lone = self.store.start_run(1, "Drone 1", "ann", PLAN, 1.0)
        group = {"id": "m1", "name": "Pair", "size": 2}
        a = self.store.start_run(1, "Drone 1", "ann", PLAN, 1.0, group={**group, "part": 0})
        b = self.store.start_run(2, "Drone 2", "ann", PLAN, 1.0, group={**group, "part": 1})
        later = self.store.start_run(3, "Drone 3", "bob", PLAN, 1.0)
        runs = self.store.runs()
        self.assertEqual([r["id"] for r in runs], [later, b, lone])
        self.assertEqual([p["id"] for p in runs[1]["parts"]], [a, b])
        self.assertEqual(runs[1]["group"], {"id": "m1", "name": "Pair", "size": 2, "part": 1})
        # Pages count the mission once, and never split it.
        first = self.store.runs(limit=2)
        self.assertEqual([r["id"] for r in first], [later, b])
        rest = self.store.runs(limit=2, before=(first[-1]["startedAt"], first[-1]["id"]))
        self.assertEqual([r["id"] for r in rest], [lone])
        # One drone's history lists its own runs.
        self.assertEqual([r["id"] for r in self.store.runs(drone_id=2)], [b])

    def test_a_multi_drone_schedule_keeps_its_parts(self):
        pts = [{"lat": 43.65, "lon": -79.38, "relAltM": 30, "action": "takeoff"}]
        parts = [{"droneId": 1, "plan": PLAN, "points": pts, "batteryNeeded": 0.3, "roof": None, "offsetS": 0},
                 {"droneId": 3, "plan": PLAN, "points": pts, "batteryNeeded": 0.4, "roof": None, "offsetS": 20}]
        multi = {"kind": "multi", "parts": [{"plan": PLAN, "offsetS": 0}, {"plan": PLAN, "offsetS": 20}], "text": None}
        sc = self.store.add_schedule("Pair", 1, multi, pts, 0.3, {"at": "09:00", "days": [0, 1, 2, 3, 4, 5, 6]}, "ann", parts=parts)
        self.assertEqual([(p["droneId"], p["offsetS"]) for p in sc["parts"]], [(1, 0), (3, 20)])
        self.assertNotIn("points", sc["parts"][0])
        self.assertEqual(self.store.schedule_parts(sc["id"]), parts)
        single = self.store.add_schedule("One", 1, PLAN, pts, 0.3, {"at": "09:00", "days": [0]}, "ann")
        self.assertIsNone(single["parts"])
        self.assertIsNone(self.store.schedule_parts(single["id"]))


class UpgradeTest(unittest.TestCase):
    def test_version_2_history_survives(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "tdot.db")
            db = sqlite3.connect(path, isolation_level=None)
            for n in range(2):
                db.executescript(f"BEGIN; {store.MIGRATIONS[n]}; PRAGMA user_version = {n + 1}; COMMIT;")
            db.execute(
                "INSERT INTO runs (drone_id, drone_name, user, kind, plan, started_at, result) VALUES (1, 'Drone 1', 'ann', 'route', '{}', 1, 'done')"
            )
            db.close()
            s = store.Store(path)
            (run,) = s.runs()
            self.assertEqual((run["user"], run["result"], run["scheduleId"]), ("ann", "done", None))
            s.close()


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
