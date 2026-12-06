"""
Demo data for a new database: saved missions around downtown Toronto and a month of flight
history. Run it inside the bridge container:

  docker compose exec bridge python seed.py                add it (once: running it again adds nothing)
  docker compose exec bridge python seed.py --user NAME    under another pilot's name (default: the first pilot)
  docker compose exec bridge python seed.py --remove       take it out again

Missions: stops at parks within about 1 km of the drones' home (Nathan Phillips Square),
where every landing spot is at least 15 m from any building (checked against the City's 3D
massing data). When one is flown, the app plans each leg over the buildings in between, as
for any mission.

History: about 45 flights over the last 30 days, mostly those missions: most done, some
stopped by the pilot, a few two- and three-drone missions, and a daily "schedule" with a few
skipped mornings (named only: no real schedule is made, so nothing flies by itself).

What it added is kept in the "demoSeed" setting, so --remove takes out exactly that and
leaves everything made since. A saved mission changed since is left alone.
"""

import argparse
import json
import math
import random
import sys
import time
import uuid

import plans
from store import Store, StoreError

SETTING = "demoSeed"
HOME = (43.65255, -79.38330)  # the drones' home: Nathan Phillips Square (docker-compose.yml)
CRUISE_MS = 5.0  # the sim's default cruise speed (bridge.py "cruiseMs")
DETOUR = 1.25  # legs go round and over buildings: a bit longer than straight lines

# Park centres (OpenStreetMap, places.json), with their clearance from the nearest building
# (the app lands only 10 m or more from one). All within about 1 km of home: the sim's battery
# lasts 20 minutes, and the app won't take off unless the drone can get home after the last
# stop with 15% left, flying over or round the towers in between.
PARKS = {
    "Trinity Square": (43.65440, -79.38209),  # 21 m
    "TMU Square": (43.65754, -79.37974),  # 18 m
    "Courthouse Square": (43.65047, -79.37546),  # 23 m
    "Grange Park": (43.65222, -79.39224),  # 41 m
    "Arena Gardens": (43.65585, -79.37555),  # 21 m
    "College Park": (43.65957, -79.38384),  # 32 m
    "Martonmere Gardens": (43.65903, -79.38720),  # 36 m
    "St. James Park": (43.65077, -79.37340),  # 41 m
    "Berczy Park": (43.64798, -79.37517),  # 32 m
    "McCaul-Orde Parkette": (43.65783, -79.39259),  # 34 m
}

# (name, stops: park or (park, hover s), ending, height m). Each checked in the app's planner
# from the drones' homes: it takes off with 15% or more to spare.
MISSIONS = [
    ("Grange Park hop", ["Grange Park"], "land", 60),
    ("Trinity Square and back", [("Trinity Square", 30)], "return", 50),
    ("Campus loop", [("TMU Square", 20), ("College Park", 20)], "return", 60),
    ("St. James Park run", [("Courthouse Square", 15), "St. James Park"], "land", 60),
    ("Berczy Park drop", ["Berczy Park"], "land", 60),
    ("College Park drop", ["College Park"], "land", 60),
    ("Arena Gardens loop", [("Arena Gardens", 20), ("TMU Square", 20)], "return", 60),
    ("Martonmere Gardens drop", ["Martonmere Gardens"], "land", 60),
]
# (name, parts: (stops, ending, height m, offset s)), a part per drone.
MULTI = [
    ("East and west pair", [(["Grange Park"], "land", 60, 0), (["St. James Park"], "land", 60, 0)]),
    ("North side pair", [(["College Park"], "land", 60, 0), (["Martonmere Gardens"], "land", 60, 20)]),
    ("Trinity and Berczy pair", [([("Trinity Square", 20)], "return", 50, 0), (["Berczy Park"], "land", 60, 30)]),
    ("Three parks", [(["Grange Park"], "land", 60, 0), (["College Park"], "land", 60, 0), (["Berczy Park"], "land", 60, 0)]),
    ("Campus spread", [(["McCaul-Orde Parkette"], "land", 60, 0), (["TMU Square"], "land", 60, 15), (["Arena Gardens"], "land", 60, 30)]),
]
# A daily morning flight, as if scheduled, and why some mornings it couldn't go.
SCHEDULE = ("Morning campus patrol", "Campus loop")
SKIP_REASONS = [
    "not enough battery (31%, it needs 45%)",
    "the drone wasn't where the mission starts (240 m away)",
    "PX4 wasn't connected",
]
STOPPED = ["landed by the pilot", "sent home by the pilot", "the pilot took over"]


