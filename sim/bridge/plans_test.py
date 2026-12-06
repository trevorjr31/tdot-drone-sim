"""
Tests for plans.py (a route's plan, as the history and templates keep it).

  docker run --rm --entrypoint python tdot/px4-bridge:dev -m unittest plans_test -v
"""

import unittest

import plans


class CleanPlanTest(unittest.TestCase):
    def test_keeps_the_known_fields_only(self):
        raw = {
            "kind": "route",
            "stops": [
                {"lat": 43.65, "lon": -79.38, "label": " Union ", "hoverS": 10, "secret": "dropped",
                 "orbit": {"lat": 43.65, "lon": -79.38, "radiusM": 40, "laps": 2, "clockwise": False}},
                {"lat": 43.651, "lon": -79.381, "label": "", "via": True, "circle": True},
            ],
            "ending": "return",
            "altM": 45,
            "text": "go to union, circle it twice",
            "extra": 1,
        }
        plan = plans.clean_plan(raw)
        self.assertEqual(sorted(plan), ["altM", "ending", "kind", "stops", "text"])
        self.assertEqual(plan["stops"][0], {
            "lat": 43.65, "lon": -79.38, "label": "Union", "hoverS": 10.0,
            "orbit": {"lat": 43.65, "lon": -79.38, "radiusM": 40.0, "laps": 2, "clockwise": False},
        })
        self.assertEqual(plan["stops"][1], {"lat": 43.651, "lon": -79.381, "label": "Stop", "via": True, "circle": True})
        self.assertEqual((plan["ending"], plan["altM"]), ("return", 45.0))

    def test_keeps_where_a_plan_flown_again_came_from(self):
        base = {"stops": [{"lat": 1, "lon": 2, "label": "A"}]}
        self.assertEqual(plans.clean_plan({**base, "source": {"kind": "saved", "name": " Loop "}})["source"], {"kind": "saved", "name": "Loop"})
        self.assertEqual(plans.clean_plan({**base, "source": {"kind": "history"}})["source"], {"kind": "history", "name": None})
        self.assertNotIn("source", plans.clean_plan({**base, "source": {"kind": "elsewhere"}}))

    def test_multi_drone_missions(self):
        part = {"stops": [{"lat": 1, "lon": 2, "label": "A"}], "source": {"kind": "saved"}}
        plan = plans.clean_plan({"kind": "multi", "parts": [{"plan": part}, {"plan": part, "offsetS": 30}], "text": "two"})
        self.assertEqual(plan["kind"], "multi")
        self.assertEqual([p["offsetS"] for p in plan["parts"]], [0.0, 30.0])
        self.assertNotIn("source", plan["parts"][0]["plan"])
        self.assertEqual(plans.stop_names(plan), ["A", "A"])
        for bad in ({"kind": "multi", "parts": [{"plan": part}]}, {"kind": "multi", "parts": [{"plan": part}] * 4},
                    {"kind": "multi", "parts": [{"plan": part}, {"plan": {"kind": "multi", "parts": []}}]}):
            with self.assertRaises(plans.PlanError):
                plans.clean_plan(bad)

    def test_mission_groups(self):
        self.assertEqual(plans.clean_group({"id": "m1", "name": "Pair", "size": 2, "part": 1}), {"id": "m1", "name": "Pair", "size": 2, "part": 1})
        self.assertIsNone(plans.clean_group(None))
        for bad in ({"id": "m1", "size": 2, "part": 2}, {"id": "", "size": 2, "part": 0}, {"id": "m", "size": 4, "part": 0}, "x"):
            with self.assertRaises(plans.PlanError):
                plans.clean_group(bad)

    def test_refuses_bad_plans(self):
        for bad in (None, {}, {"stops": "x"}, {"stops": [{"lat": 99, "lon": 0}]}, {"stops": [{"lat": 1, "lon": 2, "via": True}]},
                    {"stops": [{"lat": 1, "lon": 2}] * (plans.MAX_STOPS + 1)}):
            with self.assertRaises(plans.PlanError):
                plans.clean_plan(bad)
        # A flight home has no stops of its own to choose.
        self.assertEqual(plans.clean_plan({"kind": "return", "stops": []})["kind"], "return")

    def test_plan_from_points(self):
        points = [
            {"lat": 1, "lon": 2, "relAltM": 20, "action": "takeoff"},
            {"lat": 1.001, "lon": 2, "relAltM": 20},
            {"lat": 1.001, "lon": 2, "relAltM": 20, "holdS": 3},
            {"lat": 1.002, "lon": 2, "relAltM": 20, "through": True},
            {"lat": 1.002, "lon": 2, "relAltM": 20, "action": "land"},
        ]
        plan = plans.plan_from_points(points)
        # Not the take-off or the detour; the hover is part of the stop it's at.
        self.assertEqual([s["label"] for s in plan["stops"]], ["Point 1", "Point 2"])
        self.assertEqual(plan["stops"][0]["hoverS"], 3)
        self.assertNotIn("hoverS", plan["stops"][1])
        self.assertEqual(plan["ending"], "land")


if __name__ == "__main__":
    unittest.main()
