"""
PX4 ⇄ browser bridge.

Browsers can't speak MAVLink over UDP, so this service connects to PX4 with
MAVSDK and exposes a WebSocket the React app talks to.

Logging in comes first (see "Login" below): until then the bridge sends nothing else and
accepts nothing else.

  client → server  {"type": "login", "username": str, "password": str}
                   {"type": "resume", "token": str}    (log back in with a saved session)
                   {"type": "logout"}                  (ends the session, closes the socket)
  server → client  {"type": "auth", "ok": true, "user": {"name", "role", "expiresAt"}, "token"?: str,  (token: on login)
                    "mapKeys": {"cesiumIonToken": str, "googleMapsApiKey": str}}  (see "Map keys")
                   {"type": "auth", "ok": false, "error": str}

Once logged in (drone messages carry "droneId", see "Drones" below):

  server → client  {"type": "status", "config": {...SimConfig}, "ai": bool,
                    "drones": [{"id", "name", "px4Connected": bool, "px4Version": str|null, "geofence": {...},
                                "returnAltM": number|null, "returnPathPoints": n, "resetting": bool,
                                "route": {"id", "current", "total", "state", "startsInS"?}|null,  (see "Routes")
                                "controller": str|null,                            (the pilot flying it)
                                "traffic": {"with": n, "action": "climbing"|"holding"}|null,  (see "Traffic")
                                "enabled": bool}, ...]}  (turned on: see "Drones")
                   {"type": "state",  "droneId": n, "state": {...DroneState...}}   (RATE_HZ, each drone)
                   {"type": "ack",    "id": str, "ok": bool, "error": str|null, "plan"?: {...},  (plan: composeRoute)
                    "traffic"?: {"droneId": n, "atS": n, "waitS": n|null}}  (a flyRoute refused: see "Traffic")
                   {"type": "notice", "level": "error", "droneId": n, "message": str}   (e.g. offboard refused)
  client → server  {"type": "command", "id": str, "droneId": n,   (not for config / composeRoute)
                    "action": "claim"|"release"|"takeoff"|"land"|"rtl"|"hold"|"arm"|"disarm"|"goto"|"crash"|"reset"
                              |"returnAlt"|"returnPath"|"config"|"composeRoute"|"flyRoute"|"pauseRoute"|"resumeRoute"|"cancelRoute",
                    "altitudeM"?: number, "lat"?: number, "lon"?: number, "relAltM"?: number,
                    "config"?: {...some SimConfig fields},
                    "points"?: [{"lat", "lon", "relAltM"}, ...],  (returnPath: drone → home)
                    "text"?: str, "context"?: {...},  (composeRoute: the pilot's words, see compose.py)
                    "routeId"?: str, "points"?: [...],  (flyRoute: the route's points, see route.py)
                    "waitS"?: n, "ignoreTraffic"?: bool,  (flyRoute: start later; skip the traffic check)
                    "group"?: {"id", "name", "size", "part"},  (flyRoute: part of a multi-drone mission)
                    "enabled"?: bool, "kind"?: "simulation"|"px4",
                   "home"?: {"lat", "lon", "altM"}}  (setDroneEnabled: see "Drones on and off")
                     Saved routes and schedules (store.py, schedule.py), no PX4 needed: "history"
                     {droneId?, limit?, before?: {startedAt, id}} (viewers too) → "runs" (newest
                     first; "before": the last run of the newer page), "more" (older ones left); "templates" (viewers too) → "templates"; "saveTemplate"
                     {name, plan, replace?}; "deleteTemplate" {templateId}; "schedules" (viewers too)
                     → "schedules", "timeZone"; "scheduleRoute" {droneId, name, plan, points,
                     batteryNeeded, spec}; "pauseSchedule" {scheduleId, paused}; "runSchedule"
                     {scheduleId} → "result" (started|skipped), "note" (fly it now, with the same
                     checks); "deleteSchedule" {scheduleId}. Multi-drone missions (see "Missions"):
                     "checkMission" {parts: [{droneId, points, offsetS}]} → "startsS"; "scheduleMission"
                     {name, plan (kind "multi"), spec, parts: [{droneId, points, batteryNeeded,
                     offsetS}]}. History runs carry "group" (null, or the mission they were part of);
                     without droneId a mission's runs come as one entry (its newest) with "parts".
                   {"type": "velocity", "droneId": n, "forwardMs": n, "rightMs": n, "downMs": n, "yawRateDegS": n}
                     Keyboard flying: body-frame velocity, sent ~10 Hz while keys are held.
                     The bridge switches PX4 to offboard mode and streams the setpoint. If the
                     messages stop, it hovers after VELOCITY_STALE_S and hands back to PX4's
                     Hold mode after OFFBOARD_IDLE_S (e.g. the browser tab was closed).

Drones: the bridge runs one Drone (drone.py) per entry in DRONES, each its own PX4 instance
with its own MAVLink port and MAVSDK server. Everyone logged in sees every drone. A pilot
flies one by taking control first ("claim"); then only they can command it, until they
"release" it, become a viewer, or have had no connection for CLAIM_GRACE_S (a reload keeps
it). A pilot may control several drones; a drone whose pilot is gone keeps flying whatever
PX4 is doing (a route carries on), and its return path goes back to PX4's straight line,
since nobody keeps it up to date. The sim config is shared by all the drones.

Drones on and off: only the first drone is on to start with; a pilot turns another on
("Add a drone" in the app: "setDroneEnabled" with enabled true, kind "simulation"; a real
PX4 is refused for now) or off again (on the ground, flying no route, not flown by someone
else). The setting is shared and kept in the store ("enabledDrones"). A drone that's off
still runs (its PX4 and state carry on, and its status says "enabled": false; the app hides
it), but every command for it is refused until it's turned on, and its schedules skip.
Turning one on with a "home" (picked on the map in the app: the ground there, metres above
sea level, inside the geofence) starts it there: unless it's there already, the bridge
writes the home for its PX4 container (drone.py, HOME_DIR) and resets it, so PX4 starts
again at the new home, and keeps it (resets too) until another is picked.

Missions: a multi-drone mission (plans.py, kind "multi") has a part for each of 2 or 3
drones, each a planned route and how long after the start it sets off. Which drone flies
which part is chosen when it's flown or scheduled. "checkMission" says when each part can
start (at least its offset) so that no part meets another, nor the drones flying now
(traffic.py); the app then starts each part with flyRoute, waiting that long, all with the
same "group". A scheduled one (stored with each part's drone and points) only flies if every
one of its drones is on and passes the same checks as a single schedule; otherwise none fly,
and each part is recorded as skipped, with why ("it needs 3 drones, only 2 are on").

The state matches the frontend's DroneState (src/drone/types.ts) field for field.

Crash and reset: PX4 doesn't know about buildings, so the app detects collisions and
sends "crash": the bridge cuts the motors (flight termination) and PX4's physics drops
the drone. "reset" restarts PX4 (MAVLink shutdown; Docker's restart policy starts it
again), which puts the drone back on the ground at home.

Geofence: on every PX4 (re)connect the bridge uploads the City of Toronto boundary
(FENCE_FILE, produced by `npm run data`) as an inclusion fence and sets a 120 m
ceiling above home, with PX4's Return mode as the breach action. PX4 enforces it
itself, whether or not a browser is connected.

Return height: PX4's Return mode climbs to RTL_RETURN_ALT and flies straight home, not
knowing about buildings. On connect the bridge turns off PX4's return cone (which lets
it return lower near home) and sets a high default (5 m under the ceiling); while the app
is open it sends "returnAlt" with a height that clears the buildings between the drone
and home (it has the City building data). Unlike other commands, "returnAlt" doesn't
interrupt keyboard flying.

Return path: PX4's Return flies straight home, but with RTL_TYPE 2 it follows an uploaded
mission backwards instead. While the app is open it sends "returnPath": a path home from
the drone that goes round buildings too tall to fly over (each leg at its own height, two
points at a spot where the height changes, so PX4 changes height there rather than along
the way). The bridge uploads it as a mission, home first, with the drone's end as the
current item, so PX4's own returns (geofence, low battery, the Return command) follow it
back. It's never changed during a return or landing; an empty path, a PX4 reconnect, or
its pilot giving up control (see "Drones") clears it and PX4 goes back to the straight line (a path from
an old position isn't safe to follow).

Sim config: speeds, battery behaviour, the geofence ceiling and breach action, and what
happens after a return (CONFIG_SPEC) are set from the app's Settings with the "config"
command. The bridge validates them, saves them to CONFIG_FILE (so they survive restarts)
and applies them to PX4's parameters, now and on every PX4 (re)connect. Unlike other
commands, "config" works while PX4 is away (applied when it's back) and doesn't
interrupt keyboard flying.

Setting PX4's parameters: PX4 saves its parameters to a file after every change, and a
change that lands while it's saving makes the save fail its check; once, that froze
PX4's MAVLink for good. The battery drain changes about once a second in flight, so the
bridge never changes parameters the normal way: it sets them as PX4's *defaults* through
the MAVLink shell (`param set-default`), which takes effect straight away and is never
saved. On connect it clears any saved values for these parameters once (`param reset`),
so the defaults apply, and it sets them all again on every connect anyway.

Routes: the app plans and checks a route, then sends "flyRoute" with its points; the bridge
uploads them to PX4 as one mission and starts it (route.py), so PX4 flies the whole route
itself, whether or not the app stays open. The status's "route" says which point PX4 is
flying to ("current" of "total", 0-based) and its state: "waiting" (to start; see "Traffic"), "flying", "paused" ("pauseRoute":
PX4 holds; "resumeRoute" carries on), "done" (the last point reached), or "stopped" (another
command, keyboard flying, or PX4 itself, e.g. a low-battery Return, took over). While a
route is loaded PX4's Return follows it backwards (RTL_TYPE 2), its legs being clear of the
buildings; the return path replaces it once the route is over, and landing clears it.

Traffic: the bridge keeps the drones apart (traffic.py), whoever flies them. A new route is
checked against where the other drones will be (their routes, at the sim config's speeds,
or where they are): one that would meet another is refused with when and with whom, and
the wait that would let it pass ("waitS": null if waiting won't help, e.g. a drone hovering
on the way). Sent again with that "waitS", the route waits (state "waiting", "startsInS"),
is checked again, then starts ("cancelRoute" cancels it meanwhile). The flight home sends "ignoreTraffic": it mustn't be refused.
In the air, every 1/TRAFFIC_HZ s it looks LOOKAHEAD_S ahead for two drones getting within
H_SEP_M sideways and V_SEP_M in height: one gives way (a hovering one, else the one closing
in, else the higher id), stopping and stepping SIDESTEP_M up (down near the ceiling); if
they'd meet within EMERGENCY_S the other stops too. Each carries on (its route, fly-to, or
back to where it was) once the other is past. Keyboard flying is never moved: what would
close on another drone is taken out of the pilot's velocity, and the other drone gives way.
The status's "traffic" says what a drone is doing about it. A pilot's command ends it.

Login: accounts are in the bridge's SQLite file (store.py), managed with users.py in the
container. A login checks the password and returns a session token, which the app saves
and sends back ("resume") to stay logged in. A connection has AUTH_TIMEOUT_S to log in;
repeated wrong passwords for a name lock it for a while (LOGIN_LOCK_*). Roles: a "viewer"
gets the status and drone state but every command and keyboard message is refused; a
"pilot" can fly. Every SESSION_CHECK_S the bridge checks each connection's session is still
there (users.py remove / passwd / logout end it: the socket closes with AUTH_CLOSE_CODE) and
picks up role changes.

Health: plain HTTP GET /healthz on the WebSocket port answers {"ok", "busy", "flying": [names],
"px4": {name: connected}, "nextScheduleS"}: busy while any drone that's on is in the air or
flying (or waiting to fly) a mission. The deploy (deploy/remote-deploy.sh) asks it before
restarting anything; in production only localhost reaches it (Caddy forwards just /ws).

Map keys: the browser needs a Cesium ion token and a Google Map Tiles key to draw the city
(CESIUM_ION_TOKEN, GOOGLE_MAPS_API_KEY). They aren't built into the app: the bridge hands them
over with a good login, so only logged-in users get them ("" when not set).

Origins: with ALLOWED_ORIGINS set, a browser page from anywhere else can't open the
WebSocket (clients sending no Origin, like the smoke tests, still can).

Routes in words: "composeRoute" asks Claude to turn the pilot's text into a step list
(compose.py); the app looks up the places and builds the route. It works without PX4,
and only when the bridge has an ANTHROPIC_API_KEY (the status's "ai" says whether). Each
pilot may ask COMPOSE_PER_HOUR times an hour (default 30), since every request costs money.

Battery: PX4's simulated battery drains at a set rate while armed (SIM_BAT_DRAIN, the
seconds from full to empty) and refills on disarm. By default it stops at 50%, so the
bridge lets it run down to 0% and sets PX4's low-battery responses: a warning at 25%,
Return at 15%, and landing where it is at 5% (BATTERY_*_THR; the app's warnings use the
same levels). PX4's simulation knows nothing about load, so the bridge updates the drain
rate about once a second from what the drone is doing (drain_factor): `batteryMin`
minutes of hovering, less idling on the ground or descending, more climbing or flying fast.
"""

