"""
One drone: a PX4 SITL instance the bridge talks to over MAVLink (MAVSDK), with its telemetry,
commands, routes, keyboard flying, return home, geofence, battery and reset. bridge.py runs
one per configured drone (DRONES) and handles the browser side: logins, who controls which
drone, the shared sim config, and passing messages to the right drone.

See bridge.py's docstring for how each part works (geofence, return home, routes, battery…).
"""

import asyncio
import json
import logging
import math
import os
import time

from mavsdk_grpc import System
from mavsdk_grpc.geofence import FenceType, GeofenceData, Point, Polygon
from mavsdk_grpc.mission import MissionItem, MissionPlan
from mavsdk_grpc.offboard import VelocityBodyYawspeed
from mavsdk_grpc.shell import Device
from websockets.asyncio.server import ServerConnection

import plans
import route
import traffic

log = logging.getLogger("bridge")


# Why a route stopped (stop_route's reason, usually the command that took over), for the history.
STOP_REASONS = {
    "land": "landed by the pilot",
    "rtl": "sent home by the pilot",
    "hold": "the pilot took over",
    "goto": "the pilot flew it elsewhere",
    "takeoff": "the pilot took off again",
    "keyboard": "keyboard flying took over",
    "flyRoute": "another mission replaced it",
    "crash": "it hit a building",
    "reset": "it was reset",
    "arm": "the pilot armed it",
    "disarm": "the pilot disarmed it",
}




class TrafficConflict(ValueError):
    """A route that would meet another drone: who, when, and how long a wait would clear it."""

    def __init__(self, other_name: str, other_id: int, at_s: float, wait_s: float | None) -> None:
        self.other_id, self.at_s, self.wait_s = other_id, at_s, wait_s
        advice = (
            f"Start it in {_duration(wait_s)} to let it pass, or plan it at another height."
            if wait_s is not None
            else "Waiting won't help: plan it at another height or another way."
        )
        super().__init__(f"That mission meets {other_name} about {_duration(at_s)} in. {advice}")

    def detail(self) -> dict:
        return {"droneId": self.other_id, "atS": round(self.at_s), "waitS": self.wait_s}


def _duration(s: float) -> str:
    s = round(s)
    return f"{s // 60} min {s % 60:02d} s" if s >= 60 else f"{s} s"


class DroneLog(logging.LoggerAdapter):
    """Log lines start with the drone's name."""

    def process(self, msg, kwargs):
        return f"[{self.extra['drone']}] {msg}", kwargs

# Drone N's MAVSDK server listens for gRPC on this + N.
MAVSDK_PORT_BASE = 50050
RATE_HZ = float(os.environ.get("STATE_RATE_HZ", "20"))
DEFAULT_TAKEOFF_ALT_M = 30.0
# PX4 counts as connected while its telemetry keeps arriving.
TELEMETRY_TIMEOUT_S = 3.0
# Keyboard (offboard velocity) limits and timeouts.
MAX_SPEED_MS = 12.0
MAX_CLIMB_MS = 3.0
MAX_YAW_RATE_DEG_S = 90.0
OFFBOARD_RATE_HZ = 20.0  # PX4 needs setpoints faster than 2 Hz or it fails safe
VELOCITY_STALE_S = 0.5  # no fresh input for this long → hover
OFFBOARD_IDLE_S = 3.0  # no input for this long → leave offboard, PX4 Hold
# Geofence (see module docstring).
FENCE_FILE = os.environ.get("FENCE_FILE", "/data/boundary-fence.geojson")
# A home picked in the app ("Add a drone"), one file per PX4 instance (px4-home-<instance>.txt:
# "lat lon altAmsl"), in a folder the PX4 containers also mount: their entrypoint starts PX4
# there instead of docker-compose.yml's PX4_HOME_*, from then on (resets too).
HOME_DIR = os.environ.get("HOME_DIR", "/config")
# Hub's first MAVLink port: drone N's PX4 instance is its port minus this.
MAVLINK_PORT_BASE = 14540
# A home this close to the drone's own is the same place (no restart).
SAME_HOME_M = 1.0
PX4_MAX_FENCE_POINTS = 63  # PX4 dataman holds 64 fence entries (one is bookkeeping)
# Return home (see module docstring): at most RETURN_BELOW_CEILING_M under the geofence
# ceiling, or the return itself breaches it.
RETURN_BELOW_CEILING_M = 5.0
RETURN_ALT_MIN_M = 20.0
# How often the battery drain rate follows the load, and how much it must change to be re-sent.
BATTERY_LOAD_INTERVAL_S = 1.0
BATTERY_LOAD_MIN_CHANGE = 0.03
# How long to wait for PX4's console prompt after a command.
SHELL_TIMEOUT_S = 3.0
# Every parameter the bridge sets (as defaults, see "Setting PX4's parameters" above).
MANAGED_PARAMS = [
    "MPC_XY_CRUISE", "MPC_Z_VEL_MAX_UP", "MPC_Z_VEL_MAX_DN", "MPC_Z_V_AUTO_UP", "MPC_Z_V_AUTO_DN",
    "MPC_TKO_SPEED", "MPC_LAND_SPEED", "SIM_BAT_DRAIN", "SIM_BAT_MIN_PCT", "BAT_LOW_THR", "BAT_CRIT_THR",
    "BAT_EMERGEN_THR", "GF_MAX_VER_DIST", "RTL_LAND_DELAY", "COM_LOW_BAT_ACT", "GF_ACTION", "RTL_CONE_ANG",
    "RTL_RETURN_ALT", "RTL_TYPE",
]
# RTL_TYPE: 0 straight home; 2 back along the uploaded mission (the return path).
RTL_TYPE_DIRECT = 0
RTL_TYPE_REVERSE_MISSION = 2
# A route counts as stopped when PX4 leaves Mission mode, this long after starting it (mode telemetry lags).
ROUTE_MODE_GRACE_S = 3.0
# Route states in which PX4 is flying (or holding in) the route: its mission mustn't be replaced.
ROUTE_ACTIVE = {"flying", "paused"}
# Flight modes in which the return path mustn't change (PX4 may be flying it).
RETURN_BUSY_MODES = {"Return", "Mission", "Land"}
# PX4 values for the choices.
LOW_BATTERY_ACTIONS = {"warn": 0, "land": 2, "return": 3}  # COM_LOW_BAT_ACT (3: Return, then land at emergency)
FENCE_ACTIONS = {"warn": 1, "hold": 2, "return": 3, "land": 5}  # GF_ACTION
AFTER_RETURN = {"land": 0.0, "hover": -1.0}  # RTL_LAND_DELAY
# Flight-mode telemetry lags a mode switch; ignore "not offboard" reports this soon after starting.
OFFBOARD_MODE_GRACE_S = 1.5


