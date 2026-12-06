"""
Keeping the drones apart: the maths, kept apart from the bridge so it can be tested without
PX4 (traffic_test.py). bridge.py uses it two ways:

In flight (conflicts, who_yields, keyboard_velocity): several times a second the bridge
projects every airborne drone ahead along its current velocity for LOOKAHEAD_S. Two drones
are in conflict if, within that time, they'd come closer than H_SEP_M sideways while also
closer than V_SEP_M in height. One of them gets out of the way: it stops and climbs
SIDESTEP_M (descends, near the ceiling), and once the other has passed (CLEAR_H_M off) it
carries on: back to where it was hovering, or on with its route. If they're about to meet
anyway (EMERGENCY_S), the other stops too. Keyboard flying is never moved by
the bridge: instead, the part of the pilot's velocity that closes on a nearby drone is taken
out, so they can fly round or away but not into it.

Before a route (route_timeline, route_conflict, earliest_start): the route is turned into
a timeline (where the drone should be, second by second, at the sim config's speeds) and
compared with every other drone: the rest of its route if it's flying one, else where it is.
Timing is never exact, so a point counts against the other drone's positions within a
window of seconds that grows the further ahead it is. A conflict names the drone and when;
earliest_start finds how long to wait before starting so that there's none.

Positions are local metres (east, north, up above sea level) from a reference point:
plenty accurate over the few km a route covers.
"""

import math

# In flight: closer than this sideways while closer than this in height counts as a conflict.
H_SEP_M = 15.0
V_SEP_M = 10.0
LOOKAHEAD_S = 6.0
LOOKAHEAD_STEP_S = 0.25
# A drone moving towards the other faster than this is "closing"; slower than HOVER_MS, hovering.
CLOSING_MS = 0.3
HOVER_MS = 1.0
# About to meet within this long: both stop, whoever was meant to give way.
EMERGENCY_S = 2.5
# Giving way ends once the other is this far off sideways (or SIDESTEP_M apart in height) and
# no conflict has been seen for CLEAR_S.
CLEAR_H_M = 2 * H_SEP_M
CLEAR_S = 3.0
# Getting out of the way: this far up (or down), so the other passes with V_SEP_M to spare.
SIDESTEP_M = V_SEP_M + 3.0
# Keyboard flying: drones nearer than this (sideways, and in height) limit the pilot's velocity.
KEYBOARD_GUARD_H_M = 2 * H_SEP_M
KEYBOARD_GUARD_V_M = 1.5 * V_SEP_M

# Before a route: timeline samples, and how far timing may drift (grows with time ahead).
TIMELINE_STEP_S = 1.0
TIMING_SLACK_S = 5.0
TIMING_SLACK_PER_S = 0.15
ARRIVE_S = 5.0  # settling at a stop (as the app's estimates)
THROUGH_SPEED_OF_CRUISE = 0.6
# earliest_start tries starts this far apart, up to this long a wait.
START_STEP_S = 10.0
MAX_START_WAIT_S = 600.0

M_PER_DEG_LAT = 110_574.0


class Frame:
    """Local metres from a reference point (lat, lon)."""

    def __init__(self, lat: float, lon: float) -> None:
        self.lat0, self.lon0 = lat, lon
        self.m_per_deg_lon = 111_320.0 * math.cos(math.radians(lat))

    def to_local(self, lat: float, lon: float, alt: float) -> tuple[float, float, float]:
        return ((lon - self.lon0) * self.m_per_deg_lon, (lat - self.lat0) * M_PER_DEG_LAT, alt)

    def to_lat_lon(self, x: float, y: float) -> tuple[float, float]:
        return (self.lat0 + y / M_PER_DEG_LAT, self.lon0 + x / self.m_per_deg_lon)


Vec = tuple[float, float, float]


def _sub(a: Vec, b: Vec) -> Vec:
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _apart(a: Vec, b: Vec) -> tuple[float, float]:
    """(sideways, height) distance."""
    return math.hypot(a[0] - b[0], a[1] - b[1]), abs(a[2] - b[2])


def too_close(a: Vec, b: Vec, h_sep: float = H_SEP_M, v_sep: float = V_SEP_M) -> bool:
    h, v = _apart(a, b)
    return h < h_sep and v < v_sep


# --- in flight ------------------------------------------------------------------


def time_to_conflict(p1: Vec, v1: Vec, p2: Vec, v2: Vec, horizon: float = LOOKAHEAD_S) -> float | None:
    """Seconds until two drones flying on as they are would be too close (0: already), or None."""
    steps = int(horizon / LOOKAHEAD_STEP_S)
    for i in range(steps + 1):
        t = i * LOOKAHEAD_STEP_S
        a = (p1[0] + v1[0] * t, p1[1] + v1[1] * t, p1[2] + v1[2] * t)
        b = (p2[0] + v2[0] * t, p2[1] + v2[1] * t, p2[2] + v2[2] * t)
        if too_close(a, b):
            return t
    return None


