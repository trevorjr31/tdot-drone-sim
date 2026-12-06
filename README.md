# TDot Drone Sim

A drone simulator over a photorealistic 3D Toronto: a React and CesiumJS app showing Google's 3D tiles, flying a PX4 autopilot (SITL, in Docker) through a Python MAVSDK bridge. Fly it with the keyboard, or plan multi-stop missions that go round buildings too tall to cross, with distance, time and battery estimates, using City of Toronto building data. PX4 flies each mission itself, so it carries on if the browser closes. They can also be described in words ("fly to the nearest hospital, circle it, then come home"), for one drone or several at once ("drone 1 to Osgoode Hall, drone 2 circles City Hall"): Claude turns the text into steps, and the app plans them. A geofence, a realistic battery and a building-aware Return home keep it safe. Up to three drones fly at once (one is on to start with; add the others), each taken over by one pilot, missions can be made for two or three drones together, and the bridge keeps them apart: missions that would meet are refused (or start once the way is clear), and in the air one drone gives way to another.

![Plan a route over downtown Toronto: recent places in the search, the drone taking off](docs/screenshots/plan-a-route.png)

![The drone flying home (Return) over Nathan Phillips Square, propellers spinning, its trail behind](docs/screenshots/drone-return.png)

| Part | What it is | Where |
|---|---|---|
| Frontend | React + TypeScript + CesiumJS: photorealistic 3D Toronto, City of Toronto data layers, place search | [frontend/](frontend/) |
| Flight sim | PX4 autopilot in software-in-the-loop mode with PX4's built-in physics (SIH), in Docker | [sim/px4/](sim/px4/), [docker-compose.yml](docker-compose.yml) |
| Bridge | Python + MAVSDK: PX4 telemetry → WebSocket for the app, commands back to PX4 | [sim/bridge/](sim/bridge/) |

## Frontend

See [frontend/README.md](frontend/README.md). In short:

```bash
cd frontend
npm install
cp .env.example .env.local   # add VITE_CESIUM_ION_TOKEN
npm run data                 # download + prepare City of Toronto data
npm run dev                  # http://localhost:5173
npm test                     # unit tests (Vitest)
```

Requires Node 20.19+ (see [frontend/.nvmrc](frontend/.nvmrc)).

On a phone (or a window under 640 px wide) the drone card moves to the bottom of the
screen, where the flight readouts are, with a **Drone** / **Flight stats** switch: one
or the other, not both. Warnings (a collision, a crash, over the height limit) still show
above the drone card.

## Flight sim (PX4 SITL)

Needs Docker Desktop. The image is built from Ubuntu 22.04 with PX4 v1.16.2, so it
runs natively on Apple Silicon and x86. PX4 runs headless with its built-in physics
(SIH); the 3D view is the React app. The build has two stages: PX4 is compiled in a
throwaway stage, and the image you run holds only the compiled simulator (~180 MB).
PX4's onboard flight logging is off by default (it writes gigabytes per session); set
`PX4_LOGGING=1` on the `px4` service to turn it on (logs land in `/px4/log`).

```bash
docker compose build         # first time only (PX4: clone + deps + compile; compile ~1 min on an M2)
docker compose up -d         # start the three PX4s (homes: Nathan Phillips Square) + the bridge
docker compose logs -f       # PX4 and bridge output
docker compose down          # stop
```