def clean(value):
    """NaN/inf (PX4 sends NaN before a GPS fix) → None, so the JSON stays valid for browsers."""
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {k: clean(v) for k, v in value.items()}
    return value

FLIGHT_MODE_LABELS = {
    "READY": "Ready",
    "TAKEOFF": "Takeoff",
    "HOLD": "Hold",
    "MISSION": "Mission",
    "RETURN_TO_LAUNCH": "Return",
    "LAND": "Land",
    "OFFBOARD": "Offboard",
    "FOLLOW_ME": "Follow me",
    "MANUAL": "Manual",
    "ALTCTL": "Altitude",
    "POSCTL": "Position",
    "ACRO": "Acro",
    "STABILIZED": "Stabilized",
    "RATTITUDE": "Rattitude",
}


def drain_factor(in_air: bool, climb_ms: float, speed_ms: float) -> float:
    """
    Battery drain relative to hovering (1.0), roughly like a small quadcopter: idling on
    the ground draws little; climbing costs up to twice as much (at 4 m/s); descending a
    bit less; forward flight is slightly cheaper up to ~8 m/s (the rotors get extra lift
    from moving air), then drag makes it dearer.
    """
    if not in_air:
        return 0.3
    f = 1.0
    f += 0.25 * min(climb_ms, 4.0) if climb_ms > 0 else -0.08 * min(-climb_ms, 3.0)
    f += -0.1 * speed_ms / 8 if speed_ms <= 8 else -0.1 + 0.04 * (speed_ms - 8)
    return max(0.3, min(2.5, f))


