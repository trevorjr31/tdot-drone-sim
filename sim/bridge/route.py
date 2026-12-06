"""
Planned routes, flown as PX4 missions.

The app plans a route (stops, detours round tall buildings, circles, hovers, how it
ends) and checks it against the City's building data; then it sends "flyRoute" with the
route as a list of points. The bridge uploads them to PX4 as one mission and starts it,
so PX4 flies the whole route itself: it carries on if the browser closes or the bridge's
link to it drops. The bridge reports which point PX4 is flying to ("route" in the
status), which the app turns back into its own steps for the panel.

A point (frontend/src/drone/routePlan.ts, missionItems, makes them):

  {"lat", "lon", "relAltM",       height above home
   "through"?: bool,              fly through without stopping (detour and circle points)
   "holdS"?: number,              hover there this long (a hover is its own point)
   "action"?: "takeoff"|"land"}   take off to relAltM (first point, from the ground) / land there (last point)

Kept apart from bridge.py so it can be tested without PX4 (route_test.py).
"""

import math

from mavsdk_grpc.mission import MissionItem

# PX4 holds a few hundred mission items; a route is at most 8 stops plus detours and circles.
MAX_ROUTE_POINTS = 300
MAX_HOLD_S = 600.0
# Lowest point height (above home), except a take-off's start and a landing.
ROUTE_MIN_ALT_M = 5.0
TAKEOFF_MIN_ALT_M = 2.0
# Points must be near the drone: a route is a few km at most (catches bad coordinates).
MAX_POINT_DISTANCE_M = 30_000.0
# Circle and detour points: PX4 counts one as reached this close, so it follows the
# circle instead of cutting across it (its default is 10 m, too loose for a 20 m circle).
THROUGH_ACCEPTANCE_M = 3.0

ACTIONS = {
    None: MissionItem.VehicleAction.NONE,
    "takeoff": MissionItem.VehicleAction.TAKEOFF,
    "land": MissionItem.VehicleAction.LAND,
}


def _distance_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    x = (lon2 - lon1) * 111_320 * math.cos(math.radians((lat1 + lat2) / 2))
    return math.hypot(x, (lat2 - lat1) * 110_574)


def _number(p: dict, key: str) -> float:
    v = p.get(key)
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise ValueError(f"Mission point {key} must be a number")
    return float(v)


def parse_points(points, drone: dict, ceiling_m: float) -> list[dict]:
    """
    The route's points, checked: within reach of the drone (`drone`: lat, lon, inAir),
    under the ceiling, a take-off only first and only from the ground (which then needs
    one), a landing only last. Raises ValueError saying what's wrong.
    """
    if not isinstance(points, list) or not points:
        raise ValueError("A mission needs points")
    if len(points) > MAX_ROUTE_POINTS:
        raise ValueError(f"That mission has too many points ({len(points)}, at most {MAX_ROUTE_POINTS})")
    out = []
    last = len(points) - 1
    for i, p in enumerate(points):
        if not isinstance(p, dict):
            raise ValueError("Bad mission point")
        lat, lon, alt = _number(p, "lat"), _number(p, "lon"), _number(p, "relAltM")
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            raise ValueError("Bad mission point")
        if _distance_m(drone["lat"], drone["lon"], lat, lon) > MAX_POINT_DISTANCE_M:
            raise ValueError("A mission point is too far from the drone")
        action = p.get("action")
        if action not in ACTIONS:
            raise ValueError(f"Unknown mission action: {action}")
        if action == "takeoff" and (i != 0 or drone["inAir"]):
            raise ValueError("A mission can only take off at its start, from the ground")
        if action == "land" and i != last:
            raise ValueError("A mission can only land at its end")
        hold = p.get("holdS")
        hold = None if hold is None else _number(p, "holdS")
        if hold is not None and not 0 < hold <= MAX_HOLD_S:
            raise ValueError(f"A hover must be up to {MAX_HOLD_S:.0f} s")
        if alt > ceiling_m + 0.5:
            raise ValueError(f"A mission point is above the {ceiling_m:.0f} m ceiling")
        low = TAKEOFF_MIN_ALT_M if action == "takeoff" else 0.0 if action == "land" else ROUTE_MIN_ALT_M
        out.append({
            "lat": lat,
            "lon": lon,
            "relAltM": max(low, min(ceiling_m, alt)),
            "through": p.get("through") is True,
            "holdS": hold,
            "action": action,
        })
    if not drone["inAir"] and out[0]["action"] != "takeoff":
        raise ValueError("Take off first: a mission from the ground starts with a take-off")
    return out


# A simulated drone's home (where "Add a drone" puts it): the ground there, metres above sea
# level. Toronto's ground is roughly 75-210 m.
HOME_MIN_ALT_M = 40.0
HOME_MAX_ALT_M = 300.0


def inside(ring: list[tuple[float, float]], lat: float, lon: float) -> bool:
    """Whether (lat, lon) is inside the polygon ring of (lat, lon) points (ray casting)."""
    hit = False
    for (lat1, lon1), (lat2, lon2) in zip(ring, ring[1:] + ring[:1]):
        if (lat1 > lat) != (lat2 > lat) and lon < lon1 + (lat - lat1) * (lon2 - lon1) / (lat2 - lat1):
            hit = not hit
    return hit


def parse_home(raw, fence: list[tuple[float, float]] | None) -> tuple[float, float, float]:
    """A home from the app ({"lat", "lon", "altM"}): checked, as (lat, lon, alt AMSL). Inside the fence, if known."""
    if not isinstance(raw, dict):
        raise ValueError("Pick where the drone starts")
    try:
        lat, lon, alt = _number(raw, "lat"), _number(raw, "lon"), _number(raw, "altM")
    except ValueError:
        raise ValueError("Pick where the drone starts") from None
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        raise ValueError("That home isn't a place on Earth")
    if not HOME_MIN_ALT_M <= alt <= HOME_MAX_ALT_M:
        raise ValueError(f"The ground there ({alt:.0f} m above sea level) doesn't look right: pick again")
    if fence and not inside(fence, lat, lon):
        raise ValueError("That's outside the City of Toronto (the geofence): pick a spot inside it")
    return round(lat, 7), round(lon, 7), round(alt, 1)


def mission_items(points: list[dict]) -> list[MissionItem]:
    """PX4 mission items for checked points, one each (so PX4's progress counts points)."""
    nan = math.nan
    return [
        MissionItem(
            p["lat"], p["lon"], p["relAltM"],
            nan,  # speed: PX4's cruise speed (MPC_XY_CRUISE, from the sim config)
            p["through"],
            nan, nan, MissionItem.CameraAction.NONE,
            nan if p["holdS"] is None else p["holdS"],
            nan,
            THROUGH_ACCEPTANCE_M if p["through"] else nan,
            nan,  # yaw: face the way it flies
            nan,
            ACTIONS[p["action"]],
        )
        for p in points
    ]
