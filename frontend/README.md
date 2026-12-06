# TDot Drone Sim: frontend

React + TypeScript + Vite app that renders a 3D City of Toronto with CesiumJS.

## Setup

```bash
npm install
cp .env.example .env.local   # then fill in VITE_CESIUM_ION_TOKEN
npm run data                 # download + prepare City of Toronto data
npm run dev                  # http://localhost:5173
```

## Keys (`.env.local`, git-ignored)

| Variable | Needed for |
|---|---|
| `VITE_CESIUM_ION_TOKEN` | Cesium imagery/terrain, and Google Photorealistic 3D Tiles via ion |
| `VITE_GOOGLE_MAPS_API_KEY` | Optional. Streams Google 3D Tiles directly from Google instead of ion |

The map isn't drawn until you log in to the bridge: the bridge hands the browser its keys
(`CESIUM_ION_TOKEN`, `GOOGLE_MAPS_API_KEY` in the repo's `.env`) with the login, so a
production build has no keys in it. The `VITE_` keys above are a dev-server fallback for when
the bridge has none; `npm run build` leaves them out.

## City of Toronto data

The City's open data API doesn't allow browser requests (no CORS), so
`npm run data` ([scripts/fetch-toronto-data.ts](scripts/fetch-toronto-data.ts))
downloads datasets from open.toronto.ca, trims and simplifies them with mapshaper,
and writes GeoJSON to `public/data/toronto/` (git-ignored). Downloads are cached
in `.data-cache/`; pass `-- --refresh` to re-download.

| Dataset | Output |
|---|---|
| City boundary | `boundary.geojson` |
| Neighbourhoods (158) | `neighbourhoods.geojson` |
| City boundary for PX4's geofence (~50 points) | `boundary-fence.geojson` |
| 3D Massing (~430k buildings, newest year) | `massing/{col}_{row}.json` in ~1 km grid tiles + `massing/index.json` (~145 MB total) |
| Address Points (~525k civic addresses) | joined into the massing tiles (no file of its own) |
| Places by type from OpenStreetMap (hospitals, police and fire stations, schools, universities, libraries, parks, subway and train stations, stadiums, museums, malls, helipads) | `places.json` |

The massing step takes ~30 s and needs a few GB of RAM. It also downloads the City's
address points (~175 MB CSV) and gives each building the addresses inside its footprint;
a point on no footprint (many sit mid-lot) goes to the nearest building within 15 m that
has no address of its own. About 93% of buildings end up with an address, plus a place
name where the City has one (e.g. "Old City Hall") and the ward. The grid is defined once in
[src/data/massingGrid.ts](src/data/massingGrid.ts) and shared by the script and the app,
which loads tiles within ~2.5 km of the camera.

`places.json` comes from OpenStreetMap through the Overpass API (not open.toronto.ca), for
"the nearest hospital" and the like: the geocoder finds places by name but can't search
by type near a point. Each place has a centre and rough size; a place mapped twice (a point
and its building) is kept once. The rules are in [src/places/nearby.ts](src/places/nearby.ts).
Overpass is often busy, so the script tries a few servers and retries once; run just this
step with `npm run data -- --only=places`.

City elevations are metres above sea level; Cesium uses the WGS84 ellipsoid. The
conversion (`TORONTO_GEOID_OFFSET_M` in [src/config.ts](src/config.ts)) was measured
against Google's 3D Tiles.

The app reads data only through [src/data/torontoData.ts](src/data/torontoData.ts),
so it can later point at a backend instead.

## Search

The search box lives in the Drone panel's **Plan a mission** step (press **/** to focus it
there). It finds addresses, intersections, landmarks
and the City's 158 neighbourhoods:

- Neighbourhoods and saved places match instantly as you type (local data).
- Addresses and landmarks come from Google's geocoder via Cesium ion (required by
  Google's terms when using its 3D Tiles), after a short pause or on Enter. Queries are
  pinned to Toronto; results far outside it are dropped, and ones outside the City
  boundary are tagged.
- A chosen result becomes the mission's destination and drops a pin; the camera stays on
  the drone.
- Saved places live in [src/places/presets.ts](src/places/presets.ts). Most are
  defined by name/address and looked up once per browser; recent searches are remembered.

## Drone

