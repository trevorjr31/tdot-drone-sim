"""
End-to-end test of keeping drones apart, with drones 2 and 3 (drone 1 is left alone):

- A route through a hovering drone is refused, and waiting won't help.
- A route that meets another drone's route is refused with how long to wait; sent again with
  that wait, it waits ("waiting" in the status), then flies once the way is clear.
- Two drones sent at each other (fly-to, same height): one gives way, they never get close,
  and both still get where they were going.

Uses the e2e-pilot test user (see bridge_test.py), turns drones 2 and 3 on for the test if
they're off (and back off after), and resets both drones at the end.

The bridge and PX4 don't know about buildings (the app does), so every leg stays on an
east-west line over Nathan Phillips Square that's clear at these heights: from 100 m west
to 60 m east of drone 1's home (Old City Hall starts about 90 m east, 130 Queen St W about
130 m west). Check the City's building data before moving them.

    docker run --rm --network container:tdot-bridge -v "$PWD/sim/tools:/tools:ro" \
      python:3.12-slim sh -c "pip install -q -r /tools/requirements.txt && python /tools/traffic_flight_test.py"
"""

import asyncio
import math
import sys

from websockets.asyncio.client import connect

from bridge_test import BRIDGE_URL, PASSWORD, PILOT, Client, login

ALT_M = 30.0
M_PER_DEG_LAT = 110_574.0
# Never closer than this sideways while closer than NEAR_V_M in height (the guard aims for 15 m / 10 m).
NEAR_H_M = 8.0
NEAR_V_M = 5.0


def offset(lat: float, lon: float, east_m: float, north_m: float) -> tuple[float, float]:
    return lat + north_m / M_PER_DEG_LAT, lon + east_m / (111_320 * math.cos(math.radians(lat)))


def apart(a: dict, b: dict) -> tuple[float, float]:
    x = (b["lon"] - a["lon"]) * 111_320 * math.cos(math.radians(a["lat"]))
    y = (b["lat"] - a["lat"]) * M_PER_DEG_LAT
    return math.hypot(x, y), abs(b["altAmslM"] - a["altAmslM"])


class Watch:
    """Closest approach of the two drones, and whether either gave way."""

    def __init__(self, a: Client, b: Client) -> None:
        self.a, self.b = a, b
        self.closest_h = math.inf  # sideways, while within 10 m in height
        self.traffic: list[dict] = []  # each change of a drone's traffic state
        self.last: dict[int, dict | None] = {}

    async def run(self) -> None:
        while True:
            sa, sb = self.a.state, self.b.state
            if sa and sb and (sa["inAir"] or sb["inAir"]):
                h, v = apart(sa, sb)
                if v < 10:
                    self.closest_h = min(self.closest_h, h)
                if h < NEAR_H_M and v < NEAR_V_M:
                    sys.exit(f"FAIL: drones came within {h:.1f} m sideways, {v:.1f} m in height")
            for d in self.a.drones:
                t = d.get("traffic")
                if t != self.last.get(d["id"]):
                    self.last[d["id"]] = t
                    if t:
                        self.traffic.append({**t, "id": d["id"]})
                    print(f"Traffic: {d['name']} " + (f"{t['action']} for drone {t['with']}" if t else "carrying on"))
            await asyncio.sleep(0.1)


def status_of(c: Client, drone_id: int) -> dict:
    return next(d for d in c.drones if d["id"] == drone_id)