import asyncio
import json
import logging
import math
import os
import time
from http import HTTPStatus

from websockets.asyncio.server import ServerConnection, broadcast, serve
from websockets.exceptions import ConnectionClosed

import compose
import plans
import route
import schedule
import store
import traffic
from drone import RATE_HZ, ROUTE_ACTIVE, Drone, TrafficConflict

# The drones, "id:name:MAVLink address,…" (docker-compose.yml sets three).
DRONES = os.environ.get("DRONES", "1:Drone 1:udpin://0.0.0.0:14540")
# A drone stays with its pilot this long after their last connection closes (a reload keeps it).
CLAIM_GRACE_S = 30.0
TRAFFIC_HZ = 5.0  # in-flight separation checks (see watch_traffic)
# Login (see "Login" in the docstring).
AUTH_TIMEOUT_S = 60.0
AUTH_FAIL_DELAY_S = 1.0
LOGIN_LOCK_FAILS = 5
LOGIN_LOCK_S = 300.0
SESSION_CHECK_S = 5.0
AUTH_CLOSE_CODE = 4001  # closed because the session ended: log in again, don't just reconnect
SCHEDULE_CHECK_S = 5.0  # how often due schedules are looked for
PART_LETTERS = "ABC"  # a multi-drone mission's parts
WS_HOST = os.environ.get("WS_HOST", "0.0.0.0")
WS_PORT = int(os.environ.get("WS_PORT", "8765"))
# Pages allowed to connect (the Origin a browser sends), comma-separated, e.g.
# "https://drone.example.com"; unset: any (development). Clients that send no Origin (the
# smoke tests, scripts) are let through either way: only browsers send one, and the check is
# there so another website can't use a visitor's browser to talk to the bridge.
ALLOWED_ORIGINS = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "").split(",") if o.strip()]
# Plain HTTP on the WebSocket port: GET /healthz (see "Health" in the docstring).
HEALTH_PATH = "/healthz"
MAP_KEYS = {
    "cesiumIonToken": os.environ.get("CESIUM_ION_TOKEN", "").strip(),
    "googleMapsApiKey": os.environ.get("GOOGLE_MAPS_API_KEY", "").strip(),
}
# Sim config (see module docstring): name → (type, min, max, default) for numbers,
# (bool, default) or (tuple of choices, default). The app mirrors this in src/drone/simConfig.ts.
CONFIG_FILE = os.environ.get("CONFIG_FILE", "/config/sim-config.json")
CONFIG_SPEC: dict[str, tuple] = {
    # Speeds, m/s: PX4's MPC_XY_CRUISE (fly-to, routes, Return), MPC_Z_V_AUTO_UP/_DN,
    # MPC_TKO_SPEED, MPC_LAND_SPEED; keyboardMs is the app's keyboard flying speed.
    "cruiseMs": (float, 1.0, 12.0, 5.0),
    "climbMs": (float, 0.5, 8.0, 3.0),
    "descendMs": (float, 0.5, 4.0, 1.5),
    "takeoffMs": (float, 0.5, 5.0, 1.5),
    "landMs": (float, 0.2, 2.0, 0.7),
    "keyboardMs": (float, 1.0, 12.0, 6.0),
    # Battery: minutes of hovering from full to empty; whether the drain follows the load;
    # PX4's levels (BAT_LOW_THR, BAT_CRIT_THR, BAT_EMERGEN_THR) and what it does (COM_LOW_BAT_ACT).
    "batteryMin": (float, 2.0, 60.0, float(os.environ.get("BATTERY_FLIGHT_MIN", "20"))),
    "batteryLoad": (bool, True),
    "batteryLowPct": (float, 5.0, 60.0, 25.0),
    "batteryCriticalPct": (float, 3.0, 50.0, 15.0),
    "batteryEmergencyPct": (float, 1.0, 30.0, 5.0),
    "lowBatteryAction": (("return", "land", "warn"), "return"),
    # Geofence: height ceiling above home (GF_MAX_VER_DIST) and what a breach does (GF_ACTION).
    "ceilingM": (float, 20.0, 500.0, float(os.environ.get("FENCE_CEILING_M", "120"))),
    "fenceAction": (("return", "hold", "land", "warn"), "return"),
    # After Return reaches home: land, or hover there (RTL_LAND_DELAY).
    "afterReturn": (("land", "hover"), "land"),
}