def closing_speed(p: Vec, v: Vec, other: Vec) -> float:
    """How fast a drone at p moving at v heads towards `other` (m/s; negative: away)."""
    d = _sub(other, p)
    n = math.sqrt(d[0] ** 2 + d[1] ** 2 + d[2] ** 2)
    if n < 1e-6:
        return 0.0
    return (v[0] * d[0] + v[1] * d[1] + v[2] * d[2]) / n


def has_passed(p: Vec, v: Vec, po: Vec, vo: Vec, stepped: bool) -> bool:
    """
    Whether the drone at p, which gave way to (or stopped for) the one at po, can carry on:
    the other is CLEAR_H_M away sideways and not getting closer. One that only stopped
    (stepped=False) can also go once the other is a step above or below it.
    """
    rel, w = _sub(po, p), _sub(vo, v)
    h = math.hypot(rel[0], rel[1])
    closing = h > 1e-6 and -(rel[0] * w[0] + rel[1] * w[1]) / h > CLOSING_MS
    if h >= CLEAR_H_M and not closing:
        return True
    return not stepped and abs(rel[2]) >= SIDESTEP_M - 1


def conflicts(drones: dict[int, tuple[Vec, Vec]], horizon: float = LOOKAHEAD_S) -> list[tuple[int, int, float]]:
    """Pairs (a, b, seconds until too close) among {id: (position, velocity)}, a < b, soonest first."""
    ids = sorted(drones)
    found = []
    for i, a in enumerate(ids):
        for b in ids[i + 1 :]:
            t = time_to_conflict(*drones[a], *drones[b], horizon)
            if t is not None:
                found.append((a, b, t))
    return sorted(found, key=lambda c: c[2])


def who_yields(a: int, pa: Vec, va: Vec, b: int, pb: Vec, vb: Vec) -> int:
    """
    Which of two conflicting drones gets out of the way. A hovering drone, if the other is
    moving: it isn't going anywhere, so it steps up and the other carries on along its way
    (passing over a hovering drone would mean leaving its route). Otherwise the only one
    closing on the other; if both are (or neither is), the one with the higher id (so the
    answer doesn't flip).
    """
    ha, hb = _speed(va) < HOVER_MS, _speed(vb) < HOVER_MS
    if ha != hb:
        return a if ha else b
    ca, cb = closing_speed(pa, va, pb) > CLOSING_MS, closing_speed(pb, vb, pa) > CLOSING_MS
    if ca != cb:
        return a if ca else b
    return max(a, b)


def _speed(v: Vec) -> float:
    return math.sqrt(v[0] ** 2 + v[1] ** 2 + v[2] ** 2)


def sidestep_alt(rel_alt_m: float, ceiling_m: float) -> float:
    """Height to move to (above home) to let another drone pass: up, unless that's over the ceiling."""
    up = rel_alt_m + SIDESTEP_M
    return up if up <= ceiling_m - 5 else max(5.0, rel_alt_m - SIDESTEP_M)


def keyboard_velocity(p: Vec, v: Vec, others: list[Vec]) -> Vec:
    """
    A keyboard pilot's velocity (east, north, up) with whatever closes on a nearby drone taken
    out: they can fly round it or away, not into it.
    """
    x, y, z = v
    for o in others:
        h, dz = _apart(p, o)
        if h > KEYBOARD_GUARD_H_M or dz > KEYBOARD_GUARD_V_M:
            continue
        if h > 1e-6:
            ux, uy = (o[0] - p[0]) / h, (o[1] - p[1]) / h
            towards = x * ux + y * uy
            if towards > 0:
                x, y = x - towards * ux, y - towards * uy
        if h < H_SEP_M and (o[2] - p[2]) * z > 0:  # right above/below it: no climbing or descending into it
            z = 0.0
    return (x, y, z)


# --- before a route ------------------------------------------------------------------


