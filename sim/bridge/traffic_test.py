"""
Tests for traffic.py without PX4.

  docker run --rm --entrypoint python tdot/px4-bridge:dev -m unittest traffic_test -v
"""

import unittest

import traffic

LAT, LON = 43.65255, -79.38330
FRAME = traffic.Frame(LAT, LON)
HOME_ALT = 92.0
CONFIG = {"cruiseMs": 5.0, "climbMs": 3.0, "descendMs": 1.5, "takeoffMs": 1.5, "landMs": 0.7}


def at(east: float, north: float) -> tuple[float, float]:
    return FRAME.to_lat_lon(east, north)


def point(east, north, rel, **kw):
    lat, lon = at(east, north)
    return {"lat": lat, "lon": lon, "relAltM": rel, "through": False, "holdS": None, "action": None, **kw}


class InFlightTest(unittest.TestCase):
    def test_head_on_is_a_conflict_parallel_is_not(self):
        # 60 m apart at the same height, flying at each other at 5 m/s: meet in ~4.5 s.
        t = traffic.time_to_conflict((0, 0, 130), (0, 5, 0), (0, 60, 130), (0, -5, 0))
        self.assertAlmostEqual(t, 4.75, delta=0.3)
        # Side by side, 20 m apart, same way: never.
        self.assertIsNone(traffic.time_to_conflict((0, 0, 130), (0, 5, 0), (20, 0, 130), (0, 5, 0)))
        # Crossing paths but 12 m apart in height: never.
        self.assertIsNone(traffic.time_to_conflict((0, 0, 130), (0, 5, 0), (0, 60, 142), (0, -5, 0)))

    def test_conflicts_lists_pairs_soonest_first(self):
        drones = {
            1: ((0, 0, 130), (0, 5, 0)),
            2: ((0, 60, 130), (0, -5, 0)),
            3: ((500, 0, 130), (0, 0, 0)),
            4: ((510, 0, 130), (0, 0, 0)),  # already too close to 3
        }
        self.assertEqual([(a, b) for a, b, _ in traffic.conflicts(drones)], [(3, 4), (1, 2)])

    def test_who_yields(self):
        # 2 flies towards 1, hovering: 1 steps up, 2 carries on along its way.
        self.assertEqual(traffic.who_yields(1, (0, 0, 130), (0, 0, 0), 2, (0, 40, 130), (0, -5, 0)), 1)
        # Both closing: the higher id.
        self.assertEqual(traffic.who_yields(1, (0, 0, 130), (0, 5, 0), 2, (0, 40, 130), (0, -5, 0)), 2)
        self.assertEqual(traffic.who_yields(3, (0, 0, 130), (0, 5, 0), 2, (0, 40, 130), (0, -5, 0)), 3)
        # Both moving, only 1 closing (2 flies across, slowly away).
        self.assertEqual(traffic.who_yields(1, (0, 0, 130), (0, 5, 0), 2, (0, 40, 130), (5, 0.5, 0)), 1)

    def test_sidestep_goes_up_unless_near_the_ceiling(self):
        self.assertEqual(traffic.sidestep_alt(40, 120), 40 + traffic.SIDESTEP_M)
        self.assertEqual(traffic.sidestep_alt(110, 120), 110 - traffic.SIDESTEP_M)

    def test_has_passed(self):
        me = (0, 0, 143)  # stepped up out of the way, hovering
        # 40 m off but still coming: not yet. Gone by and flying away: yes.
        self.assertFalse(traffic.has_passed(me, (0, 0, 0), (0, 40, 130), (0, -5, 0), stepped=True))
        self.assertTrue(traffic.has_passed(me, (0, 0, 0), (0, -40, 130), (0, -5, 0), stepped=True))
        # Right below and passing: one that stepped up waits; one that only stopped can go.
        self.assertFalse(traffic.has_passed(me, (0, 0, 0), (0, 5, 130), (0, -5, 0), stepped=True))
        self.assertTrue(traffic.has_passed(me, (0, 0, 0), (0, 5, 130), (0, -5, 0), stepped=False))

    def test_keyboard_cant_fly_into_a_drone(self):
        me, other = (0, 0, 130), (0, 20, 130)  # it's 20 m north
        # Straight at it: stopped. Sideways: allowed. Away: allowed.
        self.assertEqual(traffic.keyboard_velocity(me, (0, 5, 0), [other]), (0, 0, 0))
        self.assertEqual(traffic.keyboard_velocity(me, (5, 0, 0), [other]), (5, 0, 0))
        self.assertEqual(traffic.keyboard_velocity(me, (0, -5, 0), [other]), (0, -5, 0))
        # Diagonally towards it: only the sideways part is left.
        x, y, _ = traffic.keyboard_velocity(me, (3, 3, 0), [other])
        self.assertAlmostEqual(x, 3)
        self.assertAlmostEqual(y, 0)
        # Far away: no change.
        self.assertEqual(traffic.keyboard_velocity(me, (0, 5, 0), [(0, 200, 130)]), (0, 5, 0))
        # Right below it: can't climb into it.
        self.assertEqual(traffic.keyboard_velocity(me, (0, 0, 2), [(3, 0, 138)]), (0, 0, 0))


