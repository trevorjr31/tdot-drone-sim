import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CesiumViewer, type SceneProgress, type TilesStatus } from './components/CesiumViewer'
import { LoadingScreen } from './components/LoadingScreen'
import { DroneHud } from './components/DroneHud'
import { DronePanel } from './components/DronePanel'
import { GeofenceInfo } from './components/GeofenceInfo'
import { LoginScreen } from './components/LoginScreen'
import { SimSettings } from './components/SimSettings'
import { LayerList } from './components/LayerList'
import { SettingsMenu, SettingsSection, TopMenu, TopMenus } from './components/SettingsMenu'
import { AddDrone } from './components/AddDrone'
import { NewDroneTile, type HomePick } from './components/HomePicker'
import { TORONTO_GEOID_OFFSET_M } from './config'
import { BottomDock, type DockTab } from './components/BottomDock'
import { SMALL_SCREEN, useMediaQuery } from './hooks/useMediaQuery'
import { DronePicker } from './components/DronePicker'
import { FleetPlan, MissionStepButtons, MissionSteps } from './components/FleetPlan'
import { MissionActions } from './components/MissionActions'
import { RouteLibrary } from './components/RouteLibrary'
import type { DroneView } from './drone/droneView'
import { useDrone } from './drone/useDrone'
import { LANDING_CLEARANCE_M } from './drone/routeSafety'
import { useFleet } from './drone/useFleet'
import { useFleetPlan, useFleetSlots } from './drone/useFleetPlan'
import { droneColour } from './drone/droneColours'
import { useRouteLibrary } from './drone/useRouteLibrary'
import { SearchBox } from './components/SearchBox'
import type { MapApi } from './places/types'
import { LAYERS, loadVisibility, saveVisibility, type LayerId, type LayerStatus, type LayerVisibility } from './layers/layerState'

type LayerStatuses = Partial<Record<LayerId, { status: LayerStatus; message?: string }>>