The drone is PX4, via the bridge: start them with `docker compose up -d` at the repo root
(see the top-level README). The app connects on start and keeps retrying, so the bridge
can start before or after it; the **Drone** panel shows the connection status. Once
connected it asks you to **log in** (accounts are added on the bridge, see the main README's
"Login") and remembers the session in the browser; **Log out** is in Settings → Account. A
*viewer* sees everything but gets no controls. There are three drones: the picker above
the card switches which one you're viewing (camera, card and readouts follow it), and a
pilot clicks **Take control** before flying one (see the main README's "Three drones"). Override
the address with `VITE_BRIDGE_URL`. Telemetry arrives as a
[`DroneState`](src/drone/types.ts).

- **Before a flight** the panel shows two choices (the connection status is always visible
  in its header, even when collapsed):
  - **Free fly**: takes off straight away (to 30 m) and goes to the controls.
  - **Plan a mission**: choose a destination (*Pick on map*, or search for a place; a point
    picked on the map is named after the building there, with a "Building · height" tag, or
    shown as its coordinates if there's no building or it has no name or address); add
    more stops the same way (up to 8) to visit them in order, reorder them with ↑ or
    remove them with ×. Set the **height** to arrive at, what to do **at the end** (*Hover*
    there, *Land* there, refused if the last stop is on a building, or *Come home*, flown
    like the Return button) and **Take off**. Or describe the mission in words (see the main
    README's "Missions in words"): it can also hover at stops and circle places. The panel shows
    the mission's **distance and flight time** (at the sim config's speeds, calibrated in the
    sim) and its **battery**: what's left at the last stop and back home after flying home
    from there the way Return would (round tall buildings if it has to). Take off is refused if it would get home with less than the critical level
    (15% by default). The map shows the stops and the path, dashed, in the drone's colour (Drone 1 blue, Drone 2 orange, Drone 3 green, also on its tab in the drone picker). PX4 flies the whole mission itself (it carries on
    if the page closes): the panel shows which stop it's heading for, the distance and time
    to go, **Pause** / **Carry on** (PX4 holds where it is, then resumes), and **Take over
    controls**, which stops the mission (PX4 holds where it is) and switches to the manual
    controls below. *Back* returns to the choice.
  - **Route safety**: PX4 doesn't know about buildings, so the app checks the straight line
    of each leg against the City massing (a 15 m strip either side) and the panel names the
    tallest building on the way. Each leg is flown at a crossing height 10 m above its
    tallest building (or your height, if higher): the drone changes height straight up or
    down, at the start or over a stop, never on the way, and descends to your height over
    the last stop. A leg that can't be flown straight because a building is too tall to
    clear under the ceiling goes **round** it instead, by the shortest path: the planner
    searches the area for a way that stays 15 m from every building too tall to cross 5 m
    under the ceiling, straightens it into a few turning points, and flies those as hidden
    waypoints (the panel names the building and how much longer the way round is). Take off
    is refused only if there's no way round within 2.5 km, or if your height is too low for
    the last stop itself.

  After landing (or Reset after a crash) the panel returns to this choice. Refusals
  (e.g. pre-arm checks failing) show in the panel.
- **In flight** (free fly, or after taking over): **Hold**, **Return** and **Land**, plus
  **keyboard flying**: **W/S** (or ↑/↓) forward/back, **A/D** slide, **←/→** (or Q/E)
  turn, **Space/Shift** up/down. The bridge puts PX4 in offboard mode and streams the
  velocity; letting go hovers, and after 3 s idle PX4 is handed back to Hold.
  **Plan a mission** at the bottom opens the mission planner in the air: choose the stops
  and height, then **Fly there** hands over to the autopilot (same building checks; from the
  air it never descends before arriving). *Back* returns to the controls.
  **Return** flies home on autopilot (as a PX4 mission) by the shortest safe way: straight, or round buildings
  too tall to fly over, each leg at a height that clears its buildings, then lands. While
  flying, the same path is kept loaded in PX4 so its own returns (geofence, low battery)
  follow it too (see "Return home" in the top-level README). If there's no way round under
  the ceiling at all, the panel warns.
  **Land** over a building asks first: PX4 lands straight down and doesn't know the
  building is there, so the drone would crash onto the roof. *Return home* is offered
  instead.
  **Battery**: the panel warns when it's low (25%: head home), critical (15%: PX4 is
  flying home) and empty (5%: PX4 is landing where it is), with the minutes until PX4
  acts (see "Battery" in the top-level README).
