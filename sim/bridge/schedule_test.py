"""
Tests for schedule.py: when runs happen (Toronto time, through the clock changes) and the
checks before each one.

  docker run --rm --entrypoint python tdot/px4-bridge:dev -m unittest schedule_test -v
"""

import datetime as dt
import unittest

import schedule
from schedule import TZ


def ts(y, mo, d, h, mi):
    return dt.datetime(y, mo, d, h, mi, tzinfo=TZ).timestamp()


def local(t):
    return dt.datetime.fromtimestamp(t, TZ)


class SpecTest(unittest.TestCase):
    def test_clean(self):
        self.assertEqual(schedule.clean_spec({"at": "09:30", "days": [4, 0, 0], "x": 1}), {"at": "09:30", "days": [0, 4]})
        self.assertEqual(schedule.clean_spec({"at": "23:59", "date": "2026-12-24"}), {"at": "23:59", "date": "2026-12-24"})
        for bad in (None, {}, {"at": "9:30", "days": [0]}, {"at": "24:00", "days": [0]}, {"at": "09:30"}, {"at": "09:30", "days": []},
                    {"at": "09:30", "days": [7]}, {"at": "09:30", "days": [True]}, {"at": "09:30", "date": "2026-13-01"}):
            with self.assertRaises(schedule.ScheduleError, msg=bad):
                schedule.clean_spec(bad)

    def test_describe(self):
        self.assertEqual(schedule.describe({"at": "07:00", "days": list(range(7))}), "every day at 07:00")
        self.assertEqual(schedule.describe({"at": "07:00", "days": [0, 1, 2, 3, 4]}), "weekdays at 07:00")
        self.assertEqual(schedule.describe({"at": "18:00", "days": [0, 2]}), "Mon, Wed at 18:00")
        self.assertEqual(schedule.describe({"at": "09:30", "date": "2026-12-24"}), "Dec 24 at 09:30")


class NextTest(unittest.TestCase):
    def test_once(self):
        spec = {"at": "09:30", "date": "2026-12-24"}
        self.assertEqual(schedule.next_after(spec, ts(2026, 12, 24, 9, 0)), ts(2026, 12, 24, 9, 30))
        self.assertIsNone(schedule.next_after(spec, ts(2026, 12, 24, 9, 30)))  # strictly after

    def test_repeats_on_chosen_days(self):
        weekdays = {"at": "08:00", "days": [0, 1, 2, 3, 4]}
        # Friday 2026-12-04 after 08:00 → Monday 2026-12-07.
        self.assertEqual(schedule.next_after(weekdays, ts(2026, 12, 4, 8, 0)), ts(2026, 12, 7, 8, 0))
        self.assertEqual(schedule.next_after(weekdays, ts(2026, 12, 4, 7, 59)), ts(2026, 12, 4, 8, 0))
        sunday = {"at": "10:00", "days": [6]}
        self.assertEqual(local(schedule.next_after(sunday, ts(2026, 12, 6, 10, 0))).date(), dt.date(2026, 12, 13))

    def test_clock_changes_keep_the_wall_time(self):
        daily = {"at": "09:00", "days": list(range(7))}
        # Spring forward on 2027-03-14: still 09:00 on the clock, 23 h later.
        a = schedule.next_after(daily, ts(2027, 3, 13, 9, 0) - 1)
        b = schedule.next_after(daily, a)
        self.assertEqual((local(b).hour, local(b).minute, b - a), (9, 0, 23 * 3600))
        # A time the change skips runs an hour later on the clock.
        skipped = schedule.next_after({"at": "02:30", "days": [6]}, ts(2027, 3, 13, 12, 0))
        self.assertEqual(local(skipped).strftime("%H:%M"), "03:30")


READY = {
    "px4": True, "resetting": False, "inAir": False, "armed": False, "busy": None, "controller": None,
    "at": (43.65255, -79.3833), "start": (43.65257, -79.3833), "battery": 0.9, "batteryNeeded": 0.4,
}


class PreflightTest(unittest.TestCase):
    def test_ready(self):
        self.assertIsNone(schedule.preflight(READY))

    def test_reasons(self):
        cases = [
            ({"px4": False}, "PX4"),
            ({"resetting": True}, "reset"),
            ({"inAir": True}, "flying"),
            ({"busy": "a route was flying"}, "a route was flying"),
            ({"controller": "bob"}, "bob had control"),
            ({"at": (43.6530, -79.3833)}, "wasn't where the mission starts (48 m away)"),
            ({"battery": 0.35}, "not enough battery (35%, it needs 40%)"),
        ]
        for change, why in cases:
            self.assertIn(why, schedule.preflight({**READY, **change}), change)


if __name__ == "__main__":
    unittest.main()