def default_config() -> dict:
    return {k: spec[-1] for k, spec in CONFIG_SPEC.items()}


def validate_config(current: dict, updates: dict) -> dict:
    """`current` with `updates` applied, or ValueError saying what's wrong."""
    if not isinstance(updates, dict):
        raise ValueError("config must be an object")
    new = dict(current)
    for key, value in updates.items():
        spec = CONFIG_SPEC.get(key)
        if spec is None:
            raise ValueError(f"Unknown setting: {key}")
        if spec[0] is bool:
            if not isinstance(value, bool):
                raise ValueError(f"{key} must be true or false")
        elif isinstance(spec[0], tuple):
            if value not in spec[0]:
                raise ValueError(f"{key} must be one of {', '.join(spec[0])}")
        else:
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                raise ValueError(f"{key} must be a number")
            if not spec[1] <= value <= spec[2]:
                raise ValueError(f"{key} must be between {spec[1]:g} and {spec[2]:g}")
            value = float(value)
        new[key] = value
    if not new["batteryLowPct"] > new["batteryCriticalPct"] > new["batteryEmergencyPct"]:
        raise ValueError("Battery levels must go low > critical > emergency")
    return new


def load_config() -> dict:
    """Saved config over the defaults; settings that are missing or no longer valid fall back."""
    config = default_config()
    try:
        with open(CONFIG_FILE, encoding="utf-8") as f:
            saved = json.load(f)
        for key, value in saved.items():
            try:
                config = validate_config(config, {key: value})
            except ValueError as e:
                log.warning("Ignoring saved setting %s: %s", key, e)
    except FileNotFoundError:
        pass
    except Exception as e:  # noqa: BLE001
        log.warning("Could not read %s: %s", CONFIG_FILE, e)
    return config


def save_config(config: dict) -> None:
    try:
        os.makedirs(os.path.dirname(CONFIG_FILE), exist_ok=True)
        tmp = CONFIG_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(config, f, indent=2)
        os.replace(tmp, CONFIG_FILE)
    except Exception as e:  # noqa: BLE001 - still applied, just not kept over a restart
        log.warning("Could not save the sim config to %s: %s", CONFIG_FILE, e)
log = logging.getLogger("bridge")


def parse_drones(spec: str) -> list[tuple[int, str, str]]:
    """DRONES: "id:name:mavlink address,…" → [(id, name, address)]."""
    drones = []
    for part in filter(None, (p.strip() for p in spec.split(","))):
        try:
            drone_id, name, url = part.split(":", 2)
            drones.append((int(drone_id), name.strip(), url.strip()))
        except ValueError:
            raise ValueError(f"Bad DRONES entry {part!r}: expected id:name:address") from None
    ids = [d[0] for d in drones]
    if not drones or len(set(ids)) != len(ids) or min(ids) < 1:
        raise ValueError("DRONES needs at least one drone, with different ids from 1 up")
    return drones