- **Camera**: always a chase camera on the drone. It starts behind and above it and swings
  round to stay behind as it turns; **drag** to rotate around the drone, **scroll** to zoom
  (3 m to 30 km), straight through any building in the way. Your angle and zoom are kept as it flies. There's no free camera or Home
  button for now.
- **HUD** (bottom-right): height above whatever is below (ground or roof), altitude above
  sea level, speed, climb, heading, distance from home, battery (with minutes of flight
  left, once it can tell), flight mode, armed state,
  and a warning above Transport Canada's 122 m (400 ft) limit. **Settings → Flight
  readouts** hides it (remembered in this browser); crash, collision and height-limit
  warnings still appear.
- The model is a small X-frame quadcopter (front propellers red, back ones light, so the
  heading reads from any angle) whose propellers spin while it's armed and spin down when
  it disarms or crashes. It's drawn 4× real size so it's visible from the chase camera; a dot in the
  drone's colour marks it from far away, a dashed line drops to the ground, and a trail in its colour shows the path.
- **Building collisions**: every state is checked against City massing footprints near the
  drone (tiles load around it; the massing is never drawn on the map). Inside a
  footprint and below its roof (the building's highest point), or within 2.5 m of its wall,
  is a **crash**. The impact point is where the drone's path met the wall (found by
  bisecting between the last two samples), so it never goes inside. The drone tumbles and
  falls from there onto whatever is below in the 3D scene and lies there as a wreck; with
  PX4 the motors are cut (flight termination). **Reset drone** in the panel restarts PX4
  with the drone back at home.

  The 2.5 m margin covers half the drawn drone (it's 4× size) plus the usual 1–2 m
  difference between City footprints and Google's 3D buildings. The HUD's **Building**
  readout gives the distance to the nearest building at the drone's height (amber under
  15 m, red under 5 m). PX4's own physics still doesn't know about buildings.
- **Settings → Geofence** shows the fence PX4 enforces: status, area (City of Toronto
  boundary), ceiling, breach action and the current Return height (see the top-level
  README). The panel only mentions it if the upload failed.
- **Settings → Simulation** sets the simulated drone: speeds (cruise, climb, descent,
  take-off, landing, keyboard), battery (minutes of hovering, whether the drain follows the
  load, the low / critical / emergency levels and what PX4 does at critical), the geofence
  ceiling and breach action, and whether Return lands or hovers at home. *Apply* sends them
  to the bridge, which checks, saves and applies them to PX4 straight away (see "Sim config"
  in the top-level README). Mission estimates and battery checks use them.

In dev builds `window.viewer` and `window.tdot` (`{ px4, droneView }`) are available in
the browser console for debugging.

## Controls

Drag rotates around the drone, scroll zooms. Click a neighbourhood or
building for details: the card opens folded to just its title (the name or address);
the ▸ button, or a click on the title, shows the details.

The map is always the photorealistic 3D city. **Settings** (the gear, top-right) has the **Layers** toggles for
the two overlays, **N** neighbourhoods and **B** city boundary (remembered in this
browser), the **Drone** options (flight readouts, flight trail) and the **Geofence**
details. The City 3D Massing data is never drawn: it runs in the
background for building collisions, the HUD's building distance, and click info.

What a click shows depends on how far out the camera is (from the drone it chases):

- **Close in** (under 60 m, e.g. the starting chase view): nothing, so clicks while flying
  don't open cards.
- **Mid zoom** (up to 1.5 km): the address. On a building, its name (or address) as the
  title, its addresses, neighbourhood, ward and heights from the City footprint under the
  click; off one, the nearest address within 40 m ("Near …"), else the neighbourhood.
- **Far out**: the neighbourhood, even on a building.

The neighbourhood comes from the City's outlines, so it works with the Neighbourhoods
layer hidden too. Picking a point for a mission stop or a drone's home works at any zoom.
Buildings are matched by footprint only, because from far away the clicked 3D position
is too imprecise vertically to tell a roof from the ground.

Contains information licensed under the Open Government Licence – Toronto.
Places data © OpenStreetMap contributors, under the Open Database Licence (ODbL).
