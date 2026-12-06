"""
End-to-end test of PX4 + bridge, over the same WebSocket protocol the browser uses:
log in (nothing before logging in, a wrong password, a viewer can't fly, logging back in
with the session token), check every configured drone reports (each at its own home), take
control of one (nothing before that), check the City of Toronto geofence is loaded, fly a planned route as a PX4 mission (take
off, a stop, a hover, a pause, a circle point, land; then find it in the history and save,
replace and delete it as a saved route), schedule a route and fly it now (skipped with
too little battery, then flown; both in the history), "land" on a roof (simulated: it holds
just above it, reported as on the roof, until Land), take off, fly forward with keyboard-style
velocity messages, let go (hover, then PX4 Hold), fly to a point, climb into the 120 m
ceiling (PX4 must switch to Return), crash (motors cut: it must fall and disarm), and
reset (PX4 restarts: back on the ground at home, geofence uploaded again). Drones can be
turned off and on ("Add a drone"; the one tested is turned on for the test, and back off
after if it was off), and a multi-drone mission is checked, scheduled, and skipped (in the
history as one mission) when one of its drones is off.

It logs in as two test users; add them first (the password is the one below):

    printf 'e2e-password\n' | docker compose exec -T bridge python users.py add e2e-pilot --password-stdin
    printf 'e2e-password\n' | docker compose exec -T bridge python users.py add e2e-viewer --role viewer --password-stdin

    docker run --rm --network container:tdot-bridge -v "$PWD/sim/tools:/tools:ro" \
      python:3.12-slim sh -c "pip install -q -r /tools/requirements.txt && python /tools/bridge_test.py"
"""

import asyncio
import json
import math
import os
import sys
import uuid

from websockets.asyncio.client import connect

BRIDGE_URL = os.environ.get("BRIDGE_URL", "ws://127.0.0.1:8765")
TAKEOFF_ALT_M = 20.0
# PX4 treats a fly-to target as reached within a few metres (its acceptance radius).
ARRIVAL_RADIUS_M = 5.0
CEILING_M = 120.0  # bridge's FENCE_CEILING_M
PILOT = os.environ.get("E2E_PILOT", "e2e-pilot")
VIEWER = os.environ.get("E2E_VIEWER", "e2e-viewer")
PASSWORD = os.environ.get("E2E_PASSWORD", "e2e-password")
# The drone to fly (the others are only checked to be there).
DRONE_ID = int(os.environ.get("E2E_DRONE", "1"))


def distance_m(lat1, lon1, lat2, lon2):
    x = (lon2 - lon1) * 111_320 * math.cos(math.radians((lat1 + lat2) / 2))
    y = (lat2 - lat1) * 110_574
    return math.hypot(x, y)


# Return height used to test Return; the bridge's default (FENCE_CEILING_M - 5) until the app sets one.
RETURN_TEST_ALT_M = 45.0
RETURN_DEFAULT_ALT_M = 115.0

TORONTO_BOX = {"lat": (43.58, 43.86), "lon": (-79.64, -79.11)}


class Client:
    def __init__(self, ws, drone_id: int):
        self.ws = ws
        self.drone_id = drone_id
        self.state: dict | None = None
        # Latest state of every drone, and the status's list of drones.
        self.states: dict[int, dict] = {}
        self.drones: list[dict] = []
        self.controller: str | None = None
        self.px4_connected = False
        self.geofence: dict | None = None
        self.return_alt: float | None = None
        self.config: dict | None = None
        self.ai = False
        self.route: dict | None = None
        self.roof: dict | None = None
        self.acks: dict[str, dict] = {}
        self.states_seen = 0

    async def pump(self):
        async for raw in self.ws:
            msg = json.loads(raw)
            if msg["type"] == "state":
                self.states[msg["droneId"]] = msg["state"]
                if msg["droneId"] == self.drone_id:
                    self.state = msg["state"]
                    self.states_seen += 1
            elif msg["type"] == "status":
                self.drones = msg["drones"]
                d = next(x for x in self.drones if x["id"] == self.drone_id)
                was = self.px4_connected
                self.px4_connected = d["px4Connected"]
                self.geofence = d.get("geofence")
                self.return_alt = d.get("returnAltM")
                self.route = d.get("route")
                self.roof = d.get("roof")
                self.controller = d.get("controller")
                self.config = msg.get("config")
                self.ai = msg.get("ai") is True
                if was != self.px4_connected:
                    print(f"Status: {d['name']}: PX4 {'connected' if d['px4Connected'] else 'not connected'} ({d.get('px4Version')})")
            elif msg["type"] == "ack":
                self.acks[msg["id"]] = msg
            elif msg["type"] == "notice":
                print(f"Notice: {msg['message']}")

    async def command(self, action: str, expect_refusal: bool = False, timeout: float = 30, **params):
        cid = str(uuid.uuid4())
        msg = {"type": "command", "id": cid, "action": action, "droneId": self.drone_id, **params}
        await self.ws.send(json.dumps(msg))
        ack = await self.until(lambda: self.acks.get(cid), timeout, f"ack for {action}")
        if expect_refusal:
            if ack["ok"]:
                sys.exit(f"FAIL: {action} {params} should have been refused")
            print(f"{action}: refused as expected ({ack['error']})")
        elif not ack["ok"]:
            sys.exit(f"FAIL: {action} refused: {ack['error']}")
        else:
            print(f"{action}: accepted")
        return ack

    async def until(self, predicate, timeout, what):
        try:
            async with asyncio.timeout(timeout):
                while not (result := predicate()):
                    await asyncio.sleep(0.1)
                return result
        except TimeoutError:
            sys.exit(f"FAIL: timed out after {timeout}s waiting for {what} (last state: {self.state})")