async def main() -> None:
    async with connect(BRIDGE_URL) as ws2, connect(BRIDGE_URL) as ws3:
        for ws in (ws2, ws3):
            if not (await login(ws, type="login", username=PILOT, password=PASSWORD))["ok"]:
                sys.exit("FAIL: pilot login (did you add the test users? see bridge_test.py)")
        d2, d3 = Client(ws2, 2), Client(ws3, 3)
        pumps = [asyncio.create_task(c.pump()) for c in (d2, d3)]
        # Drones that are off refuse commands: turn them on for the test ("Add a drone").
        await d2.until(lambda: d2.drones, 10, "the bridge status")
        was_off = [d["id"] for d in d2.drones if d["id"] in (2, 3) and d.get("enabled") is False]
        for i in was_off:
            await d2.command("setDroneEnabled", droneId=i, enabled=True)
        await d2.until(lambda: all(d.get("enabled", True) for d in d2.drones if d["id"] in (2, 3)), 10, "drones 2 and 3 on")
        for c in (d2, d3):
            await c.until(lambda c=c: c.px4_connected and c.state, 90, f"drone {c.drone_id} connected")
            if c.controller:
                sys.exit(f"FAIL: {c.controller} controls drone {c.drone_id} (is the app open?)")
            if c.state["inAir"]:
                sys.exit(f"FAIL: drone {c.drone_id} is flying; reset it first")
            await c.command("claim")
        watch = Watch(d2, d3)
        watcher = asyncio.create_task(watch.run())
        home2, home3 = d2.state["home"], d3.state["home"]

        # 1. A route through a hovering drone: refused, and waiting won't help.
        await d3.command("takeoff", altitudeM=ALT_M)
        await d3.until(lambda: d3.state["relAltM"] > ALT_M - 2, 60, "drone 3 up")
        west = offset(home3["lat"], home3["lon"], -40, 0)
        through = [{"lat": home2["lat"], "lon": home2["lon"], "relAltM": ALT_M, "action": "takeoff"},
                   {"lat": west[0], "lon": west[1], "relAltM": ALT_M}]
        ack = await d2.command("flyRoute", expect_refusal=True, routeId="through", points=through)
        if not ack.get("traffic") or ack["traffic"]["droneId"] != 3 or ack["traffic"]["waitS"] is not None:
            sys.exit(f"FAIL: expected a conflict with drone 3 that waiting won't fix: {ack}")
        # Higher up, it's clear.
        over = [{**p, "relAltM": ALT_M + 20} for p in through]
        await d2.command("flyRoute", routeId="over", points=over)
        await d2.until(lambda: d2.route and d2.route["state"] == "done", 120, "drone 2's route over drone 3")
        print("Route checks: a route through a hovering drone refused; 20 m above it, flown")
        await d2.command("land")
        await d2.until(lambda: not d2.state["armed"], 120, "drone 2 landed")
        await d2.command("reset")
        await d2.until(lambda: not d2.state["inAir"] and apart(d2.state, home2)[0] < 3, 60, "drone 2 back at home")

        # 2. Drone 3 flies east past drone 2's home; drone 2's route west along the same line
        # meets it: refused with a wait, then sent with it.
        east = offset(home2["lat"], home2["lon"], 40, 0)  # 60 m east of drone 1's home
        await d3.command("flyRoute", routeId="east", points=[{"lat": east[0], "lon": east[1], "relAltM": ALT_M}])
        far_west = offset(home3["lat"], home3["lon"], -80, 0)  # 100 m west of drone 1's home
        westward = [{"lat": home2["lat"], "lon": home2["lon"], "relAltM": ALT_M, "action": "takeoff"},
                    {"lat": far_west[0], "lon": far_west[1], "relAltM": ALT_M}]
        ack = await d2.command("flyRoute", expect_refusal=True, routeId="west", points=westward)
        wait = (ack.get("traffic") or {}).get("waitS")
        if not wait or ack["traffic"]["droneId"] != 3:
            sys.exit(f"FAIL: expected a conflict with drone 3 and a wait: {ack}")
        await d2.command("flyRoute", routeId="west", points=westward, waitS=wait)
        await d2.until(lambda: d2.route and d2.route["state"] == "waiting", 5, "drone 2's route waiting")
        print(f"Waiting: starts in {status_of(d2, 2)['route'].get('startsInS')} s")
        await d2.until(lambda: d2.route["state"] == "flying", wait + 15, "drone 2's route to start")
        await d2.until(lambda: d2.route["state"] == "done", 180, "drone 2's route")
        await d3.until(lambda: d3.route and d3.route["state"] == "done", 60, "drone 3's route")
        print(f"Routes: drone 2 waited {wait:.0f} s, both flown; closest {watch.closest_h:.0f} m sideways at a similar height")

        # 3. Head-on: each flies to where the other is, at the same height.
        p2, p3 = dict(d2.state), dict(d3.state)
        rel = ALT_M
        watch.traffic.clear()
        watch.closest_h = math.inf
        await d2.command("goto", lat=p3["lat"], lon=p3["lon"], relAltM=rel)
        await d3.command("goto", lat=p2["lat"], lon=p2["lon"], relAltM=rel)
        await d2.until(lambda: apart(d2.state, p3)[0] < 6, 120, "drone 2 to reach drone 3's spot")
        await d3.until(lambda: apart(d3.state, p2)[0] < 6 and abs(d3.state["relAltM"] - rel) < 3, 120, "drone 3 to reach drone 2's spot")
        if not watch.traffic:
            sys.exit("FAIL: neither drone gave way")
        print(f"Head-on: {len(watch.traffic)} traffic events, both arrived; closest {watch.closest_h:.0f} m sideways at a similar height")

        watcher.cancel()
        for c in (d2, d3):
            await c.command("reset")
        for c in (d2, d3):
            await c.until(lambda c=c: not c.state["armed"] and not c.state["inAir"], 60, f"drone {c.drone_id} reset")
            await c.command("release")
        for i in was_off:
            await d2.command("setDroneEnabled", droneId=i, enabled=False)
        for p in pumps:
            p.cancel()
    print("PASS")


if __name__ == "__main__":
    asyncio.run(main())