class Bridge:
    """The browser side: logins, who controls which drone, the sim config, and the drones."""

    def __init__(self, drones: list[tuple[int, str, str]]) -> None:
        # Logged-in connections, and who each is logged in as (with the token to recheck).
        self.clients: set[ServerConnection] = set()
        self.sessions: dict[ServerConnection, dict] = {}
        self.store = store.Store()
        self.compose_limit = compose.RateLimit(compose.PER_HOUR)
        if n := self.store.interrupt_open_runs():
            log.info("History: %d route(s) left open by the last run of the bridge, marked interrupted", n)
        # Wrong passwords per user name: (count, time of the last one).
        self.login_fails: dict[str, tuple[int, float]] = {}
        # The sim config, shared by every drone.
        self.config = load_config()
        # Claude, for routes described in words (None without an API key: the feature is off).
        self.ai = compose.make_client()
        self.drones: dict[int, Drone] = {i: Drone(self, i, name, url) for i, name, url in drones}
        # Which drones are on ("Add a drone" in the app; shared by everyone). The first is always
        # on. One that's off keeps its PX4 running, but the app hides it and it takes no commands.
        self.first_id = min(self.drones)
        saved = self.store.setting("enabledDrones", [self.first_id])
        self.enabled: set[int] = {i for i in saved if i in self.drones} | {self.first_id}
        # Who controls each drone: {drone id: {"user": name, "awaySince": monotonic time or None}}.
        self.claims: dict[int, dict] = {}
        # Scheduled routes (schedule.py) that are due are started from watch_schedules.
        # Shared local frame for separation checks: city hall, where the homes are.
        self.frame = traffic.Frame(43.65255, -79.38330)

    # --- sim config -------------------------------------------------------------

    async def update_config(self, updates: dict) -> None:
        """A pilot changed settings: check, save and apply them to every drone PX4 is up for."""
        self.config = validate_config(self.config, updates)
        save_config(self.config)
        for d in self.drones.values():
            d.geofence["ceilingM"] = self.config["ceilingM"]
        await asyncio.gather(*(d.apply_config() for d in self.drones.values() if d.px4_connected))
        self.broadcast_status()

    # --- messages to the app ------------------------------------------------------

    def notify(self, ws: ServerConnection, drone_id: int, message: str) -> None:
        text = json.dumps({"type": "notice", "level": "error", "droneId": drone_id, "message": message})
        asyncio.create_task(self.safe_send(ws, text))

    def broadcast_notice(self, drone_id: int, message: str) -> None:
        broadcast(self.clients, json.dumps({"type": "notice", "level": "error", "droneId": drone_id, "message": message}))

    async def safe_send(self, ws: ServerConnection, text: str) -> None:
        try:
            await ws.send(text)
        except ConnectionClosed:
            pass

    def status_message(self) -> str:
        drones = []
        for d in self.drones.values():
            claim = self.claims.get(d.id)
            drones.append({**d.status(), "controller": claim["user"] if claim else None, "enabled": d.id in self.enabled})
        return json.dumps({"type": "status", "drones": drones, "config": self.config, "ai": self.ai is not None})

    def broadcast_status(self) -> None:
        broadcast(self.clients, self.status_message())

    async def broadcast_state(self) -> None:
        interval = 1 / RATE_HZ
        while True:
            if self.clients:
                for d in self.drones.values():
                    state = d.state()
                    if state is not None:
                        broadcast(self.clients, json.dumps({"type": "state", "droneId": d.id, "state": state}, allow_nan=False))
            await asyncio.sleep(interval)

    # --- who controls which drone ---------------------------------------------------

    def user_of(self, ws: ServerConnection) -> dict:
        return self.sessions.get(ws, {}).get("user", {})

    def can_fly(self, ws: ServerConnection) -> bool:
        return self.user_of(ws).get("role") == "pilot"

    def controls(self, ws: ServerConnection, drone: Drone) -> bool:
        claim = self.claims.get(drone.id)
        return self.can_fly(ws) and claim is not None and claim["user"] == self.user_of(ws).get("name")

    def claim(self, ws: ServerConnection, drone: Drone) -> None:
        name = self.user_of(ws)["name"]
        claim = self.claims.get(drone.id)
        if claim and claim["user"] != name:
            raise ValueError(f"{claim['user']} is flying {drone.name}")
        self.claims[drone.id] = {"user": name, "awaySince": None}
        log.info("%s took control of %s", name, drone.name)
        self.broadcast_status()

    def release(self, drone: Drone, why: str) -> None:
        claim = self.claims.pop(drone.id, None)
        if not claim:
            return
        log.info("%s gave up %s (%s)", claim["user"], drone.name, why)
        if drone.offboard_active:
            drone.velocity = (0.0, 0.0, 0.0, 0.0)  # their keyboard flying stops: hover, then Hold
        if drone.px4_connected and drone.return_path_points:
            # Nobody keeps its path home up to date as it moves: back to PX4's straight line.
            asyncio.create_task(drone.clear_return_path())
        self.broadcast_status()

    def user_connections(self, name: str) -> int:
        return sum(1 for ws in self.clients if self.user_of(ws).get("name") == name)

    def mark_claims(self, name: str, away: bool) -> None:
        """A user's last connection went (claims start running out) or one came back."""
        for claim in self.claims.values():
            if claim["user"] == name:
                claim["awaySince"] = time.monotonic() if away else None

    # --- logging in ---------------------------------------------------------------

    async def login(self, msg: dict) -> tuple[dict, str | None]:
        """Checks a login or resume message: (auth reply, token). Raises ValueError to refuse."""
        if msg.get("type") == "resume":
            user = self.store.session_user(msg.get("token"), extend=True)
            if not user:
                raise ValueError("Your login has expired: log in again")
            return {"type": "auth", "ok": True, "user": user, "mapKeys": MAP_KEYS}, msg["token"]
        name = str(msg.get("username") or "").strip().lower()
        password = msg.get("password")
        if not name or not isinstance(password, str) or not password:
            raise ValueError("Enter your user name and password")
        fails, last = self.login_fails.get(name, (0, 0.0))
        if fails >= LOGIN_LOCK_FAILS and time.monotonic() - last < LOGIN_LOCK_S:
            raise ValueError(f"Too many wrong passwords: try again in {LOGIN_LOCK_S / 60:.0f} minutes")
        ok = await asyncio.to_thread(store.check_password, password[: store.MAX_PASSWORD_LEN], self.store.password_hash(name))
        if not ok:
            self.login_fails[name] = (1 if fails >= LOGIN_LOCK_FAILS else fails + 1, time.monotonic())
            log.info("Login refused for %r", name)
            raise ValueError("Wrong user name or password")
        self.login_fails.pop(name, None)
        token, user = self.store.start_session(name)
        log.info("Login: %s (%s)", user["name"], user["role"])
        return {"type": "auth", "ok": True, "user": user, "token": token, "mapKeys": MAP_KEYS}, token

    async def authenticate(self, ws: ServerConnection) -> bool:
        """Waits for a good login or resume; False if the connection closed or ran out of time."""
        try:
            async with asyncio.timeout(AUTH_TIMEOUT_S):
                async for raw in ws:
                    try:
                        msg = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(msg, dict):
                        continue
                    if msg.get("type") in ("login", "resume"):
                        try:
                            reply, token = await self.login(msg)
                        except ValueError as e:
                            await asyncio.sleep(AUTH_FAIL_DELAY_S)  # slows guessing
                            await ws.send(json.dumps({"type": "auth", "ok": False, "error": str(e)}))
                            continue
                        self.sessions[ws] = {"user": reply["user"], "token": token}
                        await ws.send(json.dumps(reply))
                        return True
                    if msg.get("type") == "command":
                        await ws.send(json.dumps({"type": "ack", "id": msg.get("id"), "ok": False, "error": "Log in first"}))
        except TimeoutError:
            await ws.close(AUTH_CLOSE_CODE, "Log in first")
        except ConnectionClosed:
            pass
        return False

    async def watch_sessions(self) -> None:
        """
        Signs out connections whose session ended (users.py), picks up role changes (a viewer
        loses their drones), and frees drones whose pilot has been gone CLAIM_GRACE_S.
        """
        while True:
            await asyncio.sleep(SESSION_CHECK_S)
            for ws, sess in list(self.sessions.items()):
                user = self.store.session_user(sess["token"])
                if user is None:
                    log.info("Session ended for %s: signing them out", sess["user"]["name"])
                    asyncio.create_task(ws.close(AUTH_CLOSE_CODE, "Signed out"))
                elif user["role"] != sess["user"]["role"]:
                    log.info("%s is now a %s", user["name"], user["role"])
                    sess["user"] = user
                    await self.safe_send(ws, json.dumps({"type": "auth", "ok": True, "user": user}))
            now = time.monotonic()
            roles = {s["user"]["name"]: s["user"]["role"] for s in self.sessions.values()}
            for drone_id, claim in list(self.claims.items()):
                drone = self.drones[drone_id]
                if roles.get(claim["user"], "pilot") != "pilot":
                    self.release(drone, "now a viewer")
                elif claim["awaySince"] is not None and now - claim["awaySince"] > CLAIM_GRACE_S:
                    self.release(drone, f"gone for {CLAIM_GRACE_S:.0f} s")

    async def watch_traffic(self) -> None:
        """
        Keeps the drones apart in flight (traffic.py), TRAFFIC_HZ: for a pair heading for each
        other one gives way (stops and steps up or down); with a meeting very close, the other
        stops too. Each carries on once the other has passed. Keyboard flying is filtered instead
        (Drone.keep_clear), so it's never moved; the other drone gives way to it.
        """
        while True:
            await asyncio.sleep(1 / TRAFFIC_HZ)
            try:
                self.check_traffic()
            except Exception:  # noqa: BLE001 - never let the guard die
                log.exception("Traffic check failed")

    def check_traffic(self) -> None:
        tracked = {d.id: d for d in self.drones.values() if d.tracked}
        now = time.monotonic()
        motion = {i: d.local() for i, d in tracked.items()}
        in_conflict: set[int] = set()
        for a, b, ttc in traffic.conflicts(motion):
            da, db = tracked[a], tracked[b]
            if not (da.s["inAir"] or db.s["inAir"]):
                continue
            in_conflict.update((a, b))
            y = traffic.who_yields(a, *motion[a], b, *motion[b])
            yielder, other = (da, db) if y == a else (db, da)
            if not yielder.s["inAir"] or yielder.offboard_active:
                yielder, other = other, yielder
            if not yielder.s["inAir"] or yielder.offboard_active:
                continue  # nothing the guard can move: keyboard flying is filtered instead
            if yielder.traffic is None:
                asyncio.create_task(yielder.give_way(other.id))
            if (
                ttc < traffic.EMERGENCY_S
                and other.traffic is None
                and other.s["inAir"]
                and not other.offboard_active
                and traffic.closing_speed(motion[other.id][0], motion[other.id][1], motion[yielder.id][0]) > traffic.CLOSING_MS
            ):
                asyncio.create_task(other.stop_for(yielder.id))
        for d in tracked.values():
            t = d.traffic
            if t is None or d.id in in_conflict:
                d.traffic_clear_since = None
                continue
            o = tracked.get(t["with"])
            if o is not None and not traffic.has_passed(*motion[d.id], *motion[o.id], stepped=t["action"] == "climbing"):
                d.traffic_clear_since = None
                continue
            if d.traffic_clear_since is None:
                d.traffic_clear_since = now
            elif now - d.traffic_clear_since >= traffic.CLEAR_S:
                d.traffic_clear_since = None
                asyncio.create_task(d.carry_on())

    # --- connections ------------------------------------------------------------

    # --- scheduled routes (schedule.py) ----------------------------------------------

    async def watch_schedules(self) -> None:
        """Starts (or skips) the scheduled routes that are due, every few seconds."""
        while True:
            await asyncio.sleep(SCHEDULE_CHECK_S)
            now = time.time()
            try:
                due = self.store.due_schedules(now)
            except Exception as e:  # noqa: BLE001
                log.warning("Couldn't read the schedules: %s", e)
                continue
            for sc in due:
                try:
                    await self.run_schedule(sc, now)
                except Exception:  # noqa: BLE001 - one bad schedule mustn't stop the others
                    log.exception("Schedule %s failed", sc["id"])

    async def run_schedule(self, sc: dict, now: float, by_hand: bool = False) -> tuple[str, str | None]:
        """
        One run of a schedule: the checks, then the route (waiting for another drone if it must),
        or a skip. by_hand: "Fly it now" (the next time stays). Returns ("started"|"skipped", note).
        """
        if sc.get("parts"):
            return await self.run_mission_schedule(sc, now, by_hand)
        drone = self.drones.get(sc["droneId"])
        due = now if by_hand else sc["nextAt"] / 1000
        user = sc["createdBy"]
        tag = {"id": sc["id"], "name": sc["name"]}
        reason = None
        note = None
        if drone is None:
            reason = f"there's no drone {sc['droneId']}"
        elif now - due > schedule.MISSED_AFTER_S:
            reason = f"missed: the bridge wasn't running at {schedule.clock(due)}"
        elif drone.id not in self.enabled:
            reason = f"{drone.name} is turned off"
        else:
            points = self.store.schedule_points(sc["id"])
            claim = self.claims.get(drone.id)
            controller = claim["user"] if claim and claim["user"] != user else None
            reason = schedule.preflight(drone.preflight_state(points[0], sc["batteryNeeded"], controller))
            if not reason:
                msg = {"points": points, "plan": sc["plan"], "routeId": f"schedule-{sc['id']}-{int(due)}"}
                try:
                    try:
                        await drone.fly_route(msg, user, tag)
                    except TrafficConflict as e:
                        if not e.wait_s:
                            raise
                        await drone.fly_route({**msg, "waitS": e.wait_s}, user, tag)
                        note = f"waited {e.wait_s:.0f} s for {self.drones[e.other_id].name}"
                except Exception as e:  # noqa: BLE001
                    reason = f"it couldn't start: {e}"
        name = drone.name if drone else f"Drone {sc['droneId']}"
        if reason:
            battery = drone.s["battery"] if drone else None
            self.store.skipped_run(sc["droneId"], name, user, sc["plan"], battery, tag, reason)
            self.store.schedule_ran(sc["id"], due, "skipped", reason, now, advance=not by_hand)
            log.info("Scheduled route %r on %s skipped: %s", sc["name"], name, reason)
            if drone:
                self.broadcast_notice(drone.id, f"Scheduled mission “{sc['name']}” skipped: {reason}")
            return "skipped", reason
        self.store.schedule_ran(sc["id"], due, "started", note, now, advance=not by_hand)
        log.info("Scheduled route %r started on %s%s%s", sc["name"], name, " by hand" if by_hand else "", f" ({note})" if note else "")
        return "started", note

    async def run_mission_schedule(self, sc: dict, now: float, by_hand: bool) -> tuple[str, str | None]:
        """
        One run of a multi-drone schedule: every part's drone must be on and pass the checks, or
        none flies (skipped, in the history as one mission). Then each part starts its offset
        after the first, later still if another drone is in the way.
        """
        parts = self.store.schedule_parts(sc["id"]) or []
        due = now if by_hand else sc["nextAt"] / 1000
        user = sc["createdBy"]
        tag = {"id": sc["id"], "name": sc["name"]}
        group = {"id": f"schedule-{sc['id']}-{int(due)}", "name": sc["name"], "size": len(parts)}
        drones = [self.drones.get(p["droneId"]) for p in parts]
        reason = None
        if now - due > schedule.MISSED_AFTER_S:
            reason = f"missed: the bridge wasn't running at {schedule.clock(due)}"
        elif missing := [p["droneId"] for p, d in zip(parts, drones) if d is None]:
            reason = f"there's no drone {missing[0]}"
        elif off := [d for d in drones if d.id not in self.enabled]:
            on = len(parts) - len(off)
            names = " and ".join(d.name for d in off)
            reason = f"it needs {len(parts)} drones, only {on} {'is' if on == 1 else 'are'} on ({names} {'is' if len(off) == 1 else 'are'} off)"
        else:
            for d, p in zip(drones, parts):
                claim = self.claims.get(d.id)
                controller = claim["user"] if claim and claim["user"] != user else None
                if r := schedule.preflight(d.preflight_state(p["points"][0], p["batteryNeeded"], controller)):
                    reason = f"{d.name}: {r}"
                    break
        if reason:
            for i, (d, p) in enumerate(zip(drones, parts)):
                name = d.name if d else f"Drone {p['droneId']}"
                self.store.skipped_run(p["droneId"], name, user, p["plan"], d.s["battery"] if d else None, tag, reason, {**group, "part": i})
            self.store.schedule_ran(sc["id"], due, "skipped", reason, now, advance=not by_hand)
            log.info("Scheduled mission %r skipped: %s", sc["name"], reason)
            for d in drones:
                if d and d.id in self.enabled:
                    self.broadcast_notice(d.id, f"Scheduled mission “{sc['name']}” skipped: {reason}")
            return "skipped", reason
        notes, started = [], 0
        for i, (d, p) in enumerate(zip(drones, parts)):
            msg = {"points": p["points"], "plan": p["plan"], "routeId": f"schedule-{sc['id']}-{int(due)}-{i}",
                   "group": {**group, "part": i}, "waitS": p.get("offsetS") or 0}
            try:
                try:
                    await d.fly_route(msg, user, tag)
                except TrafficConflict as e:
                    if not e.wait_s:
                        raise
                    await d.fly_route({**msg, "waitS": e.wait_s}, user, tag)
                    notes.append(f"{d.name} waited for {self.drones[e.other_id].name}")
                started += 1
            except Exception as e:  # noqa: BLE001 - the others still fly
                why = f"it couldn't start: {e}"
                self.store.skipped_run(d.id, d.name, user, p["plan"], d.s["battery"], tag, why, {**group, "part": i})
                notes.append(f"{d.name} didn't start: {e}")
        note = "; ".join(notes) or None
        result = "started" if started else "skipped"
        self.store.schedule_ran(sc["id"], due, result, note, now, advance=not by_hand)
        log.info("Scheduled mission %r %s (%d of %d drones)%s", sc["name"], result, started, len(parts), f": {note}" if note else "")
        return result, note

    def mission_parts(self, raw, on_ground: bool = False) -> list[dict]:
        """A multi-drone mission's parts as the app sends them, checked: each a drone that's on, its points and offset."""
        if not isinstance(raw, list) or not 2 <= len(raw) <= plans.MAX_PARTS:
            raise ValueError(f"A multi-drone mission has 2 to {plans.MAX_PARTS} parts")
        parts, seen = [], set()
        for i, p in enumerate(raw):
            if not isinstance(p, dict):
                raise ValueError("Bad part in the mission")
            d = self.drones.get(p.get("droneId"))
            if d is None:
                raise ValueError(f"Part {PART_LETTERS[i]}: unknown drone {p.get('droneId')}")
            if d.id in seen:
                raise ValueError(f"{d.name} has two parts: each part needs its own drone")
            seen.add(d.id)
            if d.id not in self.enabled:
                raise ValueError(f"{d.name} is turned off: add it first")
            if not d.have_position:
                raise ValueError(f"No position for {d.name} yet")
            s = d.s
            if on_ground and s["inAir"]:
                raise ValueError(f"Land {d.name} first: a scheduled mission starts from where it's on the ground")
            points = route.parse_points(p.get("points"), {"lat": s["lat"], "lon": s["lon"], "inAir": s["inAir"]}, self.config["ceilingM"])
            offset = p.get("offsetS") or 0
            if isinstance(offset, bool) or not isinstance(offset, (int, float)) or not 0 <= offset <= plans.MAX_OFFSET_S:
                raise ValueError(f"offsetS must be 0 to {plans.MAX_OFFSET_S:.0f} s")
            parts.append({"drone": d, "points": points, "offsetS": float(offset), "raw": p})
        return parts

    def mission_starts(self, parts: list[dict], with_traffic: bool = True) -> list[float]:
        """
        When each part can start (seconds after the first) so no part meets another, nor (with
        traffic) the other drones as they fly now. Raises ValueError if waiting can't clear one.
        """
        ids = {p["drone"].id for p in parts}
        others = {d.id: d.timeline() for d in self.drones.values() if d.id not in ids and d.tracked} if with_traffic else {}
        timelines = [p["drone"].route_timeline(p["points"]) for p in parts]
        starts = traffic.mission_starts(timelines, others, [p["offsetS"] for p in parts])
        if isinstance(starts, int):
            p = parts[starts]
            raise ValueError(
                f"Part {PART_LETTERS[starts]} ({p['drone'].name}) would meet another drone however long it waited: change its path or height"
            )
        return starts

    def add_mission_schedule(self, ws: ServerConnection, msg: dict) -> dict:
        """A pilot scheduled a multi-drone mission: each part from where its drone is now, on the ground."""
        plan = plans.clean_plan(msg.get("plan"))
        if plan["kind"] != "multi":
            raise ValueError("Only a multi-drone mission can be scheduled this way")
        parts = self.mission_parts(msg.get("parts"), on_ground=True)
        if len(parts) != len(plan["parts"]):
            raise ValueError("The mission and its drones don't match")
        stored = []
        for i, p in enumerate(parts):
            d, raw, pts = p["drone"], p["raw"], p["points"]
            if pts[0]["action"] != "takeoff" or schedule.distance_m(d.s["lat"], d.s["lon"], pts[0]["lat"], pts[0]["lon"]) > schedule.START_RADIUS_M:
                raise ValueError(f"Part {PART_LETTERS[i]} must take off from where {d.name} is")
            need = raw.get("batteryNeeded")
            if isinstance(need, bool) or not isinstance(need, (int, float)) or not 0 < need <= 1:
                raise ValueError("batteryNeeded must be over 0 and at most 1")
            stored.append({"droneId": d.id, "plan": plan["parts"][i]["plan"], "points": raw["points"], "batteryNeeded": float(need),
                           "offsetS": p["offsetS"]})
        # The parts against each other (other drones' flights now say nothing about later).
        for s, start in zip(stored, self.mission_starts(parts, with_traffic=False)):
            s["offsetS"] = start
        spec = schedule.clean_spec(msg.get("spec"))
        user = self.sessions[ws]["user"]["name"]
        first = stored[0]
        sc = self.store.add_schedule(msg.get("name"), first["droneId"], plan, first["points"], first["batteryNeeded"], spec, user,
                                     parts=stored)
        log.info("Scheduled mission %r on %s, %s, by %s", sc["name"], ", ".join(p["drone"].name for p in parts), schedule.describe(spec), user)
        return sc

    def set_drone_enabled(self, ws: ServerConnection, drone: Drone, on: bool, kind, home=None) -> None:
        """
        Turn a drone on ("Add a drone": a simulated one; real PX4 isn't supported yet) or off.
        Turning one on at a home (picked in the app) restarts its PX4 there, unless it's there already.
        """
        user = self.user_of(ws)["name"]
        if on:
            if kind == "px4":
                raise ValueError("Real PX4 drones can't be added yet: add a simulated one")
            if kind != "simulation":
                raise ValueError("Add a simulated drone")
            if drone.id in self.enabled:
                return
            move = None
            if home is not None:
                try:
                    fence = drone.load_fence_points()
                except (OSError, ValueError, KeyError):
                    fence = None
                move = route.parse_home(home, fence)
                if not drone.check_move_home(*move):
                    move = None
            self.enabled.add(drone.id)
            if move:
                task = asyncio.create_task(drone.move_home(*move))
                task.add_done_callback(lambda t: t.cancelled() or not t.exception() or log.error("%s: moving home failed: %s", drone.name, t.exception()))
        else:
            if drone.id == self.first_id:
                raise ValueError(f"{drone.name} is always on")
            if drone.id not in self.enabled:
                return
            if drone.s["inAir"] or (drone.route and drone.route["state"] in (*ROUTE_ACTIVE, "waiting")):
                raise ValueError(f"Land {drone.name} first")
            claim = self.claims.get(drone.id)
            if claim and claim["user"] != user:
                raise ValueError(f"{claim['user']} is flying {drone.name}")
            self.enabled.discard(drone.id)
            if claim:
                self.release(drone, "turned off")
        self.store.set_setting("enabledDrones", sorted(self.enabled))
        log.info("%s turned %s %s", user, drone.name, "on" if on else "off")
        self.broadcast_status()

    def add_schedule(self, ws: ServerConnection, drone: Drone | None, msg: dict) -> dict:
        """A pilot scheduled the route planned for a drone on the ground, from where it is."""
        if drone is None:
            raise ValueError(f"Unknown drone: {msg.get('droneId')}")
        if drone.id not in self.enabled:
            raise ValueError(f"{drone.name} is turned off: add it first")
        s = drone.s
        if not drone.have_position:
            raise ValueError(f"No position for {drone.name} yet")
        if s["inAir"]:
            raise ValueError(f"Land {drone.name} first: a scheduled mission starts from where it's on the ground")
        plan = plans.clean_plan(msg.get("plan"))
        plan.pop("source", None)  # a schedule is its own mission, not "flown again"
        if plan["kind"] != "route":
            raise ValueError("Only a planned mission can be scheduled")
        points = route.parse_points(msg.get("points"), {"lat": s["lat"], "lon": s["lon"], "inAir": False}, self.config["ceilingM"])
        if points[0]["action"] != "takeoff" or schedule.distance_m(s["lat"], s["lon"], points[0]["lat"], points[0]["lon"]) > schedule.START_RADIUS_M:
            raise ValueError("A scheduled mission must take off from where the drone is")
        need = msg.get("batteryNeeded")
        if isinstance(need, bool) or not isinstance(need, (int, float)) or not 0 < need <= 1:
            raise ValueError("batteryNeeded must be over 0 and at most 1")
        spec = schedule.clean_spec(msg.get("spec"))
        user = self.sessions[ws]["user"]["name"]
        sc = self.store.add_schedule(msg.get("name"), drone.id, plan, msg["points"], float(need), spec, user)
        log.info("Scheduled %r on %s, %s, by %s", sc["name"], drone.name, schedule.describe(spec), user)
        return sc

    async def handle_client(self, ws: ServerConnection) -> None:
        if not await self.authenticate(ws):
            self.sessions.pop(ws, None)
            return
        self.clients.add(ws)
        user = self.sessions[ws]["user"]
        self.mark_claims(user["name"], away=False)
        log.info("Client connected: %s (%d total)", user["name"], len(self.clients))
        try:
            await ws.send(self.status_message())
            async for raw in ws:
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue
                if msg.get("type") == "command":
                    asyncio.create_task(self.handle_command(ws, msg))
                elif msg.get("type") == "velocity":
                    drone = self.drones.get(msg.get("droneId"))
                    if drone and self.controls(ws, drone):
                        drone.on_velocity(ws, msg)
                elif msg.get("type") == "logout":
                    self.store.end_session(self.sessions[ws]["token"])
                    log.info("Logout: %s", user["name"])
                    await ws.close(AUTH_CLOSE_CODE, "Logged out")
                    break
        except ConnectionClosed:
            pass
        finally:
            self.clients.discard(ws)
            self.sessions.pop(ws, None)
            log.info("Client disconnected: %s (%d left)", user["name"], len(self.clients))
            if not self.user_connections(user["name"]):
                self.mark_claims(user["name"], away=True)

    async def handle_command(self, ws: ServerConnection, msg: dict) -> None:
        action = str(msg.get("action", ""))
        reply = {"type": "ack", "id": msg.get("id"), "ok": True, "error": None}
        drone = self.drones.get(msg.get("droneId"))
        try:
            if action == "history":
                # Reading, for everyone logged in (viewers too).
                drone_id = msg.get("droneId") if isinstance(msg.get("droneId"), int) else None
                limit = msg.get("limit") if isinstance(msg.get("limit"), int) else 50
                b = msg.get("before")
                before = None
                if isinstance(b, dict) and isinstance(b.get("startedAt"), int) and isinstance(b.get("id"), int):
                    before = (b["startedAt"], b["id"])
                # One more than asked for, to say whether there's an older page.
                runs = self.store.runs(min(limit, store.HISTORY_LIMIT - 1) + 1, drone_id, before)
                reply["runs"] = runs[: min(limit, store.HISTORY_LIMIT - 1)]
                reply["more"] = len(runs) > len(reply["runs"])
            elif action == "templates":
                reply["templates"] = self.store.templates()
            elif action == "schedules":
                reply["schedules"] = self.store.schedules()
                reply["timeZone"] = schedule.TZ_NAME
            elif not self.can_fly(ws):
                raise ValueError("You're logged in as a viewer: you can watch, not fly")
            elif action == "saveTemplate":
                plan = plans.clean_plan(msg.get("plan"))
                plan.pop("source", None)  # saved as its own mission
                if plan["kind"] not in ("route", "multi"):
                    raise ValueError("Only a planned mission can be saved")
                user = self.sessions[ws]["user"]["name"]
                reply["template"] = self.store.save_template(msg.get("name"), plan, user, msg.get("replace") is True)
                log.info("Saved route %r (%s) by %s", reply["template"]["name"], ", ".join(plans.stop_names(plan)), user)
            elif action == "deleteTemplate":
                self.store.delete_template(msg.get("templateId"))
                log.info("Saved route %s deleted by %s", msg.get("templateId"), self.sessions[ws]["user"]["name"])
            elif action == "scheduleRoute":
                reply["schedule"] = self.add_schedule(ws, drone, msg)
            elif action == "scheduleMission":
                reply["schedule"] = self.add_mission_schedule(ws, msg)
            elif action == "checkMission":
                # Planning, not flying: when each part can start so that none meets another.
                reply["startsS"] = self.mission_starts(self.mission_parts(msg.get("parts")))
            elif action == "pauseSchedule":
                reply["schedule"] = self.store.set_schedule_enabled(msg.get("scheduleId"), msg.get("paused") is not True)
                log.info("Schedule %s %s by %s", msg.get("scheduleId"), "paused" if msg.get("paused") is True else "resumed",
                         self.sessions[ws]["user"]["name"])
            elif action == "runSchedule":
                # "Fly it now": the same checks and history as at its time; the next time stays.
                sc = self.store.schedule(msg.get("scheduleId"))
                log.info("Schedule %r flown now by %s", sc["name"], self.sessions[ws]["user"]["name"])
                reply["result"], reply["note"] = await self.run_schedule(sc, time.time(), by_hand=True)
            elif action == "deleteSchedule":
                self.store.delete_schedule(msg.get("scheduleId"))
                log.info("Schedule %s deleted by %s", msg.get("scheduleId"), self.sessions[ws]["user"]["name"])
            elif action == "config":
                # A setting, not a flight command: works without PX4, leaves keyboard flying alone.
                await self.update_config(msg.get("config"))
                log.info("Sim config changed: %s", ", ".join(sorted(msg["config"])))
            elif action == "composeRoute":
                # Planning, not flying: works without PX4 or a drone. Each request costs money.
                self.compose_limit.take(self.sessions[ws]["user"]["name"])
                try:
                    reply["plan"] = await compose.compose_route(self.ai, msg.get("text"), msg.get("context"))
                except compose.ComposeError:
                    raise
                except Exception as e:  # noqa: BLE001
                    log.exception("composeRoute failed")
                    raise ValueError(f"Couldn't plan that: {e}") from None
            elif drone is None:
                raise ValueError(f"Unknown drone: {msg.get('droneId')}")
            elif action == "setDroneEnabled":
                self.set_drone_enabled(ws, drone, msg.get("enabled") is True, msg.get("kind", "simulation"), msg.get("home"))
            elif drone.id not in self.enabled:
                raise ValueError(f"{drone.name} is turned off: add it first")
            elif action == "claim":
                self.claim(ws, drone)
            elif action == "release":
                if self.controls(ws, drone):
                    self.release(drone, "released")
            elif not self.controls(ws, drone):
                claim = self.claims.get(drone.id)
                raise ValueError(f"{claim['user']} is flying {drone.name}" if claim else f"Take control of {drone.name} first")
            elif not drone.px4_connected:
                raise ValueError(f"PX4 is not connected for {drone.name}")
            else:
                level = log.debug if action in ("returnAlt", "returnPath") else log.info
                level("Command for %s: %s", drone.name, action)
                await drone.run_command(action, msg, self.sessions[ws]["user"]["name"])
        except Exception as e:  # noqa: BLE001 - report the refusal (PX4's or ours) back to the user
            if isinstance(e, TrafficConflict):
                reply["traffic"] = e.detail()
            if not isinstance(e, (ValueError, compose.ComposeError)):
                log.warning("Command %s failed: %s", action, e)
            reply.update(ok=False, error=str(e))
        try:
            await ws.send(json.dumps(reply))
        except ConnectionClosed:
            pass


    def health(self) -> dict:
        """For the deploy and uptime checks (GET /healthz): up, and whether a restart now would hurt."""
        flying = [
            d.name
            for d in self.drones.values()
            if d.id in self.enabled and (d.s["inAir"] or (d.route and d.route["state"] in (*ROUTE_ACTIVE, "waiting")))
        ]
        upcoming = [s["nextAt"] for s in self.store.schedules() if s["enabled"] and s["nextAt"] is not None]
        next_s = round(min(upcoming) / 1000 - time.time()) if upcoming else None
        return {
            "ok": True,
            "busy": bool(flying),
            "flying": flying,
            "px4": {d.name: d.px4_connected for d in self.drones.values() if d.id in self.enabled},
            "nextScheduleS": next_s,
        }