def route_timeline(frame: Frame, start: Vec, points: list[dict], home_alt: float, config: dict) -> list[Vec]:
    """
    Where a drone flying `points` (route.parse_points' form) from `start` should be, every
    TIMELINE_STEP_S from now, at the sim config's speeds (index i: i * TIMELINE_STEP_S).
    """
    cruise, climb, descend = config["cruiseMs"], config["climbMs"], config["descendMs"]
    takeoff, land = config["takeoffMs"], config["landMs"]
    # Key frames (time, position); positions in between are interpolated.
    keys: list[tuple[float, Vec]] = [(0.0, start)]
    t, pos = 0.0, start

    def go(to: Vec, h_speed: float, up: float, down: float, settle: float = 0.0) -> None:
        nonlocal t, pos
        h, dz = math.hypot(to[0] - pos[0], to[1] - pos[1]), to[2] - pos[2]
        dt = max(h / h_speed if h else 0.0, dz / up if dz > 0 else -dz / down if dz < 0 else 0.0)
        t += dt
        pos = to
        keys.append((t, pos))
        if settle and (h > 0.5 or abs(dz) > 0.5):  # already there (a hover's own point): no settling
            t += settle
            keys.append((t, pos))

    for p in points:
        x, y, _ = frame.to_local(p["lat"], p["lon"], 0.0)
        alt = home_alt + p["relAltM"]
        if p["action"] == "takeoff":
            go((pos[0], pos[1], alt), cruise, takeoff, descend)
        elif p["action"] == "land":
            go((x, y, pos[2]), cruise, climb, descend, ARRIVE_S)
            go((x, y, home_alt), cruise, climb, land)
        else:
            through = p["through"]
            go((x, y, alt), cruise * (THROUGH_SPEED_OF_CRUISE if through else 1.0), climb, descend, 0.0 if through else ARRIVE_S)
        if p.get("holdS"):
            t += p["holdS"]
            keys.append((t, pos))
    return _sample(keys)


def _sample(keys: list[tuple[float, Vec]]) -> list[Vec]:
    out: list[Vec] = []
    end = keys[-1][0]
    k = 0
    n = int(math.ceil(end / TIMELINE_STEP_S - 1e-9)) + 1
    for i in range(n):
        t = min(i * TIMELINE_STEP_S, end)
        while k < len(keys) - 2 and keys[k + 1][0] < t:
            k += 1
        (t0, a), (t1, b) = keys[k], keys[min(k + 1, len(keys) - 1)]
        f = 0.0 if t1 <= t0 else max(0.0, min(1.0, (t - t0) / (t1 - t0)))
        out.append((a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f))
    return out


def slack_s(t: float) -> float:
    return TIMING_SLACK_S + TIMING_SLACK_PER_S * t


def _grid(timeline: list[Vec]) -> dict[tuple[int, int], list[tuple[int, Vec]]]:
    """Timeline samples by H_SEP_M grid cell, so only nearby ones need comparing."""
    cells: dict[tuple[int, int], list[tuple[int, Vec]]] = {}
    for j, q in enumerate(timeline):
        cells.setdefault((math.floor(q[0] / H_SEP_M), math.floor(q[1] / H_SEP_M)), []).append((j, q))
    return cells


def route_conflict(timeline: list[Vec], others: dict[int, list[Vec]], delay_s: float = 0.0) -> tuple[int, float] | None:
    """
    The first (drone id, seconds from now) where a route's timeline, started after `delay_s`
    (hovering at its start meanwhile), comes too close to another drone's: theirs is a timeline
    too, and once it ends that drone stays at its last position. None if it's clear.
    """
    step = TIMELINE_STEP_S
    shift = int(round(delay_s / step))
    mine = [timeline[0]] * shift + timeline
    grids = {oid: (_grid(theirs), len(theirs) - 1) for oid, theirs in others.items()}
    for i, p in enumerate(mine):
        window = int(math.ceil(slack_s(i * step) / step))
        cx, cy = math.floor(p[0] / H_SEP_M), math.floor(p[1] / H_SEP_M)
        for oid, (cells, last) in grids.items():
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    for j, q in cells.get((cx + dx, cy + dy), ()):
                        # Its last sample stands for every moment after it.
                        near = i - window <= j <= i + window or (j == last and i > last)
                        if near and too_close(p, q):
                            return oid, i * step
    return None


def waiting(timeline: list[Vec], wait_s: float) -> list[Vec]:
    """A timeline started `wait_s` later: at its start (on the ground) until then."""
    return [timeline[0]] * int(round(wait_s / TIMELINE_STEP_S)) + timeline


def mission_starts(timelines: list[list[Vec]], others: dict[int, list[Vec]], offsets: list[float]) -> list[float] | int:
    """
    A multi-drone mission's parts, in order: when each can start (seconds from now, at least its
    own offset) without meeting the other drones or the parts before it. Returns the index of
    the first part no wait clears instead.
    """
    starts: list[float] = []
    for i, tl in enumerate(timelines):
        seen = dict(others)
        for j, s in enumerate(starts):
            seen[-1 - j] = waiting(timelines[j], s)
        start = offsets[i] if route_conflict(tl, seen, offsets[i]) is None else earliest_start(tl, seen, offsets[i])
        if start is None:
            return i
        starts.append(start)
    return starts


def earliest_start(timeline: list[Vec], others: dict[int, list[Vec]], at_least_s: float = 0.0) -> float | None:
    """
    The shortest wait (seconds, a multiple of START_STEP_S, from `at_least_s` up) after which
    the route is clear, or None.
    """
    wait = max(START_STEP_S, math.ceil(at_least_s / START_STEP_S) * START_STEP_S)
    while wait <= MAX_START_WAIT_S:
        if route_conflict(timeline, others, wait) is None:
            return wait
        wait += START_STEP_S
    return None
