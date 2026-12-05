import { useCallback, useEffect, useMemo, useState } from 'react'
import { CesiumViewer, type TilesStatus } from './components/CesiumViewer'
import { DroneHud } from './components/DroneHud'
import { DronePanel } from './components/DronePanel'
import { GeofenceInfo } from './components/GeofenceInfo'
import { LoginScreen } from './components/LoginScreen'
import { SimSettings } from './components/SimSettings'
import { LayerList } from './components/LayerList'
import { SettingsMenu, SettingsSection } from './components/SettingsMenu'
import { DronePicker } from './components/DronePicker'
import { FleetPlan } from './components/FleetPlan'
import { RouteLibrary } from './components/RouteLibrary'
import type { DroneView } from './drone/droneView'
import { useDrone } from './drone/useDrone'
import { useFleet } from './drone/useFleet'
import { useFleetPlan, useFleetSlots } from './drone/useFleetPlan'
import { useRouteLibrary } from './drone/useRouteLibrary'
import { SearchBox } from './components/SearchBox'
import type { MapApi } from './places/types'
import { LAYERS, loadVisibility, saveVisibility, type LayerId, type LayerStatus, type LayerVisibility } from './layers/layerState'

type LayerStatuses = Partial<Record<LayerId, { status: LayerStatus; message?: string }>>

function App() {
  const [tilesStatus, setTilesStatus] = useState<TilesStatus | null>(null)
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
  const fleet = useFleet()
  const [droneViews, setDroneViews] = useState<DroneView[]>([])
  // A route described in words for several drones: each drone's part in its own planner.
  const fleetPlan = useFleetPlan()
  const map = { pickLocation: mapApi?.pickLocation, searchPlace: mapApi?.searchGoogle, onFleetPlan: fleetPlan.onFleetPlan }
  const { links, selectedId } = fleet
  const d1 = useDrone({ link: links[0], active: selectedId === 1, droneView: droneViews[0] ?? null, ...map })
  const d2 = useDrone({ link: links[1], active: selectedId === 2, droneView: droneViews[1] ?? null, ...map })
  const d3 = useDrone({ link: links[2], active: selectedId === 3, droneView: droneViews[2] ?? null, ...map })
  const slots = [d1, d2, d3]
  useFleetSlots(fleetPlan, slots)
  const drone = slots[selectedId - 1] ?? d1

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
  const { routeToPlace } = drone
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

  return (
    <>
      <CesiumViewer
        visibility={visibility}
        onTilesStatus={setTilesStatus}
        onLayerStatus={onLayerStatus}
        onMapReady={setMapApi}
        droneSources={links}
        activeDroneId={selectedId}
        onDroneViews={setDroneViews}
      />
      <aside className="sidebar">
        {fleet.drones.length > 1 && (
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
                onRoof: slot.onRoof !== null,
              }
            })}
            selectedId={selectedId}
            onSelect={fleet.select}
          />
        )}
        {fleetPlan.plan && (
          <FleetPlan
            plan={fleetPlan.plan}
            items={fleetPlan.plan.droneIds.map((id) => {
              const slot = slots[id - 1]
              const p = slot.panel.px4
              return {
                id,
                name: p.name,
                compose: p.compose,
                stops: p.routeStops.length,
                estimate: p.routeEstimate,
                controller: slot.controller,
                mine: slot.mine,
                result: fleetPlan.plan?.results[id],
              }
            })}
            onSelect={fleet.select}
            onStartAll={() => void fleetPlan.startAll()}
            onCancel={fleetPlan.cancel}
            onClose={fleetPlan.close}
          />
        )}
        <DronePanel {...drone.panel} routeSearch={<SearchBox api={searchApi} />} />
        <RouteLibrary
          open={libraryOpen}
          onToggle={() => setLibraryOpen((o) => !o)}
          saved={library.saved}
          runs={library.runs}
          schedules={library.schedules}
          timeZone={library.timeZone}
          error={library.error}
          droneName={viewedName}
          loadBlocked={loadBlocked}
          onLoad={(plan, from) => drone.library.loadPlan(plan, from)}
          planned={drone.library.plannedRoute}
          scheduleBlocked={scheduleBlocked}
          canEdit={fleet.auth.user?.role === 'pilot'}
          onSave={library.save}
          onDelete={library.remove}
          onSchedule={async (name, spec) => {
            const s = await drone.library.schedule(name, spec)
            await library.refresh()
            return s
          }}
          onPauseSchedule={library.pauseSchedule}
          onRunSchedule={library.runSchedule}
          onDeleteSchedule={library.removeSchedule}
          droneNameOf={(id) => fleet.drones.find((d) => d.id === id)?.name ?? `Drone ${id}`}
        />
      </aside>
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
              <label className="layer-row" title="The yellow line showing where the drone has flown">
                <input type="checkbox" checked={drone.trailVisible} onChange={(e) => drone.setTrailVisible(e.target.checked)} />
                <span className="layer-row__swatch" style={{ background: '#ffd166' }} aria-hidden />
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
      <DroneHud info={drone.hud} collision={drone.collision} battery={drone.battery} showReadouts={hudVisible} onRoof={drone.onRoof !== null} />
      {tilesStatus?.state === 'loading' && <div className="banner banner-info">Loading 3D Toronto…</div>}
      {tilesStatus?.state === 'error' && (
        <div className="banner">
          Couldn't load photorealistic 3D tiles{tilesStatus.source ? ` (via ${tilesStatus.source})` : ''}:{' '}
          {tilesStatus.message}
          <br />
          Check <code>VITE_CESIUM_ION_TOKEN</code> / <code>VITE_GOOGLE_MAPS_API_KEY</code> in{' '}
          <code>frontend/.env.local</code> and restart the dev server.
        </div>
      )}
      {dataError && <div className="banner banner-bottom">City of Toronto layers unavailable: {dataError}</div>}
      {fleet.auth.status === 'login-needed' && <LoginScreen onLogin={fleet.auth.login} />}
    </>
  )
}

const HUD_KEY = 'tdot.hudVisible'

/** Flight readouts on/off, remembered in this browser (on by default). */
function loadHudVisible(): boolean {
  try {
    return localStorage.getItem(HUD_KEY) !== '0'
  } catch {
    return true
  }
}

export default App
