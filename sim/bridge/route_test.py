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



class HomeTest(unittest.TestCase):
    # A square round City Hall, as (lat, lon).
    FENCE = [(43.60, -79.45), (43.60, -79.30), (43.70, -79.30), (43.70, -79.45)]

    def test_a_home_inside_the_fence(self):
        self.assertEqual(route.parse_home({"lat": 43.65255, "lon": -79.3833, "altM": 92.04}, self.FENCE), (43.65255, -79.3833, 92.0))

    def test_outside_the_fence_is_refused(self):
        with self.assertRaisesRegex(ValueError, "outside the City"):
            route.parse_home({"lat": 43.75, "lon": -79.38, "altM": 150}, self.FENCE)

    def test_no_fence_known(self):
        self.assertEqual(route.parse_home({"lat": 43.75, "lon": -79.38, "altM": 150}, None)[0], 43.75)

    def test_bad_homes(self):
        for raw in (None, {}, {"lat": "43", "lon": -79.38, "altM": 90}, {"lat": 43.65, "lon": -79.38, "altM": float("nan")}):
            with self.assertRaisesRegex(ValueError, "Pick where"):
                route.parse_home(raw, self.FENCE)
        with self.assertRaisesRegex(ValueError, "doesn't look right"):
            route.parse_home({"lat": 43.65, "lon": -79.38, "altM": 5}, self.FENCE)

    def test_inside(self):
        self.assertTrue(route.inside(self.FENCE, 43.65, -79.38))
        self.assertFalse(route.inside(self.FENCE, 43.65, -79.50))


if __name__ == "__main__":
    unittest.main()