async def recv_type(ws, kind: str, timeout: float = 10) -> dict:
    """The next message of this type (skipping others)."""
    async with asyncio.timeout(timeout):
        while True:
            msg = json.loads(await ws.recv())
            if msg["type"] == kind:
                return msg


async def login(ws, **msg) -> dict:
    await ws.send(json.dumps(msg))
    return await recv_type(ws, "auth")


async def check_login() -> str:
    """Logging in works as it should; returns a pilot's session token."""
    async with connect(BRIDGE_URL) as ws:
        await ws.send(json.dumps({"type": "command", "id": "early", "action": "takeoff"}))
        ack = await recv_type(ws, "ack")
        if ack["ok"] or "Log in" not in ack["error"]:
            sys.exit(f"FAIL: a command before logging in should be refused: {ack}")
        bad = await login(ws, type="login", username=PILOT, password="wrong password")
        if bad["ok"]:
            sys.exit("FAIL: a wrong password was accepted")
        viewer = await login(ws, type="login", username=VIEWER, password=PASSWORD)
        if not viewer["ok"] or viewer["user"]["role"] != "viewer":
            sys.exit(f"FAIL: viewer login: {viewer}")
        await recv_type(ws, "status")
        await ws.send(json.dumps({"type": "command", "id": "v1", "action": "takeoff"}))
        ack = await recv_type(ws, "ack")
        if ack["ok"] or "viewer" not in ack["error"]:
            sys.exit(f"FAIL: a viewer's command should be refused: {ack}")
        await ws.send(json.dumps({"type": "command", "id": "v2", "action": "claim", "droneId": DRONE_ID}))
        ack = await recv_type(ws, "ack")
        if ack["ok"]:
            sys.exit("FAIL: a viewer took control of a drone")
        await ws.send(json.dumps({"type": "command", "id": "v3", "action": "history"}))
        ack = await recv_type(ws, "ack")
        if not ack["ok"] or not isinstance(ack.get("runs"), list):
            sys.exit(f"FAIL: a viewer should see the history: {ack}")
        await ws.send(json.dumps({"type": "command", "id": "v4", "action": "saveTemplate", "name": "x", "plan": {"stops": []}}))
        ack = await recv_type(ws, "ack")
        if ack["ok"] or "viewer" not in ack["error"]:
            sys.exit(f"FAIL: a viewer saved a route: {ack}")
        await ws.send(json.dumps({"type": "command", "id": "v5", "action": "schedules"}))
        ack = await recv_type(ws, "ack")
        if not ack["ok"] or not isinstance(ack.get("schedules"), list) or not ack.get("timeZone"):
            sys.exit(f"FAIL: a viewer should see the schedules: {ack}")
        await ws.send(json.dumps({"type": "command", "id": "v6", "action": "runSchedule", "scheduleId": 1}))
        ack = await recv_type(ws, "ack")
        if ack["ok"] or "viewer" not in ack["error"]:
            sys.exit(f"FAIL: a viewer flew a schedule: {ack}")
        print(f"Login: refused before login and with a wrong password; {VIEWER} can watch and read the history and schedules, but not fly, save or schedule")
    async with connect(BRIDGE_URL) as ws:
        pilot = await login(ws, type="login", username=PILOT, password=PASSWORD)
        if not pilot["ok"] or not pilot.get("token"):
            sys.exit(f"FAIL: pilot login: {pilot} (did you add the test users? see the docstring)")
        return pilot["token"]


def is_on(c: Client, drone_id: int) -> bool:
    return any(d["id"] == drone_id and d.get("enabled", True) for d in c.drones)