The first time, add yourself as a user (it asks for a password; see [Login](#login)):

```bash
docker compose exec bridge python users.py add YOUR_NAME
```

Then open the app and log in: the **Drone** panel's status turns green once it's connected, and
**Take off / Hold / Return / Land** command PX4 while the 3D view and HUD follow its
telemetry. (The app needs PX4 and the bridge running; there's no offline demo.) The bridge listens on `ws://localhost:8765` (localhost only).

### Three drones

Three simulated drones run all the time, one PX4 container each (`px4-1`, `px4-2`,
`px4-3`), sharing the bridge's network. Each is its own PX4 instance (`PX4_INSTANCE`):
MAVLink system ID 1–3 and API port 14540–14542. Each has its own home, set with
`PX4_HOME_LAT` / `PX4_HOME_LON` / `PX4_HOME_ALT` (metres above sea level) in
[docker-compose.yml](docker-compose.yml): all three are on Nathan Phillips Square, about
20 m apart. The bridge's `DRONES` setting lists them (`id:name:MAVLink address`). One idle
PX4 uses about a fifth of a CPU core.

The bridge runs one controller per drone ([sim/bridge/drone.py](sim/bridge/drone.py)) and
sends every drone's state to every app. To fly one, a pilot **takes control** of it; then
only they can command it, until they give it up, become a viewer, or have been
disconnected for 30 s (a page reload keeps it). A pilot can control several drones at once.
A drone whose pilot is gone carries on with whatever PX4 is doing (a mission keeps going).
The sim settings are shared by all three.

In the app, the picker at the top switches which drone you're looking at: the
camera, the card and the readouts follow it, and each drone keeps its own planning and
flight state while you look at another. Each drone has its name floating over it, and its
own colour (blue, orange, green) for its missions' paths and its dot in the picker and the
history.

**Drones on and off**: only Drone 1 is on to start with. A pilot adds another with **Add a
drone** (the **+** at the end of the picker, or Settings → Drones): **Simulation** asks where
the next simulated drone starts. Click the map: open ground at least 10 m from any building and
10 m from the other drones, inside the city. The card shows the spot (and the ground's height,
from the 3D tiles); **Add it here** turns the drone on there. If it's somewhere else, the bridge
writes the new home to `data/px4-home-<instance>.txt` and restarts that drone's PX4 (its
container mounts `data/` and starts PX4 there). It keeps that home, through resets too, until
another is picked. **Real PX4** is shown but not available yet. **Turn off** (Settings →
Drones, for a drone on the ground that nobody else is flying) hides it again: from the
picker, the 3D view and what Claude is told. Drone 1 is always on. The setting is shared by
everyone and kept by the bridge. A drone that's off still runs in Docker (PX4 carries on),
but the bridge refuses its commands and its schedules skip.

### Keeping the drones apart

The bridge keeps the drones from meeting, whoever is flying them
([sim/bridge/traffic.py](sim/bridge/traffic.py)). Apart means 15 m sideways or 10 m in
height.

- **Before a mission**: the bridge works out where the new mission will take the drone, second
  by second (at the sim settings' speeds), against where the other drones will be (their
  missions, or where they are). A mission that would meet one is refused, saying which drone
  and when. If waiting would let the other pass, the card offers **Start in 30 s, after
  Drone 2**: the mission then waits (with a countdown, and **Cancel the mission**), is checked
  again and starts. If waiting won't help (a drone hovering on the way), plan it at
  another height. The flight home is never refused.
- **In the air**: five times a second the bridge looks 6 s ahead. If two drones are heading
  for each other, one **gives way**: it stops and climbs 13 m out of the way (descends,
  near the ceiling). A hovering drone gives way to a moving one, otherwise the one closing
  in, otherwise the higher number. If they'd meet within 2.5 s, the other stops too. Each
  carries on (its mission, its fly-to, or back to where it was) once the other has passed.
  The card and the picker say when a drone is giving way or stopped, and for which drone.
- **Keyboard flying** is never moved by the bridge: it won't let you fly towards another
  drone that's close (that part of the input is dropped; sideways and away still work),
  and the other drone gives way.

A pilot's own command (Pause, Take over controls, a fly-to) ends a hold straight away.

### Saved data

The bridge keeps what it saves in `data/` in the project, mounted into its
container at `/config` and git-ignored: `sim-config.json` (the sim settings) and `tdot.db`
(SQLite: users and sessions, the mission history, saved missions and schedules; `tdot.db-wal` and `tdot.db-shm` are SQLite's working files and
belong with it). It survives restarts and rebuilds; deleting the folder starts afresh (no
users, default settings). To back up the database in one file while the bridge runs:

```bash
docker compose exec bridge python -c "import sqlite3; sqlite3.connect('/config/tdot.db').backup(sqlite3.connect('/config/backup.db'))"
```

### Login

The app asks for a user name and password before it shows or flies anything. Accounts live
in the bridge's SQLite file, `data/tdot.db` next to the sim settings
([sim/bridge/store.py](sim/bridge/store.py)), and are managed from the command line,
inside the bridge container. There's no sign-up in the app.

```bash
docker compose exec bridge python users.py add NAME [--role pilot|viewer]   # asks for the password twice
docker compose exec bridge python users.py list
docker compose exec bridge python users.py passwd NAME                       # also signs them out
docker compose exec bridge python users.py role NAME viewer
docker compose exec bridge python users.py logout NAME                       # ends their sessions
docker compose exec bridge python users.py remove NAME
```

- **Roles:** a *pilot* flies and changes the sim settings. A *viewer* sees the drone, the
  map and the settings, but the bridge refuses their commands and keyboard input (the
  panel says so instead of showing controls).
- **Passwords** are stored as salted scrypt hashes, at least 8 characters. After 5 wrong
  passwords for a name, it's locked for 5 minutes.
- **Sessions:** logging in returns a session token, which the app keeps in the browser
  (`localStorage`) and sends again when it reconnects, so you stay logged in for 30 days
  (each return extends it; set `SESSION_DAYS` on the bridge to change that). Only the
  token's hash is stored. **Log out** is in Settings → Account. Removing a user, a new
  password or `users.py logout` signs them out of open apps within 5 seconds, and a role
  change applies straight away.
- **Not done yet for hosting:** the bridge still speaks plain `ws://` on localhost. Put it
  behind HTTPS/WSS (a reverse proxy) before exposing it, or passwords would cross the
  network in the clear.

### Crash and reset

PX4 doesn't know about buildings, so the app detects collisions (see
[frontend/README.md](frontend/README.md)) and sends `crash`: the bridge cuts the motors
and PX4's physics drops the drone. `reset` restarts PX4: the bridge sends a MAVLink
shutdown (PX4 SITL can't reboot itself), Docker's `restart: unless-stopped` starts it
again at home, and the bridge re-uploads the geofence. For this, the **bridge owns the
Docker network** and PX4 joins it (`network_mode: service:bridge`), so PX4 restarting
doesn't take the bridge's network down.

Don't run `bridge_test.py` with the app open: the app's collision check would react to
the test drone (and could cut its motors).

### Sim config

The simulated drone's settings live in the bridge, which saves them (in
`data/sim-config.json`) and applies them to PX4's parameters whenever PX4
(re)connects and whenever they change, even mid-flight. Change them in the app under
**Settings → Simulation**; they're sent as a `config` command and the bridge checks them
first (ranges, and battery levels in order). Defaults are PX4's own, apart from the battery
and failsafes:

| Setting | Default | PX4 parameter |
| --- | --- | --- |
| Cruise speed (fly-to, missions, Return) | 5 m/s | `MPC_XY_CRUISE` |
| Climb / descent on autopilot | 3 / 1.5 m/s | `MPC_Z_V_AUTO_UP` / `_DN` (and the `MPC_Z_VEL_MAX_*` limits) |
| Take-off / landing speed | 1.5 / 0.7 m/s | `MPC_TKO_SPEED` / `MPC_LAND_SPEED` |
| Keyboard speed | 6 m/s | (the app's keyboard flying) |
| Battery: minutes of hovering, drain follows the load | 20 min, on | `SIM_BAT_DRAIN` (see Battery) |
| Battery levels: low / critical / emergency | 25 / 15 / 5% | `BAT_LOW_THR` / `BAT_CRIT_THR` / `BAT_EMERGEN_THR` |
| At critical: Return then land at emergency, land, or only warn | Return | `COM_LOW_BAT_ACT` |
| Geofence ceiling above home | 120 m | `GF_MAX_VER_DIST` |
| On a breach: Return, hold, land, or only warn | Return | `GF_ACTION` |
| After Return reaches home: land or hover | land | `RTL_LAND_DELAY` |

`FENCE_CEILING_M` and `BATTERY_FLIGHT_MIN` in `docker-compose.yml` set the defaults until
something is saved; `docker compose down -v` forgets the saved settings.

The bridge sets these (and the battery drain rate and Return height) as PX4's *defaults*,
through PX4's console over MAVLink (`param set-default`), not as normal parameter changes.
PX4 saves its parameters to a file after every normal change, and a change landing while
it was saving once froze PX4's MAVLink; the battery drain changes about once a second in
flight, so that happened now and then. Defaults take effect straight away and are never
saved; the bridge clears any saved values for them on connect and sets them again every
time PX4 (re)connects.

### Geofence

Whenever PX4 (re)connects, the bridge uploads the City of Toronto boundary as an
inclusion geofence with the ceiling above home (120 m by default; the drone limit is
122 m) and the breach action (Return by default) from the sim config. PX4 enforces it itself, with or without a browser open.
The fence comes from `frontend/public/data/toronto/boundary-fence.geojson` (made by
`npm run data`, mounted read-only into the bridge). PX4 stores at most 64 fence points,
so the boundary is simplified to ~50 points, within about 500 m of the true line.

### Return home

Return goes home the shortest safe way from wherever the drone is: straight if nothing on
the line is too tall to clear under the ceiling, otherwise round the buildings in the way
by the same shortest-path search as planned missions (see the frontend README), with each
leg at the height that clears its buildings.

- **The Return button**: the app plans that path and PX4 flies it as a mission, like a
  planned mission (back the way the last mission came if there's no other way round), then
  lands at home, or hovers there if Settings → Simulation says so. Only if there's no way at all does it fall back to
  PX4's own Return, with a warning.
- **PX4's own returns** (a geofence breach, low battery): PX4's Return normally flies
  straight home. While the app is open and the drone is flying, the app keeps the path
  home loaded in PX4 as a mission (`returnPath`, re-sent every ~25 m the drone moves),
  and the bridge sets `RTL_TYPE` 2, so PX4's Return follows that mission backwards: from
  the drone, round the buildings, home, then lands. Each height change is a pair of
  points at one spot, so PX4 climbs or descends there, not along a leg. The path is left
  alone during a return or landing, and cleared on landing, when PX4 reconnects, or when
  the last app disconnects (a path from an old position isn't safe to follow); PX4 then
  returns straight home again.
- **The straight-line height**: for that case, on every (re)connect the bridge turns PX4's
  return cone off (it would let it come back lower near home) and sets a high default
  (5 m under the ceiling, 115 m by default); while the app is open it keeps the height at
  10 m above the tallest building on the straight line home (`returnAlt`). If there's no
  way home round the buildings at all, the drone panel warns.

If PX4 takes over while you're flying with the keyboard (geofence, failsafe), the bridge
won't take control back until the keys are released, since re-entering offboard would
count as a pilot takeover and cancel PX4's failsafe.

### Battery

PX4's simulated battery drains while armed and refills when the drone disarms. Out of the
box it stops at 50%, so it never runs out, and it drains at one fixed rate whatever the
drone is doing. The bridge lets it run down to 0% and, about once a second, sets the drain
rate from the load: 20 minutes of hovering from full to empty (by default), about a third
of that rate idling armed on the ground, up to twice it climbing (at 4 m/s), a bit less
descending or cruising at ~8 m/s, and more again flying faster (turn "Drain follows the
load" off for a fixed rate). It also sets PX4's responses with time to act on them: a
warning at 25%, **Return home** at 15%, and **landing where it is** at 5% (over a building
that means onto the roof, which the app counts as a crash). PX4 does all of this itself,
app or no app. The app shows the minutes left in the HUD (estimated from how fast the
battery is dropping) and warns in the drone panel at each level.

Planned missions are checked before take-off: the app estimates the battery for the mission
and for the flight home from the last stop as Return would fly it (straight, or round
tall buildings, each leg at its height, then landing), with the same load model at the
configured speeds, and refuses missions that would get home with less than the critical level. In the
sim, a short mission came within a few percent: it arrived with 67% (62% predicted), and the
flight home used 34% (33% predicted). To try the limits, set a short battery under
Settings → Simulation.

### Missions flown by PX4

A planned mission (and the Return button's flight home) is uploaded to PX4 in one go
and PX4 flies all of it: the take-off, each leg at its height, the climbs and descents
over the stops, hovers, circles and how it ends (hover there, land there, or the way home
round tall buildings, then land). The app plans and checks the mission, turns it into
mission points (`flyRoute`) and then only follows PX4's progress (the status's `route`:
which point it's flying to), so the mission carries on if the browser closes, the computer
sleeps or the link to the app drops. Stops are flown to and stopped at; detour and circle
points are flown through without stopping (circles stay within ~1.5 m of their radius in
the sim, at about 60% of the cruise speed); a hover is its own point with a hold time.
**Pause** in the panel makes PX4 hold where it is, **Carry on** resumes, and **Take over
controls** (or keyboard flying, or PX4 itself, e.g. a low-battery Return) stops the mission.
While a mission is loaded, PX4's own Return follows it backwards (its legs are clear of the
buildings); the usual return path replaces it once the mission is over, and landing clears
it. See [sim/bridge/route.py](sim/bridge/route.py).

### Landing spots

A mission that ends by landing (**Land** under **At the end**) must land at least 10 m from
every building, measured sideways to the building's outline in the City's data. If the last
stop is on a building or closer than that, the planner says so ("Can't land here: Old City
Hall is only 6 m away. Choose a landing spot at least 10 m from any building") and the
mission can't start until you move the stop or end it by hovering or coming home. The same
check applies to saved, scheduled and multi-drone missions, and to missions described in words.
See `landingObstacle` in [frontend/src/drone/routeSafety.ts](frontend/src/drone/routeSafety.ts).

### Missions in words (Claude)

**Plan a mission** has a **Describe your mission** box (shown when the bridge has an API key)
for missions in words, like "go to the eaton centre, circle around it, go two blocks north and
then land" or "fly to the nearest hospital". The app sends the text to the bridge, which asks Claude (`claude-opus-5-5`, low effort, structured
output) to turn it into a list of steps: fly to a place (by name, or the nearest of a type),
move a distance in a direction, circle, height, hover, land, return home. Claude never sees
the map or gives coordinates; the app looks up the places (the geocoder, or the
OpenStreetMap place list from `npm run data`), works out the moves and circles, and runs
the usual mission check. If the request is unclear, Claude asks a question instead of guessing (answer it in the box).
The result replaces the planned stops and sets **At the end** (hover, land, come home). A
circle shows as one stop, centred on the building (or the place's OpenStreetMap outline, for
a big place like a mall) and clear of it by the route corridor. It's checked and flown as
hidden turning points (8–16 a lap), without stopping, at the height that clears every leg
of it; a circle passing right beside a building too tall to fly over bends round it.
A hover waits at its stop for the time asked (it shows as a "Hovers" tag), and a height
("at 50 m") sets the planner's height. In the sim, "go west 150 m, circle there with a 25 m
radius, hover for 10 seconds, then come home" flew as asked and landed at home.
See [sim/bridge/compose.py](sim/bridge/compose.py) (the request and its JSON schema) and
[frontend/src/drone/routeCompose.ts](frontend/src/drone/routeCompose.ts) (steps → mission).

**Several drones in one sentence.** Claude is told which drones there are and which one
you're planning from, and answers with a mission per drone. A request that names no drone
is for the one you're planning; one that names drones ("drone 1 to Osgoode Hall, drone 2
fly 100 m west, drone 3 fly 60 m east", "the other two", "all three") gets a mission each.
Each drone's part goes into its own planner, checked against the buildings as usual (open
that drone in the picker to see or change it), and a **Mission for N drones** card lists
them with distance and time. **Run now** takes control of the drones and starts them as
one multi-drone mission, each high enough for its destination, at the times the bridge
works out so their paths never meet (see "Multi-drone missions"); the card says when a part
waits ("Starts in 20 s, so the paths never meet"). If another pilot is flying one of the
drones, none start. Only drones that are on are offered to Claude. In the sim, the example
above started drone 1 straight away and drones 2 and 3 after 20 s and 1 min, and they never
needed to give way in the air. The card can also **Schedule…** it or **Save as a mission…**.
See
[frontend/src/drone/useFleetPlan.ts](frontend/src/drone/useFleetPlan.ts).

It needs an Anthropic API key, kept in the bridge (never in the browser). Without one the
feature is off and everything else works as before:

```bash
export ANTHROPIC_API_KEY=…      # or put ANTHROPIC_API_KEY=… in a .env file here (git-ignored)
docker compose up -d --force-recreate bridge px4-1 px4-2 px4-3
```

Each request costs roughly 1–3 cents (Opus 5.5 at $4 / $20 per million tokens in / out: a ~2.5k-token prompt, and a short answer plus its thinking).
The bridge's unit tests for it use a fake client, no key needed:

```bash
docker run --rm --entrypoint python tdot/px4-bridge:dev -m unittest compose_test plans_test route_test schedule_test store_test traffic_test -v
```

(`route_test` checks the mission points the bridge accepts; `store_test` the
user accounts, password checks and sessions, the mission history, saved missions and schedules, and the
`users.py` command; `plans_test` the mission plans they keep; `schedule_test` when scheduled
missions fly, through the clock changes, and the checks before each one.)

### Mission history and saved missions

The **Missions** menu (the route icon beside the settings gear) lists every mission flown, the
missions saved by name and the scheduled ones, kept by the bridge in `tdot.db`, so everyone logged in sees the
same lists.

- **History**: each mission and flight home, newest first, ten to a page (**Newer** /
  **Older**) under the day it flew ("Today", "Yesterday", "Sat, Dec 5"): when, which drone
  (a dot in its colour), who flew it, its stops and how it ended ("Done", "Stopped: landed by
  the pilot", "Stopped: keyboard flying took over", "Interrupted" if the bridge restarted
  mid-mission), the distance flown and the battery used. Labels say how it came about:
  **Scheduled**, **Skipped** (a schedule that couldn't start), **Flown
  again** (loaded from a saved mission or the history) and **Flight home** (the Return
  button). The bridge opens a run when PX4 accepts a mission and closes it when the mission
  ends, however that happens; it sends the history a page at a time, each page starting
  after the last entry of the one before, so missions started meanwhile don't shift it.
- **Fly again** loads a past mission into the viewed drone's planner, and **Load into …**
  does the same for a saved mission. Check it and press **Take off** as usual.
- **Save…** under **Take off** in the drone card (or **Save…** on a past mission) names the
  mission. A name that's taken asks to replace it. **Delete…** asks first.

Both keep the mission's plan, not PX4's mission points: the stops with their names, hovers
and circles, how it ends, the height and the words it was described in. The mission
depends on where the drone starts (its take-off, each leg's height over the buildings),
so a mission loaded again is planned and checked afresh from the drone it's loaded into,
which may be a different drone, somewhere else. Viewers can read both lists; only pilots
can fly, save or delete. A mission started without a plan (an older app, the smoke tests)
is kept as its stopping points, named "Point 1", "Point 2", …. See
[sim/bridge/plans.py](sim/bridge/plans.py), [sim/bridge/store.py](sim/bridge/store.py)
and [frontend/src/components/RouteLibrary.tsx](frontend/src/components/RouteLibrary.tsx).

### Scheduled missions

A mission can be flown at set times by the bridge, with nobody watching: once on a date, every
day, on weekdays, at weekends or on chosen days, at a time in Toronto time (`SCHEDULE_TZ`).
Plan the mission for a drone on the ground (or load a saved one), then press **Schedule…**
under **Take off** in the drone card, name it and choose when. The **Scheduled** tab lists
the schedules: when each flies next, how the last run went and the battery it needs, with
**Fly it now** (the same checks, straight away; the next time stays as it was), **Pause** /
**Resume** and **Delete…**.

The bridge has no building data to plan with, so the app works out the mission's PX4
points when you schedule it, from where the drone is then, with the usual checks (buildings,
ceiling, battery, a clear landing spot). The bridge keeps them and flies those. Before each run
it checks that:

- PX4 is up and the drone isn't being reset;
- the drone is on the ground and disarmed, within 10 m of where the mission starts;
- no mission is flying or waiting, and nobody is flying it with the keyboard;
- nobody but the pilot who scheduled it has control;
- the battery covers the mission, the way home and the reserve.

If one fails, or the mission would meet another drone and waiting the time the bridge suggests
won't clear it, the run is skipped and goes in the history with why (for example "Skipped:
not enough battery (35%, it needs 40%)"). A run the bridge missed by over 5 minutes because
it wasn't running is skipped too, not flown late. Missions it starts are in the history with
the schedule's name. A pilot can take control of a drone flying a scheduled mission as usual.
See [sim/bridge/schedule.py](sim/bridge/schedule.py).

### Multi-drone missions

A multi-drone mission has a part for each of 2 or 3 drones: each part a mission of its own
(stops, how it ends, height). Which drone flies which part is chosen when it's flown or
scheduled, so a 3-drone mission can be made with only one drone on.

- **Make one**: in the **Missions** menu, **New multi-drone mission…** (needs at least two
  drones on), choose how many (up to the drones that are on), then **Start planning**. The
  drone card becomes the mission's card: the steps at the top, then the first drone's planner.
  Plan its part, then **Next**, and the same for the next drone; **Done** checks the last part
  and shows the whole mission, with **Run now**, **Schedule…** and **Save as a mission…**.
  Choose a part there to go back and change it. A mission in words that names several drones
  ("drone 1 to the CN Tower, drone 2 circles City Hall") can be saved from its card with
  **Save as a mission…**, and two or three drones flown together show in the history as
  one, also with **Save as a mission…**.
- **Fly one**: on a saved multi-drone mission, **Choose drones…** picks a drone (that's on)
  for each part, and **Plan it on these drones** loads each part into its drone's planner,
  checked against the buildings from where that drone is. The mission card lists the parts
  (open one to change it); **Run now** takes control of the drones and starts them
  together. If one part can't be planned or a drone is being flown by someone else, none
  start.
- **No collisions**: before starting, the bridge works out when each part must set off so no
  part's path meets another's, nor a drone already flying (as in "Keeping the drones
  apart"). A part that would meet another starts later ("Starts in 20 s, so the paths never
  meet"); one that would meet another however long it waited is refused, with which part.
  In the air, the drones still give way to each other as usual.
- **Schedule one**: **Schedule…** on the mission card (every drone on the ground). The
  schedule keeps each part's drone and its points from where that drone is. At its time it
  only flies if every one of its drones is on and passes the checks above; if not, none fly
  and it's skipped with why, for example "Skipped: it needs 3 drones, only 2 are on (Drone 3
  is off)".
- **History**: a multi-drone mission is one entry, labelled **2-drone mission** (or 3), with
  a line per part: which drone, its stops and how it ended.

If a 3-drone mission is chosen with fewer than 3 drones on, **Choose drones…** says to add a
drone first. See [frontend/src/drone/useFleetPlan.ts](frontend/src/drone/useFleetPlan.ts)
and `checkMission` / `scheduleMission` in [sim/bridge/bridge.py](sim/bridge/bridge.py).

### Smoke tests

`flight_test.py` and `bridge_test.py` check home is in Toronto, take off to 20 m and land. `flight_test.py` talks to PX4
directly over MAVLink; `bridge_test.py` goes through the bridge's WebSocket exactly as the
browser does: it logs in (a command before logging in and a wrong password are refused, a
viewer can't fly, the session token logs back in), checks all three drones report from
their own homes, takes control of drone 1 (`E2E_DRONE` picks another; a command before
that is refused), checks the geofence is loaded and the 20 Hz state rate, flies a mission in
PX4 (take off, a stop, a hover, a pause and resume, a turning point, then land at the
right spot; a mission from the ground without a take-off is refused), checks the mission's
entry in the history (who, which drone, done, distance, battery) and saves, replaces,
lists and deletes a saved mission (a viewer can read the history but not save), schedules a
mission from where the drone is and flies it now (skipped with too little battery, then flown;
both in the history), flies forward
with keyboard-style velocity messages, checks the hover and hand-back to Hold, flies to a
point 60 m north, sets a return height and checks Return climbs to it before heading home,
checks bad sim settings are refused and a good one is saved and reported,
asks for a mission in words (refused without an API key; with one, checks Claude plans it, and gives a mission each to two drones named in one sentence),
climbs into the 120 m ceiling and checks PX4 switches to Return, then crashes (motors cut:
it must fall and disarm) and resets (back at home, geofence re-uploaded, return height back
to the safe default). It also turns the drone it flies on if it's off (and back off at the
end; Drone 1 can't be turned off, a real PX4 can't be added), and checks a multi-drone
mission with another drone: when each part starts, scheduling it, and with the other drone
turned off, a skipped run ("it needs 2 drones") that's one entry in the history:

`traffic_flight_test.py` uses drones 2 and 3 (drone 1 is left alone): a mission through a
hovering drone is refused (waiting won't help) and flown 20 m higher; a mission that meets
another drone's mission is refused with a wait, then waits and flies; and two drones sent
straight at each other at the same height: one gives way, they never get close, and both
arrive. It turns drones 2 and 3 on for the test if they're off (and back off after), and
resets both at the end.

`bridge_test.py` and `traffic_flight_test.py` log in as two test users; add them once:

```bash
printf 'e2e-password\n' | docker compose exec -T bridge python users.py add e2e-pilot --password-stdin
printf 'e2e-password\n' | docker compose exec -T bridge python users.py add e2e-viewer --role viewer --password-stdin
```

```bash
docker run --rm --network container:tdot-bridge -v "$PWD/sim/tools:/tools:ro" \
  python:3.12-slim sh -c "pip install -q -r /tools/requirements.txt && python /tools/flight_test.py"

docker run --rm --network container:tdot-bridge -v "$PWD/sim/tools:/tools:ro" \
  python:3.12-slim sh -c "pip install -q -r /tools/requirements.txt && python /tools/bridge_test.py"

docker run --rm --network container:tdot-bridge -v "$PWD/sim/tools:/tools:ro" \
  python:3.12-slim sh -c "pip install -q -r /tools/requirements.txt && python /tools/traffic_flight_test.py"
```

They use `mavsdk-grpc`, MAVSDK-Python's established API (the plain `mavsdk` package
switched to a different native API in v4). They run inside the bridge's network
namespace, which the PX4s share (`network_mode: service:bridge`), because PX4 only sends
MAVLink to localhost by default. The bridge uses each PX4's API link (UDP 14540–14542) and
the flight test the ground-station link (14550), so both can run at once; with three PX4s
all sending there, the flight test flies whichever it hears first.

### How the pieces connect

```
PX4 SITL ──MAVLink/UDP──▶ bridge (MAVSDK) ──WebSocket──▶ React + Cesium app
         ◀── commands ───                  ◀── commands ──
```

WebSocket protocol (see [sim/bridge/bridge.py](sim/bridge/bridge.py)):

| Direction | Message |
|---|---|
| app → bridge | First: `{"type":"login","username":"…","password":"…"}`, or `{"type":"resume","token":"…"}` with a saved session. Nothing else is sent or accepted until one succeeds (60 s, then it closes) |
| bridge → app | `{"type":"auth","ok":true,"user":{"name","role":"pilot"\|"viewer","expiresAt"},"token"?:"…"}` (`token` on login), or `{"type":"auth","ok":false,"error":"…"}`. Sent again if the role changes |
| app → bridge | `{"type":"logout"}`: ends the session; the bridge closes with code 4001 (as it does when a session is ended with `users.py`) |
| | Drone messages carry `"droneId"`: commands (except `config` and `composeRoute`), keyboard `velocity`, `state` and `notice`. `claim` / `release` take and give up control of a drone; every other drone command needs control of it |
| bridge → app | `{"type":"status","config":{…},"ai":true,"drones":[{"id":1,"name":"Drone 1","px4Connected":true,"px4Version":"1.16.2","geofence":{…},"returnAltM":99,"returnPathPoints":4,"route":{"id":"…","current":3,"total":14,"state":"flying"},"controller":"alex"},…]}` on connect and on change (`config`: the sim settings, shared; `ai`: routes in words are available; per drone, `route`: the route PX4 is flying, the point it's flying to and `flying`/`paused`/`done`/`stopped`, or null; `controller`: the pilot flying it, or null) |
| app → bridge | `{"type":"command","id":"…","action":"flyRoute","routeId":"…","points":[{"lat","lon","relAltM","through"?,"holdS"?,"action"?:"takeoff"\|"land"},…]}`: upload the route as a PX4 mission and start it (from the ground it must start with a take-off; it arms); `pauseRoute` / `resumeRoute`: hold, carry on (see [sim/bridge/route.py](sim/bridge/route.py)) |
| bridge → app | `{"type":"state","state":{…}}` at 20 Hz, same fields as the app's `DroneState` |
| app → bridge | `{"type":"command","id":"…","action":"composeRoute","text":"…","context":{"inAir":false,"relAltM":0,"plannerAltM":30,"ceilingM":120}}`: a route in words; the ack carries `"plan":{"summary","questions","steps"}`. Works without PX4; refused when the status's `"ai"` is false (no API key) |
| app → bridge | `{"type":"command","id":"…","action":"takeoff","altitudeM":30}` (`takeoff`, `land`, `rtl`, `hold`, `arm`, `disarm`, `goto` with `lat`/`lon`/optional `relAltM`, `crash`, `reset`, `returnAlt` with `relAltM`: Return's height, and `returnPath` with `points` (drone → home, `lat`/`lon`/`relAltM`): the path PX4's Return follows, both leave keyboard flying alone; `config` with some sim settings: checked, saved and applied, works without PX4) |
| bridge → app | `{"type":"ack","id":"…","ok":false,"error":"…"}` with PX4's reason if refused |
| app → bridge | `{"type":"velocity","forwardMs":5,"rightMs":0,"downMs":0,"yawRateDegS":0}` ~10 Hz while keys are held (keyboard flying; body frame, down positive) |
| bridge → app | `{"type":"notice","level":"error","message":"…"}` e.g. "Take off first" |

Keyboard flying uses PX4's offboard mode: the bridge streams the latest velocity at
20 Hz, hovers if input goes stale (0.5 s) and hands back to PX4 Hold after 3 s without
input (e.g. the tab was closed). Only non-zero input takes control, so the zeros sent
on key release can't override a command sent meanwhile.

## Production

The app runs on a VPS behind Caddy (HTTPS), deployed from `main` by GitHub Actions
(`.github/workflows/deploy.yml`), which won't restart the drones while one is flying. Server
setup, secrets, keys, backups and restoring: [deploy/README.md](deploy/README.md).

Adding someone to the live site, on the server (`ssh ovh`):

```bash
cd /srv/tdot && sudo -u deploy docker compose exec bridge python users.py add NAME --role pilot
```

It asks for the password; `--role viewer` for someone who only watches. The other user
commands (list, passwd, role, logout, remove): [deploy/README.md](deploy/README.md#3-deploying).

## CI

GitHub Actions ([.github/workflows](.github/workflows)):

| Workflow | Runs on | Does |
|---|---|---|
| Frontend | changes under `frontend/` | lint, type-check, unit tests, production build |
| Flight sim | changes under `sim/` or `docker-compose.yml`, or manually | builds PX4 + bridge, fetches the geofence boundary, runs the bridge's unit tests and the smoke tests |

Dependabot opens weekly update PRs for npm, pip, the Docker base image and the Actions.