def route_plan(stops, ending: str, alt_m: float, source: str | None = None) -> dict:
    out = []
    for s in stops:
        name, hover = (s, None) if isinstance(s, str) else s
        lat, lon = PARKS[name]
        stop = {"lat": lat, "lon": lon, "label": name}
        if hover:
            stop["hoverS"] = float(hover)
        out.append(stop)
    plan = {"kind": "route", "stops": out, "ending": ending, "altM": float(alt_m), "text": None}
    if source:
        plan["source"] = {"kind": "saved", "name": source}
    return plans.clean_plan(plan)


def multi_plan(parts) -> dict:
    return plans.clean_plan({
        "kind": "multi",
        "parts": [{"plan": route_plan(stops, ending, alt), "offsetS": float(offset)} for stops, ending, alt, offset in parts],
        "text": None,
    })


def missions() -> list[tuple[str, dict]]:
    """Every saved mission: (name, plan)."""
    return [(n, route_plan(stops, ending, alt)) for n, stops, ending, alt in MISSIONS] + [(n, multi_plan(p)) for n, p in MULTI]


def metres(a, b) -> float:
    (lat1, lon1), (lat2, lon2) = a, b
    x = (lon2 - lon1) * 111_320 * math.cos(math.radians((lat1 + lat2) / 2))
    return math.hypot(x, (lat2 - lat1) * 110_574)


def flight(plan: dict) -> tuple[float, float]:
    """A route plan flown from home, timed as the app's planner does: (distance m, time s).
    Legs at 80% of the cruise speed (speeding up and slowing down), 5 s settling at each
    stop, the climb to the height and the descent at the end at 1.5 m/s."""
    points = [HOME, *[(s["lat"], s["lon"]) for s in plan["stops"]]]
    if plan["ending"] == "return":
        points.append(HOME)
    distance = sum(metres(a, b) for a, b in zip(points, points[1:])) * DETOUR
    hover = sum(s.get("hoverS", 0) for s in plan["stops"])
    up_down = 2 * plan["altM"] / 1.5 + 10
    return distance, distance / (0.8 * CRUISE_MS) + hover + 5 * len(plan["stops"]) + up_down


def battery_used(distance: float, seconds: float) -> float:
    """What the flight takes of a 20-minute battery (the sim's), at about hovering's drain."""
    return seconds / 1200 * 0.97