async def check_multi_mission(c: Client, was_on: dict[int, bool]) -> None:
    """
    A multi-drone mission with the tested drone and another (not the first, on the ground, free; turned on
    for this if it's off): checked (when each part starts), scheduled, then with the other
    drone off, flown now: skipped, both parts in the history as one mission. Refused while
    a drone is off. Leaves the other drone as it found it.
    """
    # Not the first drone: it's always on, and this turns the other one off.
    other = next((d for d in c.drones[1:] if d["id"] != DRONE_ID and d["px4Connected"] and not d.get("controller")
                  and not c.states.get(d["id"], {}).get("inAir")), None)
    if other is None:
        print("Multi-drone mission: skipped (no other drone free and on the ground)")
        return
    oid = other["id"]
    if not was_on[oid]:
        await c.command("setDroneEnabled", droneId=oid, enabled=True)
        await c.until(lambda: is_on(c, oid), 10, f"drone {oid} on")

    def part(drone_id: int, offset_s: float) -> tuple[dict, dict]:
        s = c.states[drone_id]
        north = (s["lat"] + 30 / 110_574, s["lon"])
        points = [{"lat": s["lat"], "lon": s["lon"], "relAltM": 15, "action": "takeoff"},
                  {"lat": north[0], "lon": north[1], "relAltM": 15, "action": "land"}]
        plan = {"kind": "route", "stops": [{"lat": north[0], "lon": north[1], "label": "North"}], "ending": "land", "altM": 15}
        return ({"droneId": drone_id, "points": points, "batteryNeeded": 0.3, "offsetS": offset_s}, {"plan": plan, "offsetS": offset_s})

    (pa, plan_a), (pb, plan_b) = part(DRONE_ID, 0), part(oid, 20)
    starts = (await c.command("checkMission", parts=[pa, pb]))["startsS"]
    if len(starts) != 2 or starts[0] != 0 or starts[1] < 20:
        sys.exit(f"FAIL: checkMission's starts: {starts}")
    mission = {"kind": "multi", "parts": [plan_a, plan_b], "text": None}
    name = f"e2e mission {uuid.uuid4().hex[:6]}"
    daily = {"at": "03:00", "days": [0, 1, 2, 3, 4, 5, 6]}
    await c.command("scheduleMission", expect_refusal=True, name=name, plan=mission, spec=daily, parts=[pa, {**pb, "droneId": DRONE_ID}])
    sched = (await c.command("scheduleMission", name=name, plan=mission, spec=daily, parts=[pa, pb]))["schedule"]
    if [p["droneId"] for p in sched.get("parts") or []] != [DRONE_ID, oid]:
        sys.exit(f"FAIL: the mission schedule's parts: {sched}")

    # The other drone off: flying it now is skipped, with why, and both parts are in the history as one mission.
    await c.command("setDroneEnabled", droneId=oid, enabled=False)
    await c.until(lambda: not is_on(c, oid), 10, f"drone {oid} off")
    ran = await c.command("runSchedule", scheduleId=sched["id"])
    if ran["result"] != "skipped" or "needs 2 drones" not in (ran["note"] or ""):
        sys.exit(f"FAIL: a mission with a drone off should be skipped: {ran}")
    run = (await c.command("history", droneId=None, limit=1))["runs"][0]  # every drone: missions grouped
    if len(run.get("parts") or []) != 2 or (run.get("group") or {}).get("name") != name or run["result"] != "skipped":
        sys.exit(f"FAIL: the skipped mission in the history: {run}")
    await c.command("scheduleMission", expect_refusal=True, name=name + " again", plan=mission, spec=daily, parts=[pa, pb])
    await c.command("deleteSchedule", scheduleId=sched["id"])
    if was_on[oid]:
        await c.command("setDroneEnabled", droneId=oid, enabled=True)
    print(f"Multi-drone mission: checked (part B starts at {starts[1]:.0f} s), scheduled, skipped with {other['name']} off ({ran['note']}), "
          "one entry in the history; deleted")


