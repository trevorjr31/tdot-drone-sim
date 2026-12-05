"""
Tests for route.py without PX4.

  docker run --rm --entrypoint python tdot/px4-bridge:dev -m unittest route_test -v
"""

import math
import unittest

import route
from mavsdk_grpc.mission import MissionItem

LAT, LON = 43.65255, -79.38330
GROUND = {"lat": LAT, "lon": LON, "inAir": False}
AIR = {**GROUND, "inAir": True}


def north(m: float) -> float:
    return LAT + m / 110_574


class ParsePointsTest(unittest.TestCase):
    def test_a_route_from_the_ground(self):
        pts = route.parse_points(
            [
                {"lat": LAT, "lon": LON, "relAltM": 30, "action": "takeoff"},
                {"lat": north(100), "lon": LON, "relAltM": 30},
                {"lat": north(100), "lon": LON, "relAltM": 30, "holdS": 10},
                {"lat": north(130), "lon": LON, "relAltM": 30, "through": True},
                {"lat": north(130), "lon": LON, "relAltM": 30, "action": "land"},
            ],
            GROUND,
            120,
        )
        self.assertEqual([p["action"] for p in pts], ["takeoff", None, None, None, "land"])
        self.assertEqual(pts[2]["holdS"], 10)
        self.assertEqual([p["through"] for p in pts], [False, False, False, True, False])

    def test_refuses_what_px4_shouldnt_fly(self):
        start = {"lat": LAT, "lon": LON, "relAltM": 30, "action": "takeoff"}
        bad = [
            ([], GROUND, "needs points"),
            ([{"lat": north(50), "lon": LON, "relAltM": 30}], GROUND, "Take off first"),
            ([start], AIR, "only take off"),
            ([start, {**start, "action": None}, {**start, "action": "takeoff"}], GROUND, "only take off"),
            ([start, {**start, "action": "land"}, {**start, "action": None}], GROUND, "only land"),
            ([start, {"lat": north(50), "lon": LON, "relAltM": 200}], GROUND, "ceiling"),
            ([start, {"lat": north(50), "lon": LON, "relAltM": math.nan}], GROUND, "number"),
            ([start, {"lat": north(50), "lon": LON, "relAltM": "30"}], GROUND, "number"),
            ([start, {"lat": north(50_000), "lon": LON, "relAltM": 30}], GROUND, "too far"),
            ([start, {"lat": north(50), "lon": LON, "relAltM": 30, "holdS": 0}], GROUND, "hover"),
            ([start, {"lat": north(50), "lon": LON, "relAltM": 30, "action": "flip"}], GROUND, "Unknown"),
            ([start] * (route.MAX_ROUTE_POINTS + 1), GROUND, "too many"),
        ]
        for points, drone, message in bad:
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                route.parse_points(points, drone, 120)

    def test_keeps_heights_in_range(self):
        pts = route.parse_points(
            [
                {"lat": LAT, "lon": LON, "relAltM": 1, "action": "takeoff"},
                {"lat": north(50), "lon": LON, "relAltM": 2},
                {"lat": north(50), "lon": LON, "relAltM": 120.3},
            ],
            GROUND,
            120,
        )
        self.assertEqual([p["relAltM"] for p in pts], [route.TAKEOFF_MIN_ALT_M, route.ROUTE_MIN_ALT_M, 120])


class MissionItemsTest(unittest.TestCase):
    def test_one_item_per_point(self):
        pts = route.parse_points(
            [
                {"lat": north(10), "lon": LON, "relAltM": 40},
                {"lat": north(10), "lon": LON, "relAltM": 40, "holdS": 5},
                {"lat": north(40), "lon": LON, "relAltM": 40, "through": True},
                {"lat": north(40), "lon": LON, "relAltM": 40, "action": "land"},
            ],
            AIR,
            120,
        )
        items = route.mission_items(pts)
        self.assertEqual(len(items), 4)
        self.assertEqual(items[1].loiter_time_s, 5)
        self.assertTrue(math.isnan(items[0].loiter_time_s))
        self.assertTrue(items[2].is_fly_through)
        self.assertEqual(items[2].acceptance_radius_m, route.THROUGH_ACCEPTANCE_M)
        self.assertTrue(math.isnan(items[0].acceptance_radius_m))
        self.assertEqual(items[3].vehicle_action, MissionItem.VehicleAction.LAND)
        self.assertEqual(items[0].vehicle_action, MissionItem.VehicleAction.NONE)
        self.assertTrue(math.isnan(items[0].speed_m_s))


class RoofTest(unittest.TestCase):
    def test_parse_roof(self):
        hover_end = [{"lat": 43.65, "lon": -79.38, "relAltM": 30, "action": None}]
        self.assertIsNone(route.parse_roof(None, hover_end))
        self.assertEqual(route.parse_roof({"name": " City Hall ", "heightM": 99.4}, hover_end), {"name": "City Hall", "heightM": 99})
        self.assertEqual(route.parse_roof({"heightM": 12}, hover_end), {"name": None, "heightM": 12})
        for bad in ("roof", {"heightM": 0}, {"heightM": True}, {"name": "x"}):
            with self.assertRaises(ValueError):
                route.parse_roof(bad, hover_end)
        # It ends above the roof, not by landing (PX4 would land at ground level, inside the building).
        with self.assertRaises(ValueError):
            route.parse_roof({"heightM": 20}, [{**hover_end[0], "action": "land"}])


if __name__ == "__main__":
    unittest.main()