def history(rng: random.Random, now: float, users: list[str]) -> list[dict]:
    """About 45 runs over the 30 days before now, oldest first: rows for the runs table."""
    rows = []
    day0 = now - 30 * 86400
    singles = [n for n, *_ in MISSIONS]
    weights = [6, 4, 5, 4, 3, 3, 3, 2]

    def add(drone: int, user: str, plan: dict, start: float, result: str, note: str | None, fraction: float = 1.0, **extra):
        start = float(int(start))  # whole seconds: the store rounds startedAt but truncates endedAt
        distance, seconds = flight(plan)
        distance, seconds = distance * fraction, round(seconds * fraction)
        b0 = round(rng.uniform(0.86, 1.0), 2)
        b1 = b0 if result == "skipped" else round(max(0.12, b0 - battery_used(distance, seconds)), 2)
        rows.append({
            "drone_id": drone, "drone_name": f"Drone {drone}", "user": user, "kind": "route", "plan": plan,
            "started_at": start, "ended_at": start if result == "skipped" else start + seconds, "result": result, "note": note,
            "distance_m": 0.0 if result == "skipped" else round(distance, 1), "battery_start": b0, "battery_end": b1, **extra,
        })

    for day in range(30):
        base = day0 + day * 86400
        # The morning schedule on weekdays, 9:00 Toronto time (14:00 UTC in winter).
        if (time.gmtime(base).tm_wday < 5) and rng.random() < 0.6:
            start = base - base % 86400 + 14 * 3600 + rng.uniform(0, 5)
            name, mission = SCHEDULE
            plan = route_plan(*_mission_args(mission))
            if rng.random() < 0.2:
                add(1, users[0], plan, start, "skipped", rng.choice(SKIP_REASONS), schedule_name=name)
            else:
                add(1, users[0], plan, start, "done", None, schedule_name=name)
        # Flights by hand through the day.
        for _ in range(rng.choice([0, 0, 1, 1, 1, 2])):
            start = base - base % 86400 + rng.uniform(15, 23) * 3600
            name = rng.choices(singles, weights)[0]
            plan = route_plan(*_mission_args(name), source=name if rng.random() < 0.7 else None)
            drone = rng.choices([1, 2, 3], [5, 3, 2])[0]
            roll = rng.random()
            if roll < 0.1:
                add(drone, rng.choice(users), plan, start, "stopped", rng.choice(STOPPED), rng.uniform(0.3, 0.8))
            elif roll < 0.12:
                add(drone, rng.choice(users), plan, start, "interrupted", "the bridge restarted", rng.uniform(0.2, 0.6))
            else:
                add(drone, rng.choice(users), plan, start, "done", None)
        # Now and then, a multi-drone mission.
        if day % 6 == 4:
            name, parts = MULTI[(day // 6) % len(MULTI)]
            start = base - base % 86400 + rng.uniform(16, 21) * 3600
            group = f"seed-{uuid.UUID(int=rng.getrandbits(128)).hex[:12]}"
            user = rng.choice(users)
            for part, (stops, ending, alt, offset) in enumerate(parts):
                add(part + 1, user, route_plan(stops, ending, alt), start + offset, "done", None,
                    group_id=group, group_name=name, group_size=len(parts), group_part=part)
    return [r for r in rows if r["started_at"] < now - 600]


def _mission_args(name: str):
    _, stops, ending, alt = next(m for m in MISSIONS if m[0] == name)
    return stops, ending, alt


def seed(store: Store, user: str, now: float | None = None, rng_seed: int = 31) -> tuple[int, int]:
    """Adds the demo data, unless it's there already. Returns (missions added, runs added)."""
    if store.setting(SETTING):
        return 0, 0
    now = time.time() if now is None else now
    rng = random.Random(rng_seed)
    added_templates = []
    for name, plan in missions():
        try:
            t = store.save_template(name, plan, user)
        except StoreError:  # a mission by that name already: leave it
            continue
        added_templates.append({"id": t["id"], "updatedAt": t["updatedAt"]})
    rows = history(rng, now, [user])
    ids = []
    store.db.execute("BEGIN")
    try:
        for r in rows:
            cols = {**r, "plan": json.dumps(r["plan"])}
            names = ", ".join(cols)
            ids.append(store.db.execute(f"INSERT INTO runs ({names}) VALUES ({', '.join('?' * len(cols))})", list(cols.values())).lastrowid)
        store.set_setting(SETTING, {"templates": added_templates, "runs": ids, "at": now, "user": user})
        store.db.execute("COMMIT")
    except Exception:
        store.db.execute("ROLLBACK")
        raise
    return len(added_templates), len(ids)


def remove(store: Store) -> tuple[int, int]:
    """Takes the demo data out again. Returns (missions removed, runs removed)."""
    seeded = store.setting(SETTING)
    if not seeded:
        return 0, 0
    store.db.execute("BEGIN")
    try:
        runs = 0
        for i in range(0, len(seeded["runs"]), 500):
            chunk = seeded["runs"][i : i + 500]
            runs += store.db.execute(f"DELETE FROM runs WHERE id IN ({','.join('?' * len(chunk))})", chunk).rowcount
        templates = 0
        for t in seeded["templates"]:
            templates += store.db.execute(
                "DELETE FROM templates WHERE id = ? AND CAST(updated_at * 1000 AS INTEGER) = ?", (t["id"], t["updatedAt"])
            ).rowcount
        store.db.execute("DELETE FROM settings WHERE key = ?", (SETTING,))
        store.db.execute("COMMIT")
    except Exception:
        store.db.execute("ROLLBACK")
        raise
    return templates, runs


def first_pilot(store: Store) -> str | None:
    r = store.db.execute("SELECT name FROM users WHERE role = 'pilot' ORDER BY created_at, id LIMIT 1").fetchone()
    return r["name"] if r else None


def main() -> int:
    ap = argparse.ArgumentParser(description="Add (or remove) demo missions and flight history.")
    ap.add_argument("--user", help="whose name the missions and flights go under (default: the first pilot)")
    ap.add_argument("--remove", action="store_true", help="take the demo data out again")
    args = ap.parse_args()
    store = Store()
    if args.remove:
        t, r = remove(store)
        print(f"Removed {t} saved missions and {r} flights." if t or r else "No demo data to remove.")
        return 0
    user = args.user or first_pilot(store)
    if not user:
        print("Add a pilot first: python users.py add NAME --role pilot", file=sys.stderr)
        return 1
    if store.setting(SETTING):
        print("The demo data is there already (python seed.py --remove takes it out).")
        return 0
    t, r = seed(store, user)
    print(f"Added {t} saved missions and {r} flights, as {user}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