class Drone:
    def __init__(self, hub, drone_id: int, name: str, mavlink_url: str) -> None:
        self.hub = hub
        self.id = drone_id
        self.name = name
        self.mavlink_url = mavlink_url
        # One MAVSDK server per drone, each on its own gRPC port.
        self.px4 = System(port=MAVSDK_PORT_BASE + drone_id)
        self.log = DroneLog(log, {"drone": name})
        self.px4_connected = False
        self.px4_version: str | None = None
        self.have_position = False
        self.last_telemetry = 0.0
        # Keyboard flying (offboard velocity control).
        self.offboard_active = False
        self.offboard_starting = False
        self.velocity = (0.0, 0.0, 0.0, 0.0)
        self.velocity_at = 0.0
        # Battery drain vs load (see drain_factor): smoothed factor and the last one sent to PX4.
        self.drain_load = 1.0
        self.drain_sent: float | None = None
        self.shell_lock = asyncio.Lock()
        # One geofence upload at a time: after a reset both the liveness watch and the reset
        # set PX4 up again, and two uploads at once make PX4 refuse one.
        self.fence_lock = asyncio.Lock()
        self.shell_prompt = asyncio.Event()
        # Points in the return path uploaded to PX4 (0: none, PX4 returns straight home).
        self.return_path_points = 0
        self.offboard_started_at = 0.0
        # PX4 left offboard on its own (geofence, failsafe, …). Restarting offboard while keys are
        # still held would count as a pilot takeover and cancel PX4's failsafe, so wait for a release.
        self.offboard_blocked = False
        self.resetting = False
        # The route PX4 is flying as a mission (see "Routes" in the docstring), or None.
        self.route: dict | None = None
        self.route_started_at = 0.0
        self.route_starts_at = 0.0  # a waiting route's start (monotonic)
        # The route's plan and pilot (for the history; kept while it waits to start).
        self.route_plan: dict | None = None
        self.route_user = ""
        # The schedule that started it ({"id", "name"}), or None.
        self.route_schedule: dict | None = None
        # The multi-drone mission the route is part of ({"id", "name", "size", "part"}), if any.
        self.route_group: dict | None = None
        # The open history row while a route flies: {"id", "last": (lat, lon), "distance"}.
        self.run: dict | None = None
        # The route's checked points (for other routes' conflict checks), and the last fly-to.
        self.route_points: list[dict] | None = None
        self.goto_target: tuple[float, float, float] | None = None
        # Velocity north, east, down (m/s).
        self.vel_ned = (0.0, 0.0, 0.0)
        # Giving way to another drone (see traffic.py), or None: {"with": id, "action":
        # "climbing"|"holding", "resume": "route"|"goto"|"spot"|None, "spot": (lat, lon, amsl)}.
        self.traffic: dict | None = None
        self.traffic_clear_since: float | None = None
        self.geofence = {"source": None, "points": 0, "ceilingM": self.hub.config["ceilingM"], "uploaded": False, "error": None}
        # Height PX4 returns home at, as last set (None until set on connect).
        self.return_alt: float | None = None
        self.s = {
            "lat": 0.0,
            "lon": 0.0,
            "altAmslM": 0.0,
            "relAltM": 0.0,
            "headingDeg": 0.0,
            "rollDeg": 0.0,
            "pitchDeg": 0.0,
            "groundSpeedMs": 0.0,
            "climbRateMs": 0.0,
            "battery": 1.0,
            "armed": False,
            "inAir": False,
            "flightMode": "Unknown",
            "home": None,
        }

    # --- PX4 side -----------------------------------------------------------

    async def run_px4(self) -> None:
        self.log.info("Connecting to PX4 at %s", self.mavlink_url)
        await self.px4.connect(system_address=self.mavlink_url)
        asyncio.create_task(self.watch_connection())
        asyncio.create_task(self.watch_liveness())
        asyncio.create_task(self.follow_battery_load())
        for name, stream in [
            ("position", self.watch_position),
            ("attitude", self.watch_attitude),
            ("velocity", self.watch_velocity),
            ("battery", self.watch_battery),
            ("armed", self.watch_armed),
            ("in_air", self.watch_in_air),
            ("flight_mode", self.watch_flight_mode),
            ("home", self.watch_home),
            ("shell", self.watch_shell),
            ("mission_progress", self.watch_mission_progress),
        ]:
            asyncio.create_task(self.keep_watching(name, stream))

    async def keep_watching(self, name: str, stream) -> None:
        """Telemetry streams can end if PX4 restarts; resubscribe instead of dying."""
        while True:
            try:
                await stream()
            except Exception as e:  # noqa: BLE001 - log and retry whatever went wrong
                self.log.warning("Telemetry %s stopped (%s); retrying", name, e)
            await asyncio.sleep(1)

    async def watch_connection(self) -> None:
        # Logged only. MAVSDK's connection state can't be trusted for "is PX4 there": PX4
        # forwards MAVLink between its links, so other clients (e.g. a ground station or the
        # flight test) appear as extra systems, and when one of them goes away MAVSDK reports
        # a disconnect even though PX4 is fine. Liveness comes from telemetry instead.
        async for state in self.px4.core.connection_state():
            self.log.info("MAVSDK connection state: %s", "connected" if state.is_connected else "disconnected")

    async def watch_liveness(self) -> None:
        while True:
            alive = time.monotonic() - self.last_telemetry < TELEMETRY_TIMEOUT_S
            if alive != self.px4_connected:
                self.px4_connected = alive
                if alive:
                    await self.on_px4_connected()
                else:
                    self.log.warning("No telemetry from PX4 for %.0f s: treating it as disconnected", TELEMETRY_TIMEOUT_S)
                self.hub.broadcast_status()
            await asyncio.sleep(0.5)

    async def on_px4_connected(self) -> None:
        try:
            v = await self.px4.info.get_version()
            self.px4_version = f"{v.flight_sw_major}.{v.flight_sw_minor}.{v.flight_sw_patch}"
        except Exception:  # noqa: BLE001
            self.px4_version = None
        self.log.info("PX4 connected (version %s)", self.px4_version)
        asyncio.create_task(self.upload_geofence())
        asyncio.create_task(self.setup_px4())
        t = self.px4.telemetry
        for setter in (t.set_rate_position, t.set_rate_attitude_euler, t.set_rate_velocity_ned):
            try:
                await setter(RATE_HZ)
            except Exception as e:  # noqa: BLE001 - some rates aren't settable in every PX4 build
                self.log.debug("Could not set telemetry rate: %s", e)

    def load_fence_points(self) -> list[tuple[float, float]]:
        """Outer ring of the fence polygon as (lat, lon), without GeoJSON's repeated closing point."""
        with open(FENCE_FILE, encoding="utf-8") as f:
            data = json.load(f)
        geom = data["features"][0]["geometry"]
        ring = geom["coordinates"][0] if geom["type"] == "Polygon" else max(geom["coordinates"], key=lambda p: len(p[0]))[0]
        if len(ring) > 1 and ring[0] == ring[-1]:
            ring = ring[:-1]
        if len(ring) > PX4_MAX_FENCE_POINTS:
            raise ValueError(f"fence has {len(ring)} points; PX4 holds at most {PX4_MAX_FENCE_POINTS}")
        return [(lat, lon) for lon, lat, *_ in ring]

    async def upload_geofence(self) -> None:
        async with self.fence_lock:
            await self._upload_geofence()

    async def _upload_geofence(self) -> None:
        g = self.geofence
        g.update(uploaded=False, error=None)
        try:
            points = self.load_fence_points()
            await self.px4.geofence.upload_geofence(
                GeofenceData(polygons=[Polygon([Point(lat, lon) for lat, lon in points], FenceType.INCLUSION)], circles=[])
            )
            g.update(source=os.path.basename(FENCE_FILE), points=len(points), uploaded=True)
            self.log.info("Geofence uploaded: %d-point City of Toronto boundary", len(points))
        except FileNotFoundError:
            g["error"] = f"{FENCE_FILE} not found (run `npm run data` in frontend/)"
            self.log.warning("No geofence: %s", g["error"])
        except Exception as e:  # noqa: BLE001
            g["error"] = str(e)
            self.log.warning("Geofence upload failed: %s", e)
        self.hub.broadcast_status()

    @property
    def return_alt_max(self) -> float:
        return self.hub.config["ceilingM"] - RETURN_BELOW_CEILING_M

    async def px4_shell(self, command: str) -> None:
        """
        Runs a command on PX4's console over MAVLink, one at a time: PX4 drops commands sent
        while it's still busy, so wait for its prompt (pxh>) before the next.
        """
        async with self.shell_lock:
            self.shell_prompt.clear()
            await self.px4.shell.send(command, Device.SHELL)
            try:
                await asyncio.wait_for(self.shell_prompt.wait(), SHELL_TIMEOUT_S)
            except TimeoutError:
                self.log.warning("PX4 console didn't answer: %s", command)

    async def set_param(self, name: str, value: float | int) -> None:
        """Sets a PX4 parameter as its default: effective now, never saved (see the docstring)."""
        text = str(value) if isinstance(value, int) else f"{float(value):.6g}"
        try:
            await self.px4_shell(f"param set-default {name} {text}")
        except Exception as e:  # noqa: BLE001 - no shell: fall back to a normal (saved) change
            self.log.warning("PX4 shell unavailable (%s); setting %s the normal way", e, name)
            if isinstance(value, int):
                await self.px4.param.set_param_int(name, value)
            else:
                await self.px4.param.set_param_float(name, float(value))

    async def watch_shell(self) -> None:
        """Logs problems PX4's console reports for the bridge's commands."""
        async for out in self.px4.shell.receive():
            text = getattr(out, "data", str(out))
            if "pxh>" in text:
                self.shell_prompt.set()
            for line in text.splitlines():
                if any(w in line.lower() for w in ("error", "failed", "not found", "invalid")):
                    self.log.warning("PX4 console: %s", line.strip())

    async def setup_px4(self) -> None:
        """On connect: clear saved values, Return always climbs to its height (no cone), starting high; then the sim config."""
        self.return_alt = None
        self.close_run("stopped", "PX4 restarted")
        self.route = None  # a fresh PX4 has no mission
        try:
            # Saved values would override the defaults the bridge sets; one save, before anything flies.
            # A few at a time: PX4's console cuts long lines into separate commands.
            for i in range(0, len(MANAGED_PARAMS), 3):
                await self.px4_shell("param reset " + " ".join(MANAGED_PARAMS[i : i + 3]))
            await self.set_param("RTL_CONE_ANG", 0)
            await self.set_param("SIM_BAT_MIN_PCT", 0.0)  # PX4's default stops at 50%
            self.return_path_points = 0
            await self.set_param("RTL_TYPE", RTL_TYPE_DIRECT)  # until the app sends a return path
            await self.set_return_alt(self.return_alt_max)
        except Exception as e:  # noqa: BLE001
            self.log.warning("Could not set up Return home: %s", e)
        await self.apply_config()

    async def apply_config(self) -> None:
        """Sets PX4's parameters from the sim config (see CONFIG_SPEC)."""
        c = self.hub.config
        floats = [
            ("MPC_XY_CRUISE", c["cruiseMs"]),
            # The auto speeds can't exceed these limits, so raise them along.
            ("MPC_Z_VEL_MAX_UP", max(3.0, c["climbMs"], c["takeoffMs"])),
            ("MPC_Z_VEL_MAX_DN", max(1.5, c["descendMs"], c["landMs"])),
            ("MPC_Z_V_AUTO_UP", c["climbMs"]),
            ("MPC_Z_V_AUTO_DN", c["descendMs"]),
            ("MPC_TKO_SPEED", c["takeoffMs"]),
            ("MPC_LAND_SPEED", c["landMs"]),
            ("SIM_BAT_DRAIN", c["batteryMin"] * 60),
            ("BAT_LOW_THR", c["batteryLowPct"] / 100),
            ("BAT_CRIT_THR", c["batteryCriticalPct"] / 100),
            ("BAT_EMERGEN_THR", c["batteryEmergencyPct"] / 100),
            ("GF_MAX_VER_DIST", c["ceilingM"]),
            ("RTL_LAND_DELAY", AFTER_RETURN[c["afterReturn"]]),
        ]
        ints = [
            ("COM_LOW_BAT_ACT", LOW_BATTERY_ACTIONS[c["lowBatteryAction"]]),
            ("GF_ACTION", FENCE_ACTIONS[c["fenceAction"]]),
        ]
        try:
            for name, value in floats:
                await self.set_param(name, float(value))
            for name, value in ints:
                await self.set_param(name, int(value))
            self.drain_sent = None  # the load loop re-sends the drain rate
            self.geofence["ceilingM"] = c["ceilingM"]
            # A lower ceiling: keep Return under it (the app sends a building-aware height again).
            if self.return_alt is not None and self.return_alt > self.return_alt_max:
                await self.set_return_alt(self.return_alt_max)
            self.log.info(
                "Sim config applied: cruise %.1f m/s, battery %.0f min (%s), levels %.0f/%.0f/%.0f%% → %s, "
                "ceiling %.0f m → %s, after return %s",
                c["cruiseMs"], c["batteryMin"], "load" if c["batteryLoad"] else "fixed",
                c["batteryLowPct"], c["batteryCriticalPct"], c["batteryEmergencyPct"], c["lowBatteryAction"],
                c["ceilingM"], c["fenceAction"], c["afterReturn"],
            )
        except Exception as e:  # noqa: BLE001
            self.log.warning("Could not apply the sim config: %s", e)
        self.hub.broadcast_status()

    async def follow_battery_load(self) -> None:
        """Keeps PX4's simulated drain rate in line with the load (see drain_factor)."""
        while True:
            await asyncio.sleep(BATTERY_LOAD_INTERVAL_S)
            s = self.s
            if not (self.px4_connected and s["armed"]):
                self.drain_load = 1.0
                continue
            if not self.hub.config["batteryLoad"]:
                continue  # fixed rate: apply_config set it
            target = drain_factor(s["inAir"], s["climbRateMs"], s["groundSpeedMs"])
            self.drain_load += 0.4 * (target - self.drain_load)  # smooth over a few seconds
            sent = self.drain_sent
            if sent is not None and abs(self.drain_load - sent) / sent < BATTERY_LOAD_MIN_CHANGE:
                continue
            try:
                await self.set_param("SIM_BAT_DRAIN", self.hub.config["batteryMin"] * 60 / self.drain_load)
                self.drain_sent = self.drain_load
                self.log.debug("Battery drain ×%.2f", self.drain_load)
            except Exception as e:  # noqa: BLE001 - e.g. PX4 restarting
                self.log.debug("Could not set the battery drain: %s", e)

    async def set_return_path(self, points: list) -> None:
        """Uploads the path home as a mission for PX4's Return to follow (see the docstring); [] clears it."""
        if self.s["flightMode"] in RETURN_BUSY_MODES:
            self.log.debug("Return path not changed: PX4 is in %s", self.s["flightMode"])
            return
        if self.route and self.route["state"] in ROUTE_ACTIVE:
            self.log.debug("Return path not changed: PX4 is flying a route")
            return
        if not points:
            if self.return_path_points or self.route:
                await self.set_param("RTL_TYPE", RTL_TYPE_DIRECT)
                await self.px4.mission.clear_mission()
                self.return_path_points = 0
                self.route = None
                self.log.info("Return path cleared: PX4 returns straight home")
                self.hub.broadcast_status()
            return
        ceiling = self.hub.config["ceilingM"] - RETURN_BELOW_CEILING_M
        items = []
        for p in reversed(points):  # home first: PX4 flies it backwards, from the drone
            lat, lon, rel = float(p["lat"]), float(p["lon"]), float(p["relAltM"])
            if not (-90 <= lat <= 90 and -180 <= lon <= 180 and math.isfinite(rel)):
                raise ValueError("Bad return path point")
            items.append(
                MissionItem(
                    lat, lon, max(RETURN_ALT_MIN_M, min(ceiling, rel)), self.hub.config["cruiseMs"], True,
                    math.nan, math.nan, MissionItem.CameraAction.NONE, math.nan, math.nan, math.nan, math.nan,
                    math.nan, MissionItem.VehicleAction.NONE,
                )
            )
        await self.px4.mission.upload_mission(MissionPlan(items))
        await self.px4.mission.set_current_mission_item(len(items) - 1)
        self.route = None  # replaced by the return path
        if not self.return_path_points:
            await self.set_param("RTL_TYPE", RTL_TYPE_REVERSE_MISSION)
            self.log.info("Return path set (%d points): PX4's Return follows it round buildings", len(items))
        self.return_path_points = len(items)
        self.hub.broadcast_status()

    async def clear_return_path(self) -> None:
        try:
            await self.set_return_path([])
        except Exception as e:  # noqa: BLE001
            self.log.warning("Could not clear the return path: %s", e)

    async def set_return_alt(self, rel_alt_m: float) -> None:
        alt = round(max(RETURN_ALT_MIN_M, min(self.return_alt_max, rel_alt_m)), 1)
        if alt == self.return_alt:
            return
        await self.set_param("RTL_RETURN_ALT", alt)
        self.log.debug("Return height %.0f m", alt)
        self.return_alt = alt
        self.hub.broadcast_status()

    async def watch_position(self) -> None:
        async for p in self.px4.telemetry.position():
            self.last_telemetry = time.monotonic()
            self.s.update(lat=p.latitude_deg, lon=p.longitude_deg, altAmslM=p.absolute_altitude_m, relAltM=p.relative_altitude_m)
            self.have_position = not math.isnan(p.latitude_deg)
            if self.run and self.have_position:
                self.add_run_distance(p.latitude_deg, p.longitude_deg)

    async def watch_attitude(self) -> None:
        async for a in self.px4.telemetry.attitude_euler():
            self.last_telemetry = time.monotonic()
            self.s.update(headingDeg=a.yaw_deg % 360, rollDeg=a.roll_deg, pitchDeg=a.pitch_deg)

    async def watch_velocity(self) -> None:
        async for v in self.px4.telemetry.velocity_ned():
            self.vel_ned = (v.north_m_s, v.east_m_s, v.down_m_s)
            self.s.update(groundSpeedMs=math.hypot(v.north_m_s, v.east_m_s), climbRateMs=-v.down_m_s)

    async def watch_battery(self) -> None:
        async for b in self.px4.telemetry.battery():
            pct = b.remaining_percent
            if not math.isnan(pct):
                # MAVSDK ≥2 reports 0–100; older versions reported 0–1.
                self.s["battery"] = max(0.0, min(1.0, pct / 100 if pct > 1 else pct))

    async def watch_armed(self) -> None:
        async for armed in self.px4.telemetry.armed():
            self.s["armed"] = armed

    async def watch_in_air(self) -> None:
        async for in_air in self.px4.telemetry.in_air():
            landed = self.s["inAir"] and not in_air
            self.s["inAir"] = in_air
            if landed and self.route:
                # Landed (the route's end, or it was stopped): its mission is no use any more.
                asyncio.create_task(self.forget_route())

    async def watch_mission_progress(self) -> None:
        """Which route point PX4 is flying to (see "Routes" in the docstring)."""
        async for p in self.px4.mission.mission_progress():
            r = self.route
            if not r or r["state"] not in ROUTE_ACTIVE or p.total != r["total"]:
                continue  # not the route's mission (e.g. progress left over from the last one)
            r["current"] = max(0, min(p.current, p.total))
            if p.current >= p.total:
                r["state"] = "done"
                self.log.info("Route done")
                self.close_run("done")
            self.hub.broadcast_status()

    async def forget_route(self) -> None:
        """Clears the route's mission, so PX4's Return goes straight home again (on the ground: PX4 still says Mission)."""
        r = self.route
        if r and r["state"] in ROUTE_ACTIVE and r["current"] >= r["total"] - 1:
            # Landed on its last point (its landing): done, even if PX4's last progress report hasn't come yet.
            self.close_run("done")
        else:
            self.close_run("stopped", "landed")
        self.route = None
        self.route_points = None
        try:
            await self.set_param("RTL_TYPE", RTL_TYPE_DIRECT)
            await self.px4.mission.clear_mission()
        except Exception as e:  # noqa: BLE001
            self.log.warning("Could not clear the route: %s", e)
        self.return_path_points = 0
        self.log.info("Route cleared")
        self.hub.broadcast_status()

    def stop_route(self, why: str) -> None:
        """Something else took over from the route: PX4 keeps its mission (for Return) until replaced."""
        r = self.route
        if r and r["state"] == "waiting":
            r["state"] = "stopped"
            self.log.info("Route cancelled before it started (%s)", why)
            self.hub.broadcast_status()
        elif r and r["state"] in ROUTE_ACTIVE:
            r["state"] = "stopped"
            self.log.info("Route stopped (%s) at point %d of %d", why, r["current"] + 1, r["total"])
            self.close_run("stopped", STOP_REASONS.get(why, why))
            self.hub.broadcast_status()

    def route_timeline(self, points: list[dict]) -> list:
        """Where the drone would be, second by second, flying these mission points from here (traffic.py)."""
        s = self.s
        home_alt = (s["home"] or {"altAmslM": s["altAmslM"] - s["relAltM"]})["altAmslM"]
        return traffic.route_timeline(self.hub.frame, self.local()[0], points, home_alt, self.hub.config)

    def check_traffic(self, points: list[dict], wait_s: float) -> None:
        """Raises TrafficConflict if the route, started after wait_s, meets another drone (traffic.py)."""
        tl = self.route_timeline(points)
        others = {d.id: d.timeline() for d in self.hub.drones.values() if d is not self and d.tracked}
        conflict = traffic.route_conflict(tl, others, wait_s)
        if conflict:
            other_id, at_s = conflict
            raise TrafficConflict(self.hub.drones[other_id].name, other_id, at_s, traffic.earliest_start(tl, others, wait_s))

    async def fly_route(self, msg: dict, user: str, schedule: dict | None = None) -> None:
        """
        Checks the route against the other drones (unless "ignoreTraffic"), then uploads it as
        a mission and starts it, arming first from the ground; with "waitS", starts it that
        much later instead. "plan" (plans.py) is what the history keeps; `schedule`
        ({"id", "name"}) the schedule that started it.
        """
        s = self.s
        points = route.parse_points(msg.get("points"), {"lat": s["lat"], "lon": s["lon"], "inAir": s["inAir"]}, self.hub.config["ceilingM"])
        plan = plans.clean_plan(msg["plan"]) if msg.get("plan") is not None else plans.plan_from_points(points)
        if plan["kind"] == "multi":
            raise ValueError("A multi-drone mission is flown one part per drone")
        group = plans.clean_group(msg.get("group"))
        wait = msg.get("waitS") or 0
        if isinstance(wait, bool) or not isinstance(wait, (int, float)) or not 0 <= wait <= traffic.MAX_START_WAIT_S:
            raise ValueError(f"waitS must be 0 to {traffic.MAX_START_WAIT_S:.0f} s")
        if msg.get("ignoreTraffic") is not True:  # the flight home mustn't be refused (the in-flight guard still applies)
            self.check_traffic(points, float(wait))
        route_id = str(msg.get("routeId") or "")
        self.route_plan, self.route_user, self.route_schedule, self.route_group = plan, user, schedule, group
        if wait > 0:
            self.route = {"id": route_id, "current": 0, "total": len(points), "state": "waiting"}
            self.route_points = points
            self.route_starts_at = time.monotonic() + wait
            self.log.info("Route waiting %.0f s for the way to clear", wait)
            self.hub.broadcast_status()
            asyncio.create_task(self.start_later(self.route))
            return
        await self.start_route(points, route_id, plan, user)

    async def start_later(self, r: dict) -> None:
        """A waiting route's start: checked again first (other drones may have changed plans)."""
        await asyncio.sleep(max(0.0, self.route_starts_at - time.monotonic()))
        if self.route is not r or r["state"] != "waiting":
            return  # cancelled or replaced meanwhile
        try:
            self.check_traffic(self.route_points, 0.0)
            await self.start_route(self.route_points, r["id"], self.route_plan or plans.plan_from_points(self.route_points), self.route_user)
        except Exception as e:  # noqa: BLE001
            r["state"] = "stopped"
            self.log.warning("Waiting route not started: %s", e)
            self.hub.broadcast_notice(self.id, f"The mission didn't start: {e}")
            self.hub.broadcast_status()
            if self.route_schedule:  # a scheduled run that never started: skipped, in the history
                try:
                    self.hub.store.skipped_run(self.id, self.name, self.route_user, self.route_plan or {}, self.s["battery"],
                                               self.route_schedule, f"it couldn't start after waiting: {e}", self.route_group)
                except Exception as err:  # noqa: BLE001
                    self.log.warning("Couldn't record the skipped run: %s", err)

    async def start_route(self, points: list[dict], route_id: str, plan: dict, user: str) -> None:
        a = self.px4.action
        s = self.s
        if not s["inAir"] and s["armed"] and s["flightMode"] == "Offboard":
            # Landed while keyboard flying: PX4 won't take a new mode until it's out of offboard.
            await a.hold()
            await asyncio.sleep(0.5)
        await self.px4.mission.set_return_to_launch_after_mission(False)
        await self.px4.mission.upload_mission(MissionPlan(route.mission_items(points)))
        self.return_path_points = 0
        self.route = {"id": route_id, "current": 0, "total": len(points), "state": "flying"}
        self.route_points = points
        self.route_started_at = time.monotonic()
        self.hub.broadcast_status()
        try:
            await self.set_param("RTL_TYPE", RTL_TYPE_REVERSE_MISSION)
            if not s["armed"]:
                await a.arm()
            await self.px4.mission.start_mission()
        except Exception:
            await self.forget_route()
            raise
        self.open_run(plan, user)
        self.log.info("Route started: %d points", len(points))

    # --- route history (store.py) --------------------------------------------------

    def open_run(self, plan: dict, user: str) -> None:
        """A route started: its history row (still open: how it went comes later)."""
        self.close_run("stopped", "another mission replaced it")
        try:
            run_id = self.hub.store.start_run(self.id, self.name, user, plan, self.s["battery"], self.route_schedule, self.route_group)
        except Exception as e:  # noqa: BLE001 - flying matters more than the record
            self.log.warning("Couldn't record the route in the history: %s", e)
            return
        self.run = {"id": run_id, "last": (self.s["lat"], self.s["lon"]), "distance": 0.0}

    def add_run_distance(self, lat: float, lon: float) -> None:
        last = self.run["last"]
        d = math.hypot((lon - last[1]) * 111_320 * math.cos(math.radians(lat)), (lat - last[0]) * 110_574)
        if d >= 1.0:  # skip GPS jitter while hovering
            self.run["distance"] += d
            self.run["last"] = (lat, lon)

    def close_run(self, result: str, note: str | None = None) -> None:
        run, self.run = self.run, None
        if not run:
            return
        try:
            self.hub.store.finish_run(run["id"], result, run["distance"], self.s["battery"], note)
        except Exception as e:  # noqa: BLE001
            self.log.warning("Couldn't finish the route's history entry: %s", e)

    def preflight_state(self, start: dict, battery_needed: float, controller: str | None) -> dict:
        """What schedule.preflight checks before a scheduled route from `start` (its take-off point)."""
        r = self.route
        busy = None
        if r and r["state"] in ROUTE_ACTIVE:
            busy = "another mission was flying"
        elif r and r["state"] == "waiting":
            busy = "another mission was waiting to start"
        elif self.offboard_active:
            busy = "it was being flown with the keyboard"
        s = self.s
        return {
            "px4": self.px4_connected and self.have_position,
            "resetting": self.resetting,
            "inAir": s["inAir"],
            "armed": s["armed"],
            "busy": busy,
            "controller": controller,
            "at": (s["lat"], s["lon"]),
            "start": (start["lat"], start["lon"]),
            "battery": s["battery"],
            "batteryNeeded": battery_needed,
        }

    async def watch_flight_mode(self) -> None:
        async for mode in self.px4.telemetry.flight_mode():
            self.s["flightMode"] = FLIGHT_MODE_LABELS.get(mode.name, mode.name.replace("_", " ").title())
            # PX4 left the route on its own (low-battery Return, geofence, another ground station, …).
            r = self.route
            if r and r["state"] == "flying" and mode.name != "MISSION" and time.monotonic() - self.route_started_at > ROUTE_MODE_GRACE_S:
                self.stop_route(f"PX4 switched to {self.s['flightMode']}")
            # PX4 left offboard on its own (failsafe, another ground station, …): stop streaming.
            settled = time.monotonic() - self.offboard_started_at > OFFBOARD_MODE_GRACE_S
            if self.offboard_active and not self.offboard_starting and settled and mode.name != "OFFBOARD":
                self.log.info("PX4 left offboard on its own (now %s); keyboard paused until keys are released", mode.name)
                self.offboard_active = False
                self.offboard_blocked = True
                self.hub.broadcast_notice(
                    self.id,
                    f"PX4 took over ({self.s['flightMode']}), e.g. geofence or failsafe. "
                    "Release the keys, then press again to fly.",
                )

    async def watch_home(self) -> None:
        async for h in self.px4.telemetry.home():
            self.s["home"] = {"lat": h.latitude_deg, "lon": h.longitude_deg, "altAmslM": h.absolute_altitude_m}

    async def run_command(self, action: str, msg: dict, user: str = "") -> None:
        a = self.px4.action
        if action == "returnAlt":
            # A setting, not a flight command: leave keyboard flying alone.
            await self.set_return_alt(float(msg["relAltM"]))
            return
        if action == "returnPath":
            await self.set_return_path(list(msg.get("points") or []))
            return
        # Any explicit command takes over from keyboard flying (a deliberate switch, so no block),
        # and from giving way to another drone (the pilot decides now).
        self.offboard_active = False
        self.offboard_blocked = False
        if self.traffic:
            self.log.info("Pilot command (%s): no longer giving way to drone %s", action, self.traffic["with"])
            self.traffic = None
            self.hub.broadcast_status()
        if action != "goto":
            self.goto_target = None
        if action == "pauseRoute":
            if not (self.route and self.route["state"] == "flying"):
                raise ValueError("No mission to pause")
            await self.px4.mission.pause_mission()
            self.route["state"] = "paused"
            self.hub.broadcast_status()
            return
        if action == "cancelRoute":
            if not (self.route and self.route["state"] == "waiting"):
                raise ValueError("No mission waiting to start")
            self.stop_route("cancelled")
            return
        if action == "resumeRoute":
            if not (self.route and self.route["state"] == "paused"):
                raise ValueError("No paused mission")
            await self.px4.mission.start_mission()
            self.route["state"] = "flying"
            self.route_started_at = time.monotonic()
            self.hub.broadcast_status()
            return
        # And from a route (a new route replaces it).
        self.stop_route(action)
        if action == "flyRoute":
            await self.fly_route(msg, user)
        elif action == "takeoff":
            alt = float(msg.get("altitudeM") or DEFAULT_TAKEOFF_ALT_M)
            alt = max(2.0, min(self.hub.config["ceilingM"], alt))
            await a.set_takeoff_altitude(alt)
            if not self.s["armed"] and self.s["flightMode"] in ("Offboard", "Mission"):
                # Landed while keyboard flying: PX4 won't arm in offboard once the setpoint
                # stream has stopped ("offboard signal lost"); landed at the end of a route, it
                # stays in Mission mode and takes off into it. Switch to Hold first.
                await a.hold()
                await asyncio.sleep(0.5)
            if not self.s["armed"]:
                await a.arm()
            await a.takeoff()
        elif action == "land":
            await a.land()
        elif action == "rtl":
            await a.return_to_launch()
        elif action == "hold":
            await a.hold()
        elif action == "arm":
            await a.arm()
        elif action == "disarm":
            await a.disarm()
        elif action == "crash":
            # Hit a building: motors off, like a real crash. PX4's physics drops the drone.
            if self.s["armed"]:
                await a.kill()
        elif action == "reset":
            await self.reset_px4()
        elif action == "goto":
            if not self.s["inAir"]:
                raise ValueError("Take off first")
            lat, lon = float(msg["lat"]), float(msg["lon"])
            home = self.s["home"] or {"altAmslM": self.s["altAmslM"] - self.s["relAltM"]}
            rel = msg.get("relAltM")
            rel = self.s["relAltM"] if rel is None else max(5.0, min(self.hub.config["ceilingM"], float(rel)))
            # NaN yaw: let PX4 face the direction of travel.
            await a.goto_location(lat, lon, home["altAmslM"] + rel, math.nan)
            self.goto_target = (lat, lon, home["altAmslM"] + rel)
        else:
            raise ValueError(f"Unknown action: {action}")

    def px4_instance(self) -> int:
        """PX4's instance number, from the MAVLink port (udpin://0.0.0.0:14541 → 1)."""
        port = int(self.mavlink_url.rsplit(":", 1)[-1])
        return port - MAVLINK_PORT_BASE

    def check_move_home(self, lat: float, lon: float, alt: float) -> bool:
        """Whether going to this home needs a restart; raises if the drone can't move now."""
        home = self.s["home"]
        if home and route._distance_m(home["lat"], home["lon"], lat, lon) < SAME_HOME_M and abs(home["altAmslM"] - alt) < SAME_HOME_M:
            return False
        if not self.px4_connected:
            raise ValueError(f"{self.name}'s PX4 isn't connected yet: try again in a moment")
        if self.resetting:
            raise ValueError(f"{self.name} is restarting: try again in a moment")
        if self.s["inAir"] or self.s["armed"]:
            raise ValueError(f"Land {self.name} first")
        return True

    async def move_home(self, lat: float, lon: float, alt: float) -> None:
        """Restart PX4 at a new home (check_move_home first): written for the PX4 container, then a reset."""
        path = os.path.join(HOME_DIR, f"px4-home-{self.px4_instance()}.txt")
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(f"{lat:.7f} {lon:.7f} {alt:.1f}\n")
        os.replace(tmp, path)
        self.log.info("New home %.6f, %.6f, %.1f m AMSL: restarting PX4 there", lat, lon, alt)
        await self.reset_px4()

    async def reset_px4(self) -> None:
        """Restart PX4 so the drone is back on the ground at home (e.g. after a crash)."""
        if self.resetting:
            raise ValueError("Already resetting")
        self.resetting = True
        self.hub.broadcast_status()
        try:
            if self.s["armed"]:
                await self.px4.action.kill()
                await asyncio.sleep(1)
            requested = time.monotonic()
            # PX4 SITL can't reboot itself, but it can shut down; Docker then starts it again.
            await self.px4.action.shutdown()
            self.log.info("Reset: PX4 shutting down, waiting for it to come back")
            await asyncio.sleep(2)
            deadline = requested + 60
            while self.last_telemetry < requested + 2:
                if time.monotonic() > deadline:
                    raise TimeoutError("PX4 did not come back within 60 s (is its container's restart policy set?)")
                await asyncio.sleep(0.5)
            await self.on_px4_connected()  # fresh PX4: telemetry rates + geofence again
            self.log.info("Reset: PX4 is back")
        finally:
            self.resetting = False
            self.hub.broadcast_status()

    # --- keyboard flying (offboard velocity) ----------------------------------

    def on_velocity(self, ws: ServerConnection, msg: dict) -> None:
        def num(key: str, limit: float) -> float:
            v = msg.get(key, 0)
            v = float(v) if isinstance(v, (int, float)) and math.isfinite(v) else 0.0
            return max(-limit, min(limit, v))

        self.velocity = (
            num("forwardMs", MAX_SPEED_MS),
            num("rightMs", MAX_SPEED_MS),
            num("downMs", MAX_CLIMB_MS),
            num("yawRateDegS", MAX_YAW_RATE_DEG_S),
        )
        now = time.monotonic()
        idle_before = now - self.velocity_at
        self.velocity_at = now
        if self.offboard_blocked:
            # Unblock on release: zeros (the app sends them on key-up) or a gap in input.
            if not any(self.velocity) or idle_before > VELOCITY_STALE_S:
                self.offboard_blocked = False
            if self.offboard_blocked or not any(self.velocity):
                return
        # Only real input takes control. The app sends a few zeros when keys are released;
        # those must not restart offboard and override a command (e.g. a fly-to) sent meanwhile.
        if not self.offboard_active and not self.offboard_starting and any(self.velocity):
            if not self.px4_connected:
                return
            if not self.s["inAir"]:
                self.hub.notify(ws, self.id, "Take off first, then fly with the keyboard")
                return
            asyncio.create_task(self.start_offboard(ws))

    async def start_offboard(self, ws: ServerConnection) -> None:
        self.offboard_starting = True
        try:
            # PX4 only accepts offboard once it's receiving setpoints.
            await self.px4.offboard.set_velocity_body(VelocityBodyYawspeed(0, 0, 0, 0))
            await self.px4.offboard.start()
            self.offboard_started_at = time.monotonic()
            self.offboard_active = True
            self.stop_route("keyboard")
            self.log.info("Keyboard flying: offboard started")
            asyncio.create_task(self.stream_offboard())
        except Exception as e:  # noqa: BLE001
            self.log.warning("Offboard start failed: %s", e)
            self.hub.notify(ws, self.id, f"Couldn't start keyboard flying: {e}")
        finally:
            self.offboard_starting = False

    async def stream_offboard(self) -> None:
        interval = 1 / OFFBOARD_RATE_HZ
        while self.offboard_active:
            idle = time.monotonic() - self.velocity_at
            try:
                if idle > OFFBOARD_IDLE_S:
                    self.log.info("Keyboard flying: no input for %.0f s, switching to Hold", OFFBOARD_IDLE_S)
                    self.offboard_active = False
                    self.offboard_blocked = False
                    await self.px4.action.hold()
                    break
                v = self.velocity if idle <= VELOCITY_STALE_S else (0.0, 0.0, 0.0, 0.0)
                await self.px4.offboard.set_velocity_body(VelocityBodyYawspeed(*self.keep_clear(v)))
            except Exception as e:  # noqa: BLE001
                self.log.warning("Offboard setpoint failed: %s", e)
            await asyncio.sleep(interval)

    # --- keeping clear of the other drones (traffic.py) ------------------------------

    def local(self) -> tuple[traffic.Vec, traffic.Vec]:
        """Position and velocity (east, north, up) in the hub's local frame."""
        s = self.s
        vn, ve, vd = self.vel_ned
        return self.hub.frame.to_local(s["lat"], s["lon"], s["altAmslM"]), (ve, vn, -vd)

    def keep_clear(self, v: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
        """Keyboard velocity (forward, right, down, yaw rate) without what would close on another drone."""
        if not any(v[:3]):
            return v
        others = [d.local()[0] for d in self.hub.drones.values() if d is not self and d.tracked]
        if not others:
            return v
        h = math.radians(self.s["headingDeg"])
        fwd, right, down, yaw = v
        east, north = fwd * math.sin(h) + right * math.cos(h), fwd * math.cos(h) - right * math.sin(h)
        e, n, up = traffic.keyboard_velocity(self.local()[0], (east, north, -down), others)
        return (n * math.cos(h) + e * math.sin(h), -n * math.sin(h) + e * math.cos(h), -up, yaw)

    @property
    def tracked(self) -> bool:
        """PX4 is there and has a position: the drone counts for keeping clear."""
        return self.px4_connected and self.have_position

    async def give_way(self, other_id: int) -> None:
        """Stop and climb (or descend, near the ceiling) out of another drone's way."""
        s = self.s
        resume = (
            "route" if self.route and self.route["state"] == "flying"
            else "goto" if self.goto_target and s["flightMode"] == "Hold"
            else "spot"
        )
        home = s["home"] or {"altAmslM": s["altAmslM"] - s["relAltM"]}
        self.traffic = {"with": other_id, "action": "climbing", "resume": resume, "spot": (s["lat"], s["lon"], s["altAmslM"])}
        self.traffic_clear_since = None
        rel = traffic.sidestep_alt(s["relAltM"], self.hub.config["ceilingM"])
        self.log.warning("Giving way to drone %d: %s to %.0f m (then %s)", other_id,
                         "climbing" if rel > s["relAltM"] else "descending", rel, resume)
        self.hub.broadcast_status()
        try:
            if resume == "route":
                self.route["state"] = "paused"  # PX4 leaving Mission mode now isn't a takeover
                await self.px4.mission.pause_mission()
            await self.px4.action.goto_location(s["lat"], s["lon"], home["altAmslM"] + rel, math.nan)
        except Exception as e:  # noqa: BLE001
            self.log.warning("Couldn't give way: %s", e)

    async def stop_for(self, other_id: int) -> None:
        """About to meet another drone: stop where it is (PX4 Hold; a route pauses)."""
        resume = "route" if self.route and self.route["state"] == "flying" else "goto" if self.goto_target else None
        self.traffic = {"with": other_id, "action": "holding", "resume": resume, "spot": None}
        self.traffic_clear_since = None
        self.log.warning("Stopping: about to meet drone %d", other_id)
        self.hub.broadcast_status()
        try:
            if resume == "route":
                self.route["state"] = "paused"
                await self.px4.mission.pause_mission()
            else:
                await self.px4.action.hold()
        except Exception as e:  # noqa: BLE001
            self.log.warning("Couldn't stop: %s", e)

    async def carry_on(self) -> None:
        """The other drone has passed: back to what it was doing."""
        t, self.traffic = self.traffic, None
        if not t:
            return
        self.log.info("Drone %d has passed: carrying on (%s)", t["with"], t["resume"] or "hover")
        self.hub.broadcast_status()
        try:
            if t["resume"] == "route" and self.route and self.route["state"] == "paused":
                await self.px4.mission.start_mission()
                self.route["state"] = "flying"
                self.route_started_at = time.monotonic()
                self.hub.broadcast_status()
            elif t["resume"] == "goto" and self.goto_target:
                await self.px4.action.goto_location(*self.goto_target, math.nan)
            elif t["resume"] == "spot" and t["spot"]:
                await self.px4.action.goto_location(*t["spot"], math.nan)
        except Exception as e:  # noqa: BLE001
            self.log.warning("Couldn't carry on: %s", e)

    def timeline(self) -> list[traffic.Vec]:
        """Where this drone is expected to be from now on (for other routes' checks)."""
        pos, _ = self.local()
        r, pts = self.route, self.route_points
        home = self.s["home"] or {"altAmslM": self.s["altAmslM"] - self.s["relAltM"]}
        if r and pts and r["state"] == "waiting":
            wait = int(max(0.0, self.route_starts_at - time.monotonic()) / traffic.TIMELINE_STEP_S)
            return [pos] * wait + traffic.route_timeline(self.hub.frame, pos, pts, home["altAmslM"], self.hub.config)
        if r and pts and r["state"] in ROUTE_ACTIVE:
            rest = pts[max(0, min(r["current"], len(pts) - 1)) :]
            return traffic.route_timeline(self.hub.frame, pos, rest, home["altAmslM"], self.hub.config)
        return [pos]

    def status(self) -> dict:
        """This drone's part of the status message."""
        return {
            "id": self.id,
            "name": self.name,
            "px4Connected": self.px4_connected,
            "px4Version": self.px4_version,
            "geofence": self.geofence,
            "returnAltM": self.return_alt,
            "returnPathPoints": self.return_path_points,
            "resetting": self.resetting,
            "route": {**self.route, "startsInS": round(max(0.0, self.route_starts_at - time.monotonic()))}
            if self.route and self.route["state"] == "waiting"
            else self.route,
            "traffic": {"with": self.traffic["with"], "action": self.traffic["action"]} if self.traffic else None,
        }

    def state(self) -> dict | None:
        """The latest drone state (DroneState), or None before PX4 has a position."""
        if not (self.px4_connected and self.have_position):
            return None
        state = {**self.s, "timeMs": time.monotonic() * 1000}
        if state["home"] is None:  # until PX4 reports home, use the current position
            state["home"] = {"lat": state["lat"], "lon": state["lon"], "altAmslM": state["altAmslM"] - state["relAltM"]}
        return clean(state)

