"""
A route's plan, as the app planned it: its stops (with their labels, hovers and circles),
how it ends, the height it was planned at, and the words it was described in, if any.
The history keeps it with each run, and a template is a named plan.

It's the plan rather than PX4's mission points because the mission depends on where the
drone started (its take-off, each leg's height over the buildings between): to fly it
again, maybe on another drone, the app plans it afresh from that drone (routePlan.ts).

The app sends it with "flyRoute" ("plan") and "saveTemplate"; clean_plan keeps the known
fields and checks them, so the database never holds anything else.

A multi-drone mission (kind "multi", saved and scheduled) is 2 or 3 parts, each a plan for one
drone and how long after the start that drone sets off ("offsetS"). Which drone flies each
part is chosen when it's flown or scheduled.
"""

import json
import math

KINDS = ("route", "return")  # a planned route, or the Return button's flight home
ENDINGS = ("hover", "land", "return")
MAX_PARTS = 3
MAX_OFFSET_S = 600.0
SOURCES = ("saved", "history")  # a plan flown again: loaded from a saved mission, or the history
MAX_STOPS = 400  # stops plus hidden detour and circle points
MAX_LABEL_CHARS = 200
MAX_TEXT_CHARS = 600
MAX_PLAN_BYTES = 64_000


class PlanError(ValueError):
    pass


def _num(v, lo: float, hi: float) -> float | None:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or not lo <= v <= hi:
        return None
    return float(v)


def _text(v, limit: int) -> str | None:
    return v.strip()[:limit] if isinstance(v, str) and v.strip() else None


def _stop(raw) -> dict:
    if not isinstance(raw, dict):
        raise PlanError("Bad stop in the plan")
    lat, lon = _num(raw.get("lat"), -90, 90), _num(raw.get("lon"), -180, 180)
    if lat is None or lon is None:
        raise PlanError("Bad stop in the plan")
    stop = {"lat": lat, "lon": lon, "label": _text(raw.get("label"), MAX_LABEL_CHARS) or "Stop"}
    if raw.get("via") is True:
        stop["via"] = True
    if raw.get("circle") is True:
        stop["circle"] = True
    if (hover := _num(raw.get("hoverS"), 0.1, 3600)) is not None:
        stop["hoverS"] = hover
    b = raw.get("building")
    if isinstance(b, dict) and (h := _num(b.get("heightM"), 0, 1000)) is not None:
        stop["building"] = {"heightM": h}
    o = raw.get("orbit")
    if isinstance(o, dict):
        olat, olon = _num(o.get("lat"), -90, 90), _num(o.get("lon"), -180, 180)
        radius, laps = _num(o.get("radiusM"), 1, 10_000), _num(o.get("laps"), 1, 20)
        if None not in (olat, olon, radius, laps):
            stop["orbit"] = {"lat": olat, "lon": olon, "radiusM": radius, "laps": int(laps), "clockwise": o.get("clockwise") is not False}
    return stop


def clean_plan(raw) -> dict:
    """The plan with only its known fields, checked. Raises PlanError."""
    if not isinstance(raw, dict):
        raise PlanError("A plan is needed")
    if raw.get("kind") == "multi":
        return clean_multi(raw)
    stops = raw.get("stops")
    if not isinstance(stops, list) or len(stops) > MAX_STOPS:
        raise PlanError("Bad stops in the plan")
    plan = {
        "kind": raw.get("kind") if raw.get("kind") in KINDS else "route",
        "stops": [_stop(s) for s in stops],
        "ending": raw.get("ending") if raw.get("ending") in ENDINGS else "hover",
        "altM": _num(raw.get("altM"), 0, 1000),
        "text": _text(raw.get("text"), MAX_TEXT_CHARS),
    }
    # Where it was loaded from to fly again, if it was: a saved mission or the history.
    src = raw.get("source")
    if isinstance(src, dict) and src.get("kind") in SOURCES:
        plan["source"] = {"kind": src["kind"], "name": _text(src.get("name"), MAX_LABEL_CHARS)}
    if plan["kind"] == "route" and not any(not s.get("via") and not s.get("circle") for s in plan["stops"]):
        raise PlanError("A plan needs a stop")
    if len(json.dumps(plan)) > MAX_PLAN_BYTES:
        raise PlanError("That plan is too big")
    return plan


def clean_multi(raw: dict) -> dict:
    """A multi-drone mission's plan: its parts (each a route plan and a start offset), checked."""
    parts = raw.get("parts")
    if not isinstance(parts, list) or not 2 <= len(parts) <= MAX_PARTS:
        raise PlanError(f"A multi-drone mission has 2 to {MAX_PARTS} parts")
    out = []
    for p in parts:
        if not isinstance(p, dict) or not isinstance(p.get("plan"), dict) or p["plan"].get("kind") == "multi":
            raise PlanError("Bad part in the mission")
        plan = clean_plan(p["plan"])
        if plan["kind"] != "route":
            raise PlanError("Each part of a mission must be a planned mission")
        plan.pop("source", None)
        out.append({"plan": plan, "offsetS": _num(p.get("offsetS"), 0, MAX_OFFSET_S) or 0.0})
    plan = {"kind": "multi", "parts": out, "text": _text(raw.get("text"), MAX_TEXT_CHARS)}
    if len(json.dumps(plan)) > MAX_PLAN_BYTES:
        raise PlanError("That plan is too big")
    return plan


def clean_group(raw) -> dict | None:
    """flyRoute's "group": which multi-drone mission a route is part of, {"id", "name", "size", "part"}."""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise PlanError("Bad mission group")
    gid, size, part = _text(raw.get("id"), 64), raw.get("size"), raw.get("part")
    if not gid or isinstance(size, bool) or not isinstance(size, int) or not 2 <= size <= MAX_PARTS:
        raise PlanError("Bad mission group")
    if isinstance(part, bool) or not isinstance(part, int) or not 0 <= part < size:
        raise PlanError("Bad mission group")
    return {"id": gid, "name": _text(raw.get("name"), 60), "size": size, "part": part}


def plan_from_points(points: list[dict]) -> dict:
    """
    A plan for a route sent without one (an older app, the tests): its stopping points,
    without the take-off (where the drone already was) or detours, and with a hover (its
    own point at the same spot) folded into the stop before it.
    """
    stops: list[dict] = []
    for p in points:
        if p.get("through") or p.get("action") == "takeoff":
            continue
        hold = p.get("holdS")
        if stops and stops[-1]["lat"] == p["lat"] and stops[-1]["lon"] == p["lon"]:
            if hold:
                stops[-1]["hoverS"] = hold
            continue
        stop = {"lat": p["lat"], "lon": p["lon"], "label": f"Point {len(stops) + 1}"}
        if hold:
            stop["hoverS"] = hold
        stops.append(stop)
    ending = "land" if points and points[-1].get("action") == "land" else "hover"
    return {"kind": "route", "stops": stops, "ending": ending, "altM": None, "text": None}


def stop_names(plan: dict) -> list[str]:
    """The stops the pilot chose (not detour or circle points), for log lines."""
    if plan.get("kind") == "multi":
        return [" + ".join(stop_names(p["plan"])) for p in plan["parts"]]
    return [s["label"] for s in plan.get("stops", []) if not s.get("via") and not s.get("circle")]