class RouteTimelineTest(unittest.TestCase):
    def test_timeline_follows_the_route_at_config_speeds(self):
        start = (0.0, 0.0, HOME_ALT)
        pts = [
            point(0, 0, 30, action="takeoff"),
            point(0, 100, 30),
            point(0, 100, 30, holdS=10),
        ]
        tl = traffic.route_timeline(FRAME, start, pts, HOME_ALT, CONFIG)
        # Take-off 30 m at 1.5 m/s: 20 s; then 100 m at 5 m/s: 20 s; settle 5 s; hover 10 s.
        self.assertAlmostEqual(tl[20][2], HOME_ALT + 30, delta=0.5)
        self.assertAlmostEqual(tl[30][1], 50, delta=1)
        self.assertAlmostEqual(tl[40][1], 100, delta=1)
        self.assertEqual(len(tl), 56)
        self.assertAlmostEqual(tl[-1][1], 100, delta=0.5)

    def test_landing_comes_down_to_home_height(self):
        start = (0.0, 0.0, HOME_ALT + 30)
        tl = traffic.route_timeline(FRAME, start, [point(0, 50, 30, action="land")], HOME_ALT, CONFIG)
        self.assertAlmostEqual(tl[-1][2], HOME_ALT, delta=0.5)


class RouteConflictTest(unittest.TestCase):
    def setUp(self):
        start = (0.0, 0.0, HOME_ALT + 30)
        # Drone 1 flies 200 m north at 30 m (40 s).
        self.mine = traffic.route_timeline(FRAME, start, [point(0, 200, 30)], HOME_ALT, CONFIG)

    def test_a_drone_hovering_on_the_way(self):
        hover = [(0.0, 100.0, HOME_ALT + 30)]
        conflict = traffic.route_conflict(self.mine, {2: hover})
        self.assertEqual(conflict[0], 2)
        self.assertAlmostEqual(conflict[1], 17, delta=2)  # ~85 m in
        # Hovering 15 m higher: clear.
        self.assertIsNone(traffic.route_conflict(self.mine, {2: [(0.0, 100.0, HOME_ALT + 45)]}))
        # A hovering drone never moves: waiting doesn't help.
        self.assertIsNone(traffic.earliest_start(self.mine, {2: hover}))

    def test_crossing_routes_and_waiting_for_the_other(self):
        # Drone 2 crosses west to east over the middle of drone 1's path at the same time.
        cross = traffic.route_timeline(
            FRAME, (-100.0, 100.0, HOME_ALT + 30), [point(100, 100, 30), point(400, 100, 30)], HOME_ALT, CONFIG
        )
        conflict = traffic.route_conflict(self.mine, {2: cross})
        self.assertEqual(conflict[0], 2)
        wait = traffic.earliest_start(self.mine, {2: cross})
        self.assertIsNotNone(wait)
        self.assertIsNone(traffic.route_conflict(self.mine, {2: cross}, wait))
        self.assertIsNotNone(traffic.route_conflict(self.mine, {2: cross}, wait - traffic.START_STEP_S))

    def test_landed_drones_at_their_homes_dont_block_take_off(self):
        start = (0.0, 0.0, HOME_ALT)
        up = traffic.route_timeline(FRAME, start, [point(0, 0, 30, action="takeoff"), point(0, 200, 30)], HOME_ALT, CONFIG)
        # The other homes: 20 m east and west.
        parked = {2: [(20.0, 0.0, HOME_ALT)], 3: [(-20.0, 0.0, HOME_ALT)]}
        self.assertIsNone(traffic.route_conflict(up, parked))

    def test_mission_parts_start_so_they_never_meet(self):
        # Part A flies north; part B crosses its path at the same time; part C goes off south.
        b = traffic.route_timeline(FRAME, (-100.0, 100.0, HOME_ALT + 30), [point(100, 100, 30), point(400, 100, 30)], HOME_ALT, CONFIG)
        c = traffic.route_timeline(FRAME, (50.0, 0.0, HOME_ALT + 30), [point(50, -200, 30)], HOME_ALT, CONFIG)
        starts = traffic.mission_starts([self.mine, b, c], {}, [0, 0, 0])
        self.assertEqual(starts[0], 0)
        self.assertGreater(starts[1], 0)  # B waits for A
        self.assertEqual(starts[2], 0)  # C is out of the way
        self.assertIsNone(traffic.route_conflict(b, {1: self.mine}, starts[1]))
        # A part's own offset is kept when it's clear.
        self.assertEqual(traffic.mission_starts([self.mine, c], {}, [0, 30])[1], 30)
        # A part through a drone hovering for good: no wait clears it.
        self.assertEqual(traffic.mission_starts([c, self.mine], {9: [(0.0, 100.0, HOME_ALT + 30)]}, [0, 0]), 1)

    def test_timing_slack_grows_with_time(self):
        self.assertLess(traffic.slack_s(0), traffic.slack_s(300))


if __name__ == "__main__":
    unittest.main()