function App() {
  const [tilesStatus, setTilesStatus] = useState<TilesStatus | null>(null)
  // The first view loading: the loading screen stays until it's ready.
  const [sceneProgress, setSceneProgress] = useState<SceneProgress | null>(null)
  const [sceneReady, setSceneReady] = useState(false)
  const onSceneReady = useCallback(() => setSceneReady(true), [])
  const [visibility, setVisibility] = useState<LayerVisibility>(loadVisibility)
  const [layerStatus, setLayerStatus] = useState<LayerStatuses>({})
  const [mapApi, setMapApi] = useState<MapApi | null>(null)
  const [hudVisible, setHudVisibleState] = useState(loadHudVisible)
  const setHudVisible = useCallback((on: boolean) => {
    setHudVisibleState(on)
    try {
      localStorage.setItem(HUD_KEY, on ? '1' : '0')
    } catch {
      // ignore: private mode, blocked storage
    }
  }, [])

  // One connection to the bridge; a useDrone per drone slot (each keeps its own planning and
  // flight state while another is viewed). The panel, HUD and keyboard follow the viewed one.
  const small = useMediaQuery(SMALL_SCREEN)
  const [dockTab, setDockTab] = useState<DockTab>('drone')
  const fleet = useFleet()
  const [droneViews, setDroneViews] = useState<DroneView[]>([])
  // A route described in words for several drones: each drone's part in its own planner.
  const fleetPlan = useFleetPlan(fleet.connection)
  const map = { pickLocation: mapApi?.pickLocation, searchPlace: mapApi?.searchGoogle, onFleetPlan: fleetPlan.onFleetPlan }
  const { links, selectedId } = fleet
  const d1 = useDrone({ link: links[0], active: selectedId === 1, droneView: droneViews[0] ?? null, ...map })
  const d2 = useDrone({ link: links[1], active: selectedId === 2, droneView: droneViews[1] ?? null, ...map })
  const d3 = useDrone({ link: links[2], active: selectedId === 3, droneView: droneViews[2] ?? null, ...map })
  const slots = [d1, d2, d3]
  useFleetSlots(fleetPlan, slots)
  const drone = slots[selectedId - 1] ?? d1
  // A new mission for several drones, planned a drone at a time on one card: the drone being planned now.
  const plan = fleetPlan.plan
  const building = plan?.kind === 'build' && !plan.started
  const stepId = building && plan.step < plan.droneIds.length ? plan.droneIds[plan.step] : null
  const panelDrone = stepId !== null ? slots[stepId - 1] : drone

  // Drones that are off are hidden everywhere; "Add a drone" turns the next one on.
  const canFly = fleet.auth.user?.role === 'pilot'
  // The loading screen waits for the viewed drone only when PX4 is there to place it.
  const waitForDrone = fleet.auth.status === 'connected' && fleet.drones.some((d) => d.id === selectedId)
  const offDrones = fleet.all.filter((d) => !d.enabled)
  const { setEnabled, select } = fleet
  // Adding a drone: its home picked on the map (clear of buildings and the other drones), then turned on there.
  const [homePick, setHomePick] = useState<HomePick | null>(null)
  const { buildingNear } = d1
  const dronesAt = fleet.drones.map((d) => {
    const st = slots[d.id - 1].hud?.state
    return st && { name: d.name, lat: st.lat, lon: st.lon }
  })
  const dronesAtRef = useRef(dronesAt)
  useEffect(() => {
    dronesAtRef.current = dronesAt
  })
  const pickHome = useCallback(
    async (id: number, name: string) => {
      if (!mapApi) return
      setHomePick({ id, name, phase: 'picking', home: null, problem: null, error: null })
      const at = await mapApi.pickLocation()
      if (!at) {
        setHomePick((h) => (h?.id === id && h.phase === 'picking' ? null : h))
        return
      }
      mapApi.showPlace({ id: 'drone-home', kind: 'preset', title: `${name} starts here`, target: { type: 'point', lon: at.lon, lat: at.lat } })
      let problem: string | null = null
      if (at.heightM === undefined) problem = 'Couldn’t find the ground there: zoom in and pick again.'
      const near = problem ? null : await buildingNear(at)
      if (near)
        problem =
          near.distanceM <= 0
            ? `That’s on ${near.name ?? 'a building'}: pick open ground at least ${LANDING_CLEARANCE_M} m from any building.`
            : `${near.name ?? 'A building'} is only ${Math.round(near.distanceM)} m away: pick a spot at least ${LANDING_CLEARANCE_M} m from any building.`
      const other = dronesAtRef.current.find((o) => o && distanceM(o, at) < HOME_SPACING_M)
      if (!problem && other) problem = `${other.name} is only ${Math.round(distanceM(other, at))} m away: pick a spot at least ${HOME_SPACING_M} m from the other drones.`
      const home = at.heightM === undefined ? null : { lat: at.lat, lon: at.lon, altM: Math.round((at.heightM - TORONTO_GEOID_OFFSET_M) * 10) / 10 }
      setHomePick((h) => (h?.id === id ? { ...h, phase: 'confirm', home, problem } : h))
    },
    [mapApi, buildingNear],
  )
  // "+" turns into the next drone's tile in the picker: its type first, then its home.
  const nextOff = offDrones[0]
  const startAdding = () => {
    if (!nextOff || homePick) return
    setHomePick({ id: nextOff.id, name: nextOff.name, phase: 'type', home: null, problem: null, error: null })
  }
  const confirmHome = async () => {
    const h = homePick
    if (!h?.home) return
    setHomePick({ ...h, phase: 'adding', error: null })
    try {
      await setEnabled(h.id, true, h.home)
      mapApi?.clearPin()
      setHomePick(null)
      select(h.id)
    } catch (e) {
      setHomePick({ ...h, phase: 'confirm', error: e instanceof Error ? e.message : String(e) })
    }
  }
  const cancelHome = () => {
    mapApi?.cancelPickLocation()
    mapApi?.clearPin()
    setHomePick(null)
  }
  const backToType = () => {
    mapApi?.cancelPickLocation()
    mapApi?.clearPin()
    setHomePick((h) => h && { ...h, phase: 'type', home: null, problem: null, error: null })
  }
  const homeCard = homePick && (
    <NewDroneTile
      pick={homePick}
      onSimulation={() => void pickHome(homePick.id, homePick.name)}
      onAdd={() => void confirmHome()}
      onPickAgain={() => void pickHome(homePick.id, homePick.name)}
      onBack={backToType}
      onCancel={cancelHome}
    />
  )
  const onIds = fleet.drones.map((d) => d.id).join()
  useEffect(() => {
    const on = new Set(onIds.split(',').map(Number))
    droneViews.forEach((v, i) => v.setVisible(!onIds || on.has(i + 1)))
  }, [droneViews, onIds])

  // Saved routes and the history (fetched while the card is open).
  const [libraryOpen, setLibraryOpen] = useState(false)
  const library = useRouteLibrary(fleet.connection, libraryOpen, fleet.auth.status === 'connected')
  const viewedName = drone.panel.px4.name
  const loadBlocked =
    fleet.auth.user?.role !== 'pilot'
      ? 'You’re logged in as a viewer: you can look, not fly.'
      : !drone.mine
        ? `Take control of ${viewedName} to fly one of these.`
        : drone.library.autopilot
          ? `${viewedName} is flying a mission: take over first.`
          : null
  const scheduleBlocked = drone.hud?.state.inAir
    ? `Land ${viewedName} first: a scheduled mission takes off from where it is on the ground.`
    : null

  // The search box lives in the drone card's Plan a route step: a chosen place is marked
  // on the map and becomes the route's destination.
  const { routeToPlace } = panelDrone
  const searchApi = useMemo<MapApi | null>(
    () =>
      mapApi && {
        ...mapApi,
        showPlace: (place) => {
          mapApi.showPlace(place)
          routeToPlace(place)
        },
      },
    [mapApi, routeToPlace],
  )


  useEffect(() => saveVisibility(visibility), [visibility])

  const toggle = useCallback((id: LayerId) => setVisibility((v) => ({ ...v, [id]: !v[id] })), [])

  const onLayerStatus = useCallback((id: LayerId, status: LayerStatus, message?: string) => {
    setLayerStatus((s) => ({ ...s, [id]: { status, message } }))
  }, [])

  // Keyboard shortcuts: the letter shown next to each layer in the panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      const layer = LAYERS.find((l) => l.shortcut.toLowerCase() === e.key.toLowerCase())
      if (layer && layerStatus[layer.id]?.status !== 'error') toggle(layer.id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggle, layerStatus])

  // A missing data file affects all City layers the same way; show it once.
  const dataError = layerStatus.neighbourhoods?.status === 'error' ? layerStatus.neighbourhoods.message : undefined

  // The drone card (with a mission card for several drones above it), the readouts: in the
  // sidebar and bottom right, or on small screens one at a time in a dock along the bottom.
  const planItems = (plan?.droneIds ?? []).map((id) => {
      const slot = slots[id - 1]
      const p = slot.panel.px4
      return {
        id,
          name: p.name,
          compose: p.compose,
          stops: p.routeStops.length,
          estimate: p.routeEstimate,
          inAir: slot.panel.inAir,
          controller: slot.controller,
          mine: slot.mine,
          result: plan?.results[id],
        }
      })
  // Its review once every part is planned (choosing a part goes back to that step), or a mission from words or a saved one.
  const fleetCard = plan && stepId === null && (
    <FleetPlan
      plan={plan}
      items={planItems}
      timeZone={library.timeZone}
      canEdit={canFly}
      onSelect={(id) => {
        if (building) fleetPlan.edit(plan.droneIds.indexOf(id))
        select(id)
      }}
      onStartAll={() => void fleetPlan.startAll()}
      onSchedule={async (name, spec) => {
        const s = await fleetPlan.scheduleAll(name, spec)
        await library.refresh()
        return s
      }}
      onSave={async (name) => {
        const m = fleetPlan.mission()
        if (typeof m === 'string') throw new Error(m)
        return library.save(name, m)
      }}
      onCancel={fleetPlan.cancel}
      onClose={fleetPlan.close}
    />
  )
  // The viewed drone's part in a mission for several drones (not flown yet), if it has one.
  const part = plan && !plan.started ? plan.droneIds.indexOf(selectedId) : -1
  const missionCard = plan &&
    stepId !== null && {
      header: <MissionSteps plan={plan} items={planItems} onSelect={(id) => {
        fleetPlan.edit(plan.droneIds.indexOf(id))
        select(id)
      }} />,
      footer: (
        <MissionStepButtons
          plan={plan}
          items={planItems}
          onNext={async () => {
            const id = await fleetPlan.next()
            if (id !== null) select(id)
          }}
          onBack={() => {
            const id = fleetPlan.back()
            if (id !== null) select(id)
          }}
          onCancel={fleetPlan.cancel}
        />
      ),
    }
  const plannedRoute = drone.library.plannedRoute
  const dronePanel = building && stepId === null ? null : (
    <DronePanel
      {...panelDrone.panel}
      routeSearch={<SearchBox api={searchApi} />}
      mission={missionCard || null}
      routeActions={
        canFly &&
        plannedRoute &&
        part < 0 && (
          <MissionActions
            planned={plannedRoute}
            droneName={viewedName}
            timeZone={library.timeZone}
            scheduleBlocked={!drone.mine ? `Take control of ${viewedName} first` : scheduleBlocked}
            onSave={library.save}
            onSchedule={async (name, spec) => {
              const s = await drone.library.schedule(name, spec)
              await library.refresh()
              return s
            }}
          />
        )
      }
    />
  )
  const hudProps = { info: drone.hud, collision: drone.collision, battery: drone.battery }

  return (
    <>
      {/* The map, and the keys it needs, only come once logged in. */}
      {fleet.auth.mapKeys && (
        <CesiumViewer
          mapKeys={fleet.auth.mapKeys}
          visibility={visibility}
          onTilesStatus={setTilesStatus}
          onLayerStatus={onLayerStatus}
          onMapReady={setMapApi}
          droneSources={links}
          // Picking a new drone's home: no drone holds the camera, so the map can be roamed.
          activeDroneId={homePick && homePick.phase !== 'type' ? undefined : selectedId}
          onDroneViews={setDroneViews}
          waitForDrone={waitForDrone}
          onSceneProgress={setSceneProgress}
          onSceneReady={onSceneReady}
        />
      )}
      <aside className="sidebar">
        {(fleet.drones.length > 1 || (canFly && offDrones.length > 0)) && (
          <DronePicker
            drones={fleet.drones.map((d) => {
              const slot = slots[d.id - 1]
              return {
                id: d.id,
                name: d.name,
                status: slot.panel.px4.status,
                flightMode: slot.hud?.state.flightMode ?? null,
                inAir: slot.panel.inAir,
                battery: slot.hud?.state.battery ?? null,
                controller: slot.controller,
                mine: slot.mine,
                traffic: slot.traffic,
              }
            })}
            selectedId={selectedId}
            onSelect={fleet.select}
            adding={homeCard}
          >
            {canFly && nextOff && !homePick && <AddDrone variant="tile" active={false} onStart={startAdding} />}
          </DronePicker>
        )}
        {!small && fleetCard}
        {!small && dronePanel}
      </aside>
      <TopMenus>
        <TopMenu
          label="Missions"
          open={libraryOpen}
          onOpenChange={setLibraryOpen}
          menuClassName="missions-menu"
          icon={
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
              <path
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M6 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM8 17h7a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h7"
              />
            </svg>
          }
        >
          <RouteLibrary
            saved={library.saved}
            runs={library.runs}
            history={library.history}
            schedules={library.schedules}
            timeZone={library.timeZone}
            error={library.error}
            droneName={viewedName}
            loadBlocked={loadBlocked}
            onLoad={(plan, from, source) => {
              if (drone.library.loadPlan(plan, from, source)) setLibraryOpen(false)
            }}
            onNewMission={(count) => {
              // The first drones that are on and free (not flown by someone else, nor flying a mission).
              const free = fleet.drones.filter((d) => {
                const slot = slots[d.id - 1]
                return !(slot.controller && !slot.mine) && !slot.library.autopilot
              })
              if (free.length < count) return `Only ${free.length} of the drones ${free.length === 1 ? 'is' : 'are'} free now`
              const ids = free.slice(0, count).map((d) => d.id)
              try {
                fleetPlan.startBuild(ids)
              } catch (e) {
                return e instanceof Error ? e.message : String(e)
              }
              select(ids[0])
              setLibraryOpen(false)
              return null
            }}
            canEdit={fleet.auth.user?.role === 'pilot'}
            onSave={library.save}
            enabledDrones={fleet.drones}
            onLoadMission={(plan, name, droneIds) => {
              try {
                fleetPlan.loadMission(plan, name, droneIds)
              } catch (e) {
                return e instanceof Error ? e.message : String(e)
              }
              fleet.select(droneIds[0])
              setLibraryOpen(false)
              return null
            }}
            onDelete={library.remove}
            onPauseSchedule={library.pauseSchedule}
            onRunSchedule={library.runSchedule}
            onDeleteSchedule={library.removeSchedule}
            droneNameOf={(id) => fleet.drones.find((d) => d.id === id)?.name ?? `Drone ${id}`}
          />
        </TopMenu>
        <SettingsMenu>
          {fleet.auth.user && (
            <SettingsSection title="Account">
              <div className="account">
                <span className="account__who">
                  {fleet.auth.user.name} <span className="account__role">· {fleet.auth.user.role}</span>
                </span>
                <button type="button" className="btn btn--small" onClick={fleet.auth.logout}>
                  Log out
                </button>
              </div>
            </SettingsSection>
          )}
          {fleet.all.length > 1 && (
            <SettingsSection title="Drones">
              <ul className="drone-list">
                {fleet.drones.map((d) => {
                  const slot = slots[d.id - 1]
                  const busy = slot.panel.inAir || slot.library.autopilot
                  const others = slot.controller && !slot.mine
                  return (
                    <li key={d.id} className="drone-list__row">
                      <span className="layer-row__swatch" style={{ background: droneColour(d.id) }} aria-hidden />
                      <span className="drone-list__name">{d.name}</span>
                      {d.id === fleet.all[0]?.id ? (
                        <span className="drone-list__note">Always on</span>
                      ) : (
                        canFly && (
                          <button
                            type="button"
                            className="btn btn--small"
                            disabled={busy || !!others}
                            title={busy ? `Land ${d.name} first` : others ? `${slot.controller} is flying it` : `Hide ${d.name}; add it again any time`}
                            onClick={() => void setEnabled(d.id, false).catch((e) => window.alert(e instanceof Error ? e.message : String(e)))}
                          >
                            Turn off
                          </button>
                        )
                      )}
                    </li>
                  )
                })}
              </ul>
              {canFly && offDrones.length > 0 && (
                <div className="drone-list__add">
                  <AddDrone variant="button" active={!!homePick} onStart={startAdding} />
                </div>
              )}
            </SettingsSection>
          )}
          <SettingsSection title="Layers">
            <LayerList visibility={visibility} status={layerStatus} onToggle={toggle} />
          </SettingsSection>
          <SettingsSection title="Drone">
            <ul className="layer-panel__list">
              <li>
                <label className="layer-row" title="Height, speed, battery and other readouts (bottom right). Warnings show either way.">
                  <input type="checkbox" checked={hudVisible} onChange={(e) => setHudVisible(e.target.checked)} />
                  <span className="layer-row__swatch" style={{ background: '#9aa4b2' }} aria-hidden />
                  <span className="layer-row__label">Flight readouts</span>
                </label>
              </li>
              <li>
                <label className="layer-row" title="The line showing where the drone has flown, in its colour">
                  <input type="checkbox" checked={drone.trailVisible} onChange={(e) => drone.setTrailVisible(e.target.checked)} />
                  <span className="layer-row__swatch" style={{ background: droneColour(selectedId) }} aria-hidden />
                  <span className="layer-row__label">Flight trail</span>
                </label>
              </li>
            </ul>
          </SettingsSection>
          <SettingsSection title="Geofence">
            <GeofenceInfo
              status={drone.panel.px4.status}
              geofence={drone.panel.px4.geofence}
              returnPlan={drone.returnPlan}
              config={drone.simConfig}
            />
          </SettingsSection>
          <SettingsSection title="Simulation">
            <SimSettings
              key={JSON.stringify(drone.simConfig)}
              config={drone.simConfig}
              onSave={drone.updateSimConfig}
              canSave={
                fleet.auth.user?.role === 'pilot' &&
                (drone.panel.px4.status === 'connected' || drone.panel.px4.status === 'px4-offline')
              }
              lockedReason={fleet.auth.user?.role === 'viewer' ? 'Viewers can see these but not change them.' : undefined}
            />
          </SettingsSection>
          <p className="layer-panel__footer">
            City data:{' '}
            <a href="https://open.toronto.ca/" target="_blank" rel="noopener noreferrer">
              City of Toronto Open Data
            </a>{' '}
            (OGL – Toronto). Places:{' '}
            <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">
              © OpenStreetMap contributors
            </a>{' '}
            (ODbL)
          </p>
        </SettingsMenu>
      </TopMenus>
      {small ? (
        <BottomDock
          tab={dockTab}
          onTab={setDockTab}
          drone={
            <>
              {fleetCard}
              {dronePanel}
            </>
          }
          stats={<DroneHud {...hudProps} docked />}
          alerts={<DroneHud {...hudProps} docked showReadouts={false} />}
        />
      ) : (
        <DroneHud {...hudProps} showReadouts={hudVisible} />
      )}
      {tilesStatus?.state === 'error' && (
        <div className="banner">
          Couldn't load photorealistic 3D tiles{tilesStatus.source ? ` (via ${tilesStatus.source})` : ''}:{' '}
          {tilesStatus.message}
          <br />
          Check <code>CESIUM_ION_TOKEN</code> / <code>GOOGLE_MAPS_API_KEY</code> in the bridge's <code>.env</code> (or{' '}
          <code>VITE_…</code> in <code>frontend/.env.local</code> for the dev server).
        </div>
      )}
      {dataError && <div className="banner banner-bottom">City of Toronto layers unavailable: {dataError}</div>}
      {fleet.auth.status === 'login-needed' ? (
        <LoginScreen onLogin={fleet.auth.login} />
      ) : (
        <LoadingScreen status={fleet.auth.status} progress={sceneProgress} withDrone={waitForDrone} done={sceneReady} />
      )}
    </>
  )
}

const HUD_KEY = 'tdot.hudVisible'

/** How far apart drones' homes must be. */
const HOME_SPACING_M = 10

/** Metres between two points (flat: they're close). */
function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const dy = (a.lat - b.lat) * 111_320
  const dx = (a.lon - b.lon) * 111_320 * Math.cos((a.lat * Math.PI) / 180)
  return Math.hypot(dx, dy)
}

/** Flight readouts on/off, remembered in this browser (on by default). */
function loadHudVisible(): boolean {
  try {
    return localStorage.getItem(HUD_KEY) !== '0'
  } catch {
    return true
  }
}

export default App