def process_request(bridge: "Bridge"):
    """Answers GET /healthz as plain HTTP; anything else goes on to the WebSocket handshake."""

    def handle(connection: ServerConnection, request):
        if request.path.split("?")[0] == HEALTH_PATH:
            response = connection.respond(HTTPStatus.OK, json.dumps(bridge.health()) + "\n")
            del response.headers["Content-Type"]
            response.headers["Content-Type"] = "application/json"
            return response
        return None

    return handle


async def main() -> None:
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
    bridge = Bridge(parse_drones(DRONES))
    if bridge.store.user_count() == 0:
        log.warning("No users yet, so nobody can log in. Add one: docker compose exec bridge python users.py add NAME")
    origins = [*ALLOWED_ORIGINS, None] if ALLOWED_ORIGINS else None
    if origins:
        log.info("Accepting browsers from %s", ", ".join(ALLOWED_ORIGINS))
    async with serve(bridge.handle_client, WS_HOST, WS_PORT, origins=origins, process_request=process_request(bridge)):
        log.info("WebSocket listening on ws://%s:%d", WS_HOST, WS_PORT)
        asyncio.create_task(bridge.watch_sessions())
        asyncio.create_task(bridge.watch_traffic())
        asyncio.create_task(bridge.watch_schedules())
        for d in bridge.drones.values():
            await d.run_px4()
        await bridge.broadcast_state()


if __name__ == "__main__":
    asyncio.run(main())