async def main():
    print(f"Connecting to bridge at {BRIDGE_URL}…")
    token = await check_login()
    async with connect(BRIDGE_URL) as ws:
        resumed = await login(ws, type="resume", token=token)
        if not resumed["ok"] or resumed["user"]["name"] != PILOT:
            sys.exit(f"FAIL: logging back in with the session token: {resumed}")
        print(f"Login: {PILOT} logged back in with the saved session")
        c = Client(ws, DRONE_ID)
        pump = asyncio.create_task(c.pump())

        await c.until(lambda: c.px4_connected and c.state, 90, "PX4 connection and first state")

        # Every drone reports, each at its own home; flying one needs control of it first.
        await c.until(lambda: c.drones and all(d["px4Connected"] for d in c.drones), 60, "every drone connected")
        await c.until(lambda: all(d["id"] in c.states for d in c.drones), 10, "a state from every drone")
        homes = {i: c.states[i]["home"] for i in c.states}
        for i in homes:
            for j in homes:
                if i < j and distance_m(homes[i]["lat"], homes[i]["lon"], homes[j]["lat"], homes[j]["lon"]) < 10:
                    sys.exit(f"FAIL: drones {i} and {j} have the same home")
        print(f"Drones: {', '.join(d['name'] for d in c.drones)}, each at its own home")

        # Drones on and off: the first is always on, a real PX4 can't be added yet, and a drone
        # that's off refuses commands until it's turned on ("Add a drone").
        first_id = c.drones[0]["id"]
        was_on = {d["id"]: d.get("enabled", True) for d in c.drones}
        await c.command("setDroneEnabled", expect_refusal=True, droneId=first_id, enabled=False)
        await c.command("setDroneEnabled", expect_refusal=True, droneId=DRONE_ID, enabled=True, kind="px4")
        if not was_on[DRONE_ID]:
            await c.command("claim", expect_refusal=True)
            await c.command("setDroneEnabled", droneId=DRONE_ID, enabled=True)
            await c.until(lambda: is_on(c, DRONE_ID), 10, f"drone {DRONE_ID} on in the status")
        print(f"Drones on/off: {c.drones[0]['name']} always on, real PX4 refused, drone {DRONE_ID} on")
        if c.controller:
            sys.exit(f"FAIL: {c.controller} already controls drone {DRONE_ID} (is the app open?)")
        await c.command("takeoff", expect_refusal=True, altitudeM=TAKEOFF_ALT_M)
        await c.command("claim")
        await c.until(lambda: c.controller == PILOT, 10, "control in the status")
        s = c.state
        in_toronto = TORONTO_BOX["lat"][0] < s["lat"] < TORONTO_BOX["lat"][1] and TORONTO_BOX["lon"][0] < s["lon"] < TORONTO_BOX["lon"][1]
        print(f"State: {s['lat']:.5f}, {s['lon']:.5f}, {s['altAmslM']:.1f} m AMSL, mode {s['flightMode']}, battery {s['battery']:.0%}")
        if not in_toronto:
            sys.exit("FAIL: drone is not in Toronto")

        await c.until(lambda: c.geofence and (c.geofence["uploaded"] or c.geofence["error"]), 30, "geofence upload")
        if not c.geofence["uploaded"]:
            sys.exit(f"FAIL: geofence not uploaded: {c.geofence['error']}")
        print(f"Geofence: {c.geofence['points']}-point boundary, {c.geofence['ceilingM']:.0f} m ceiling")

        # Sim config: bad values are refused; a change is saved and reported (then put back).
        await c.until(lambda: c.config, 10, "sim config in bridge status")
        original = c.config["keyboardMs"]
        await c.command("config", expect_refusal=True, config={"cruiseMs": 99})
        await c.command("config", expect_refusal=True, config={"batteryCriticalPct": 40})
        await c.command("config", config={"keyboardMs": original + 1})
        await c.until(lambda: c.config["keyboardMs"] == original + 1, 10, "changed setting in bridge status")
        await c.command("config", config={"keyboardMs": original})
        print(f"Sim config: cruise {c.config['cruiseMs']} m/s, battery {c.config['batteryMin']:.0f} min, ceiling {c.config['ceilingM']:.0f} m")

        # Routes in words: without an API key the bridge says so; with one, Claude plans a simple
        # route for this drone, and splits one that names drones into a route each.
        drones = [{"id": d["id"], "name": d["name"], "inAir": False, "relAltM": 0} for d in c.drones]
        context = {"inAir": False, "relAltM": 0, "plannerAltM": 30, "ceilingM": 120, "droneId": DRONE_ID, "drones": drones}
        if not c.ai:
            await c.command("composeRoute", expect_refusal=True, text="go north 100 m then land", context=context)
        else:
            ack = await c.command("composeRoute", timeout=150, text="go north 100 m then land", context=context)
            routes = [(r["droneId"], [st["action"] for st in r["steps"]]) for r in ack["plan"]["routes"]]
            if routes != [(DRONE_ID, ["move", "land"])]:
                sys.exit(f"FAIL: composeRoute planned {ack['plan']}")
            print(f"composeRoute: {ack['plan']['summary']}")
            if len(drones) >= 3:
                ack = await c.command("composeRoute", timeout=150, text="drone 2 go 50 m west, drone 3 hover for 20 seconds", context=context)
                routes = sorted((r["droneId"], [st["action"] for st in r["steps"]]) for r in ack["plan"]["routes"])
                if routes != [(2, ["move"]), (3, ["hover"])]:
                    sys.exit(f"FAIL: composeRoute for two drones planned {ack['plan']}")
                print(f"composeRoute for two drones: {ack['plan']['summary']}")

        # Let PX4 finish its pre-arm checks (GPS fix, home) before asking it to fly.
        await c.until(lambda: c.state.get("home") and c.state["flightMode"] != "Unknown", 60, "home position")
        await asyncio.sleep(2)

        n0 = c.states_seen
        await asyncio.sleep(2)
        rate = (c.states_seen - n0) / 2
        print(f"State rate: {rate:.0f} Hz")
        if rate < 10:
            sys.exit(f"FAIL: state rate too low ({rate:.1f} Hz)")

        # Start from the ground, whatever an earlier session left behind.
        if c.state["inAir"]:
            print(f"Drone already airborne ({c.state['relAltM']:.0f} m): landing first")
            await c.command("land")
            await c.until(lambda: not c.state["inAir"], 240, "initial landing")
            await asyncio.sleep(3)

        # A planned route, flown by PX4 as a mission: take off, a stop 40 m north, hover there,
        # through a turning point 20 m east of it, and land there. From the ground it must
        # start with a take-off.
        lat0, lon0 = c.state["lat"], c.state["lon"]
        kx = 111_320 * math.cos(math.radians(lat0))
        stop = (lat0 + 40 / 110_574, lon0)
        turn = (stop[0], lon0 + 20 / kx)
        await c.command("flyRoute", expect_refusal=True, routeId="no-takeoff", points=[{"lat": stop[0], "lon": stop[1], "relAltM": 15}])
        points = [
            {"lat": lat0, "lon": lon0, "relAltM": 15, "action": "takeoff"},
            {"lat": stop[0], "lon": stop[1], "relAltM": 15},
            {"lat": stop[0], "lon": stop[1], "relAltM": 15, "holdS": 3},
            {"lat": turn[0], "lon": turn[1], "relAltM": 15, "through": True},
            {"lat": turn[0], "lon": turn[1], "relAltM": 15, "action": "land"},
        ]
        await c.command("flyRoute", routeId="test-route", points=points)
        on_route = lambda: c.route and c.route["id"] == "test-route"
        await c.until(lambda: on_route() and c.route["current"] >= 1 and c.state["flightMode"] == "Mission", 60, "route take-off")
        # Pause on the way to the stop: PX4 holds; then carry on.
        await c.until(lambda: c.state["relAltM"] > 12, 60, "route take-off height")
        await c.command("pauseRoute")
        await c.until(lambda: c.route["state"] == "paused" and c.state["flightMode"] == "Hold", 10, "paused route")
        await c.command("resumeRoute")
        await c.until(lambda: c.route["state"] == "flying" and c.state["flightMode"] == "Mission", 10, "resumed route")
        await c.until(lambda: c.route["current"] == 2, 60, "the hover point")
        print(f"Route: hovering at the stop ({distance_m(*stop, c.state['lat'], c.state['lon']):.1f} m from it)")
        await c.until(lambda: c.route["current"] >= 3, 10, "the end of the hover")
        await c.until(lambda: not c.state["inAir"], 120, "route landing")
        landed = distance_m(*turn, c.state["lat"], c.state["lon"])
        print(f"Route: landed {landed:.1f} m from its last point, route {c.route}")
        if landed > ARRIVAL_RADIUS_M:
            sys.exit("FAIL: the route didn't land where it should")
        await c.until(lambda: c.route is None, 10, "route cleared after landing")

        # History: the route is recorded (who, which drone, the plan, done, how far, battery).
        ack = await c.command("history", droneId=DRONE_ID, limit=5)
        run = ack["runs"][0]
        if run["user"] != PILOT or run["droneId"] != DRONE_ID or run["result"] != "done" or run["plan"]["ending"] != "land":
            sys.exit(f"FAIL: the route's history entry: {run}")
        if not 30 <= run["distanceM"] <= 120 or run["batteryEnd"] is None or run["batteryEnd"] > run["batteryStart"]:
            sys.exit(f"FAIL: the route's distance or battery in the history: {run}")
        print(f"History: {run['result']}, {run['distanceM']:.0f} m, battery {run['batteryStart']:.0%} → {run['batteryEnd']:.0%}")

        # Saved routes: save its plan under a name (a taken name is refused unless replacing), list, delete.
        name = f"e2e {uuid.uuid4().hex[:8]}"
        saved = (await c.command("saveTemplate", name=name, plan=run["plan"]))["template"]
        await c.command("saveTemplate", expect_refusal=True, name=name.upper(), plan=run["plan"])
        await c.command("saveTemplate", name=name, plan=run["plan"], replace=True)
        listed = [t for t in (await c.command("templates"))["templates"] if t["id"] == saved["id"]]
        if not listed or listed[0]["createdBy"] != PILOT:
            sys.exit(f"FAIL: the saved route isn't listed: {listed}")
        await c.command("deleteTemplate", templateId=saved["id"])
        if any(t["id"] == saved["id"] for t in (await c.command("templates"))["templates"]):
            sys.exit("FAIL: the saved route wasn't deleted")
        print("Saved routes: saved, name clash refused, replaced, listed, deleted")
        await asyncio.sleep(3)

        # Schedules: a route from where the drone is now (take off, 30 m north, land: away from the
        # other drones' homes, which the first route landed 40 m north of), every day.
        # Flown now by hand: refused by the checks with too little battery (a skip, in the
        # history), then flown; a past one-off is refused; pause, delete.
        here = (c.state["lat"], c.state["lon"])
        north = (here[0] + 30 / 110_574, here[1])
        sched_points = [
            {"lat": here[0], "lon": here[1], "relAltM": 15, "action": "takeoff"},
            {"lat": north[0], "lon": north[1], "relAltM": 15, "action": "land"},
        ]
        sched_plan = {"kind": "route", "stops": [{"lat": north[0], "lon": north[1], "label": "North"}], "ending": "land", "altM": 15}
        daily = {"at": "03:00", "days": [0, 1, 2, 3, 4, 5, 6]}
        await c.command("scheduleRoute", expect_refusal=True, name="past", plan=sched_plan, points=sched_points, batteryNeeded=0.3,
                        spec={"at": "03:00", "date": "2020-01-01"})
        await c.command("scheduleRoute", expect_refusal=True, name="elsewhere", plan=sched_plan, points=sched_points[1:], batteryNeeded=0.3, spec=daily)
        greedy = (await c.command("scheduleRoute", name=f"e2e greedy {uuid.uuid4().hex[:6]}", plan=sched_plan, points=sched_points,
                                  batteryNeeded=1.0, spec=daily))["schedule"]
        ran = await c.command("runSchedule", scheduleId=greedy["id"])
        if ran["result"] != "skipped" or "battery" not in (ran["note"] or ""):
            sys.exit(f"FAIL: a schedule needing more battery than there is should be skipped: {ran}")
        run = (await c.command("history", droneId=DRONE_ID, limit=1))["runs"][0]
        if run["result"] != "skipped" or run["scheduleName"] != greedy["name"]:
            sys.exit(f"FAIL: the skipped run isn't in the history: {run}")
        print(f"Schedule: skipped by hand ({ran['note']}), in the history")
        sched = (await c.command("scheduleRoute", name=f"e2e {uuid.uuid4().hex[:6]}", plan=sched_plan, points=sched_points,
                                 batteryNeeded=0.3, spec=daily))["schedule"]
        if not sched["enabled"] or not sched["nextAt"]:
            sys.exit(f"FAIL: the schedule has no next run: {sched}")
        ran = await c.command("runSchedule", scheduleId=sched["id"])
        if ran["result"] != "started":
            sys.exit(f"FAIL: the schedule didn't start: {ran}")
        await c.until(lambda: c.state["inAir"], 30, "scheduled route take-off")
        await c.until(lambda: not c.state["inAir"], 120, "scheduled route landing")
        landed = distance_m(*north, c.state["lat"], c.state["lon"])
        run = (await c.command("history", droneId=DRONE_ID, limit=1))["runs"][0]
        if run["result"] != "done" or run["scheduleName"] != sched["name"] or landed > ARRIVAL_RADIUS_M:
            sys.exit(f"FAIL: the scheduled route ({landed:.1f} m from its end): {run}")
        listed = {x["id"]: x for x in (await c.command("schedules"))["schedules"]}
        if listed[sched["id"]]["lastResult"] != "started" or listed[sched["id"]]["nextAt"] != sched["nextAt"]:
            sys.exit(f"FAIL: flying it by hand should keep the next time: {listed[sched['id']]}")
        paused = (await c.command("pauseSchedule", scheduleId=sched["id"], paused=True))["schedule"]
        if paused["enabled"]:
            sys.exit(f"FAIL: the schedule wasn't paused: {paused}")
        for x in (sched, greedy):
            await c.command("deleteSchedule", scheduleId=x["id"])
        if any(x["id"] in (sched["id"], greedy["id"]) for x in (await c.command("schedules"))["schedules"]):
            sys.exit("FAIL: the schedules weren't deleted")
        print(f"Schedule: flown by hand, landed {landed:.1f} m from its end, in the history; paused, deleted")
        await c.until(lambda: c.route is None, 10, "scheduled route cleared after landing")
        await asyncio.sleep(3)

        await check_multi_mission(c, was_on)

        # Roof landing (simulated): a route that ends by "landing" on a roof ends just above it
        # (the app works out the height; any building will do here: the bridge has no building
        # data) and holds there, reported as on the roof; a command takes it off.
        here = (c.state["lat"], c.state["lon"])
        east = (here[0], here[1] + 20 / (111_320 * math.cos(math.radians(here[0]))))
        roof = {"name": "E2E test roof", "heightM": 4}
        roof_points = [
            {"lat": here[0], "lon": here[1], "relAltM": 15, "action": "takeoff"},
            {"lat": east[0], "lon": east[1], "relAltM": 15},
            {"lat": east[0], "lon": east[1], "relAltM": 8},
        ]
        await c.command("flyRoute", expect_refusal=True, routeId="roof-land", roof=roof, points=[*roof_points[:2], {**roof_points[1], "action": "land"}])
        await c.command("flyRoute", routeId="roof-route", roof=roof, points=roof_points)
        await c.until(lambda: c.roof is not None, 90, "on the roof")
        if c.roof != roof or c.route["state"] != "done" or not c.state["inAir"] or abs(c.state["relAltM"] - 8) > 1.5:
            sys.exit(f"FAIL: on the roof: {c.roof}, route {c.route}, at {c.state['relAltM']:.1f} m, in air {c.state['inAir']}")
        run = (await c.command("history", droneId=DRONE_ID, limit=1))["runs"][0]
        if run["result"] != "done" or "roof of E2E test roof" not in (run["note"] or ""):
            sys.exit(f"FAIL: the roof landing in the history: {run}")
        await c.command("flyRoute", expect_refusal=True, routeId="bad", points=[{"lat": 0, "lon": 0, "relAltM": 10}])
        if c.roof is None:
            sys.exit("FAIL: a refused command took it off the roof")
        print(f"Roof landing: holding at {c.state['relAltM']:.1f} m, on the roof; in the history ({run['note']})")
        await c.command("land")
        await c.until(lambda: c.roof is None, 5, "off the roof after Land")
        await c.until(lambda: not c.state["inAir"], 60, "landing from the roof")
        await c.until(lambda: not c.state["armed"], 20, "disarmed after landing from the roof")
        print("Roof landing: Land took it off the roof and down")
        await asyncio.sleep(3)

        await c.command("takeoff", altitudeM=TAKEOFF_ALT_M)
        await c.until(lambda: c.state["relAltM"] > TAKEOFF_ALT_M - 2, 60, "takeoff altitude")
        print(f"Airborne: {c.state['relAltM']:.1f} m, mode {c.state['flightMode']}, armed {c.state['armed']}")

        # Keyboard flying: hold "forward" (W) for 4 s, sending like the browser does (10 Hz).
        start = (c.state["lat"], c.state["lon"])
        for i in range(40):
            await ws.send(json.dumps({"type": "velocity", "droneId": c.drone_id, "forwardMs": 5, "rightMs": 0, "downMs": 0, "yawRateDegS": 0}))
            if i == 20:
                # The app updates the return height every few seconds while flying: that must
                # not interrupt keyboard flying (checked just below: still Offboard and moving).
                await ws.send(json.dumps({"type": "command", "id": "return-alt-kb", "action": "returnAlt", "relAltM": 60}))
            await asyncio.sleep(0.1)
        moved = distance_m(*start, c.state["lat"], c.state["lon"])
        print(f"Keyboard forward: moved {moved:.1f} m, mode {c.state['flightMode']}, speed {c.state['groundSpeedMs']:.1f} m/s")
        if c.state["flightMode"] != "Offboard" or moved < 8:
            sys.exit("FAIL: velocity control didn't move the drone in offboard mode")

        # Let go: it should brake to a hover, then hand back to PX4's Hold mode.
        await c.until(lambda: c.state["groundSpeedMs"] < 1.0, 10, "hover after releasing keys")
        print(f"Released: hovering ({c.state['groundSpeedMs']:.1f} m/s)")
        await c.until(lambda: c.state["flightMode"] == "Hold", 10, "Hold mode after idle")
        print("Idle: back in Hold")

        # Fly to a point 60 m north at the current height.
        target = (c.state["lat"] + 60 / 110_574, c.state["lon"])
        await c.command("goto", lat=target[0], lon=target[1])
        # Regression: the app sends a few zero velocities when keys are released. Arriving
        # right after a fly-to, they must not take control back and cancel it.
        for _ in range(5):
            await ws.send(json.dumps({"type": "velocity", "droneId": c.drone_id, "forwardMs": 0, "rightMs": 0, "downMs": 0, "yawRateDegS": 0}))
            await asyncio.sleep(0.1)
        await c.until(lambda: distance_m(*target, c.state["lat"], c.state["lon"]) < ARRIVAL_RADIUS_M, 60, "arrival at fly-to target")
        print(f"Fly-to: arrived within {distance_m(*target, c.state['lat'], c.state['lon']):.1f} m at {c.state['relAltM']:.0f} m")

        # Return home climbs straight up to the return height before heading home (the app
        # sets that height to clear the buildings in the way; the bridge turns PX4's cone off).
        await c.command("returnAlt", relAltM=RETURN_TEST_ALT_M)
        await c.until(lambda: c.return_alt == RETURN_TEST_ALT_M, 10, "return height in bridge status")
        home = c.state["home"]
        away = distance_m(home["lat"], home["lon"], c.state["lat"], c.state["lon"])
        await c.command("rtl")
        await c.until(lambda: c.state["relAltM"] >= RETURN_TEST_ALT_M - 2, 60, "climb to the return height")
        closer = away - distance_m(home["lat"], home["lon"], c.state["lat"], c.state["lon"])
        print(f"Return: climbed to {c.state['relAltM']:.0f} m having moved {closer:.1f} m towards home ({away:.0f} m away)")
        if closer > 10:
            sys.exit("FAIL: Return headed home before reaching the return height")
        await c.command("hold")
        # Mode telemetry lags the command; the ceiling check below needs Return to be over.
        await c.until(lambda: c.state["flightMode"] == "Hold", 10, "Hold after stopping the return")

        # Geofence ceiling: climb with the "up" key until PX4 takes over with Return.
        max_alt = 0.0
        try:
            async with asyncio.timeout(90):
                while c.state["flightMode"] != "Return":
                    await ws.send(json.dumps({"type": "velocity", "droneId": c.drone_id, "forwardMs": 0, "rightMs": 0, "downMs": -3, "yawRateDegS": 0}))
                    max_alt = max(max_alt, c.state["relAltM"])
                    await asyncio.sleep(0.1)
        except TimeoutError:
            sys.exit(f"FAIL: no geofence breach after climbing to {max_alt:.0f} m (mode {c.state['flightMode']})")
        print(f"Ceiling: PX4 switched to Return at {max_alt:.0f} m above home")
        if not CEILING_M - 2 <= max_alt <= CEILING_M + 10:
            sys.exit(f"FAIL: breach at {max_alt:.0f} m, expected about {CEILING_M:.0f} m")

        # Crash: what the app sends on hitting a building. Motors off → it falls and disarms.
        await c.command("crash")
        await c.until(lambda: not c.state["armed"] and c.state["relAltM"] < 2, 30, "fall after crash")
        print(f"Crashed: fell to {c.state['relAltM']:.1f} m, disarmed")

        # Reset: PX4 restarts and the drone is back on the ground at home.
        await c.command("reset")

        def home_distance():
            # Read home fresh each time: right after PX4 restarts it can briefly be unset (NaN).
            h = c.state.get("home") or {}
            d = distance_m(h["lat"], h["lon"], c.state["lat"], c.state["lon"]) if h.get("lat") is not None else math.nan
            return d if not math.isnan(d) else None

        await c.until(lambda: (d := home_distance()) is not None and d < 3 and not c.state["armed"], 30, "drone back at home after reset")
        home = c.state["home"]
        await c.until(lambda: c.geofence and c.geofence["uploaded"], 30, "geofence after reset")
        await c.until(lambda: c.return_alt == RETURN_DEFAULT_ALT_M, 30, "safe default return height after reset")
        print(f"Reset: back at home ({distance_m(home['lat'], home['lon'], c.state['lat'], c.state['lon']):.1f} m), disarmed, geofence uploaded")

        await c.command("release")
        await c.until(lambda: c.controller is None, 10, "control given up in the status")
        if not was_on[DRONE_ID]:
            await c.command("setDroneEnabled", droneId=DRONE_ID, enabled=False)
            print(f"Drones on/off: drone {DRONE_ID} turned back off")
        print("PASS")
        pump.cancel()


if __name__ == "__main__":
    asyncio.run(main())
