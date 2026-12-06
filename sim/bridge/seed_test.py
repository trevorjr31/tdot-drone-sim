import unittest

import plans
import seed
from store import Store

NOW = 1_796_000_000.0


class SeedTest(unittest.TestCase):
    def setUp(self):
        self.store = Store(":memory:")
        self.store.add_user("ann", "password1", "pilot")

    def test_adds_missions_and_a_month_of_history(self):
        t, r = seed.seed(self.store, "ann", now=NOW)
        self.assertEqual(t, len(seed.MISSIONS) + len(seed.MULTI))
        self.assertGreater(r, 30)
        runs = self.store.runs(limit=200)
        for run in runs:
            plans.clean_plan(run["plan"])  # what the app sends would pass the same checks
            self.assertEqual(run["user"], "ann")
            self.assertGreaterEqual(run["startedAt"], (NOW - 31 * 86400) * 1000)
            self.assertLess(run["startedAt"], NOW * 1000)
            self.assertGreaterEqual(run["endedAt"], run["startedAt"])
            self.assertLessEqual(run["batteryEnd"], run["batteryStart"])
        results = {run["result"] for run in runs}
        self.assertTrue({"done", "skipped"} <= results)
        self.assertTrue(any(run.get("parts") for run in runs), "a multi-drone mission")
        names = {t["name"] for t in self.store.templates()}
        self.assertIn("Campus loop", names)

    def test_running_it_again_adds_nothing(self):
        seed.seed(self.store, "ann", now=NOW)
        self.assertEqual(seed.seed(self.store, "ann", now=NOW), (0, 0))

    def test_keeps_a_mission_of_the_same_name(self):
        mine = plans.clean_plan({"kind": "route", "stops": [{"lat": 43.65, "lon": -79.38}], "ending": "hover"})
        self.store.save_template("Grange Park hop", mine, "ann")
        t, _ = seed.seed(self.store, "ann", now=NOW)
        self.assertEqual(t, len(seed.MISSIONS) + len(seed.MULTI) - 1)
        kept = next(x for x in self.store.templates() if x["name"] == "Grange Park hop")
        self.assertEqual(kept["plan"], mine)

    def test_remove_takes_out_only_what_it_added(self):
        mine = plans.clean_plan({"kind": "route", "stops": [{"lat": 43.65, "lon": -79.38}], "ending": "hover"})
        run_id = self.store.start_run(1, "Drone 1", "ann", mine, 1.0)
        seed.seed(self.store, "ann", now=NOW)
        self.store.save_template("Mine", mine, "ann")
        changed = next(x for x in self.store.templates() if x["name"] == "Campus loop")
        self.store.db.execute("UPDATE templates SET updated_at = updated_at + 5 WHERE id = ?", (changed["id"],))
        t, r = seed.remove(self.store)
        self.assertEqual(t, len(seed.MISSIONS) + len(seed.MULTI) - 1)
        self.assertGreater(r, 30)
        self.assertEqual({x["name"] for x in self.store.templates()}, {"Mine", "Campus loop"})
        self.assertEqual([x["id"] for x in self.store.runs()], [run_id])
        self.assertIsNone(self.store.setting(seed.SETTING))
        self.assertEqual(seed.remove(self.store), (0, 0))

    def test_landing_spots_are_inside_the_city(self):
        for name, (lat, lon) in seed.PARKS.items():
            self.assertTrue(43.58 < lat < 43.86 and -79.64 < lon < -79.11, name)


if __name__ == "__main__":
    unittest.main()
