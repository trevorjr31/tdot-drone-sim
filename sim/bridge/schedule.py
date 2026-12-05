"""
Scheduled routes: a route flown at a set time, once or on chosen days of the week.

A schedule keeps the route's plan (plans.py, for the history) and its mission points, as the
app worked them out from where the drone was on the ground when it was scheduled: the
bridge has no building data to plan a route with, so it flies the points it was given. Before
each run it checks the drone is ready: PX4 up, on the ground where the route starts, not
flying anything else, nobody else at the controls, and enough battery for the route and the
way home (the app's estimate). A run it can't start goes in the history as skipped, with why.
A pilot can also fly one now ("runSchedule"), with the same checks.

Times are wall-clock times in SCHEDULE_TZ (Toronto by default), so "every day at 09:00" stays
at 09:00 through the clock changes. A spec is {"at": "HH:MM", "date": "YYYY-MM-DD"} (once) or
{"at": "HH:MM", "days": [0..6]} (repeats; 0 is Monday).
"""

import datetime as dt
import math
import os
import re
from zoneinfo import ZoneInfo

TZ_NAME = os.environ.get("SCHEDULE_TZ", "America/Toronto")
TZ = ZoneInfo(TZ_NAME)
# A run the bridge missed by more than this (it wasn't running) is skipped, not flown late.
MISSED_AFTER_S = 5 * 60
# The drone must be on the ground within this of the route's start (where it was scheduled from).
START_RADIUS_M = 10.0
MAX_NAME_CHARS = 60
MAX_SCHEDULES = 100

_AT_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
DAY_NAMES = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")


class ScheduleError(ValueError):
    pass


def clean_spec(raw) -> dict:
    """The spec with only its known fields, checked. Raises ScheduleError."""
    if not isinstance(raw, dict):
        raise ScheduleError("Choose when to fly it")
    at = raw.get("at")
    if not isinstance(at, str) or not _AT_RE.match(at):
        raise ScheduleError("Give a time, like 09:30")
    if raw.get("date") is not None:
        try:
            date = dt.date.fromisoformat(str(raw["date"]))
        except ValueError:
            raise ScheduleError("Give a date, like 2026-12-24") from None
        return {"at": at, "date": date.isoformat()}
    days = raw.get("days")
    if not isinstance(days, list) or not days or not all(isinstance(d, int) and not isinstance(d, bool) and 0 <= d <= 6 for d in days):
        raise ScheduleError("Choose a date, or the days to repeat on")
    return {"at": at, "days": sorted(set(days))}


def _local(day: dt.date, at: str) -> dt.datetime:
    h, m = (int(x) for x in at.split(":"))
    # A time skipped by the spring clock change (02:30) runs at the same offset as before it, an
    # hour later on the clock; a repeated one (autumn) runs the first time.
    return dt.datetime.combine(day, dt.time(h, m), TZ)


def next_after(spec: dict, after: float) -> float | None:
    """The first run strictly after `after` (seconds since the epoch), or None (a one-off that's past)."""
    if "date" in spec:
        t = _local(dt.date.fromisoformat(spec["date"]), spec["at"]).timestamp()
        return t if t > after else None
    day = dt.datetime.fromtimestamp(after, TZ).date()
    for k in range(8):
        d = day + dt.timedelta(days=k)
        if d.weekday() in spec["days"]:
            t = _local(d, spec["at"]).timestamp()
            if t > after:
                return t
    return None  # unreachable with at least one day


def describe(spec: dict) -> str:
    """"Dec 24 at 09:30", "every day at 07:00", "Mon, Wed at 18:00" (for log lines)."""
    if "date" in spec:
        return f"{dt.date.fromisoformat(spec['date']):%b %d} at {spec['at']}"
    days = spec["days"]
    when = "every day" if len(days) == 7 else "weekdays" if days == [0, 1, 2, 3, 4] else ", ".join(DAY_NAMES[d] for d in days)
    return f"{when} at {spec['at']}"


def clock(t: float) -> str:
    """"09:30", in SCHEDULE_TZ."""
    return dt.datetime.fromtimestamp(t, TZ).strftime("%H:%M")


def distance_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    return math.hypot((lon2 - lon1) * 111_320 * math.cos(math.radians((lat1 + lat2) / 2)), (lat2 - lat1) * 110_574)


def preflight(d: dict) -> str | None:
    """
    Why a scheduled route can't start now (None: it can), from the drone's state:
    px4 (connected, with a position), resetting, inAir, armed, busy (a route flying or waiting,
    keyboard flying), controller (who else has control, or None), at (lat, lon), start
    (lat, lon), battery and batteryNeeded (0–1).
    """
    if not d["px4"]:
        return "PX4 wasn't connected"
    if d["resetting"]:
        return "the drone was being reset"
    if d["inAir"] or d["armed"]:
        return "the drone was already flying"
    if d["busy"]:
        return d["busy"]
    if d["controller"]:
        return f"{d['controller']} had control of it"
    away = distance_m(*d["at"], *d["start"])
    if away > START_RADIUS_M:
        return f"the drone wasn't where the mission starts ({away:.0f} m away)"
    if d["battery"] < d["batteryNeeded"]:
        return f"not enough battery ({d['battery']:.0%}, it needs {d['batteryNeeded']:.0%})"
    return None
