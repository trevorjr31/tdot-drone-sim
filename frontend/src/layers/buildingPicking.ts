import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Entity,
  JulianDate,
  Math as CesiumMath,
  Matrix4,
  PolygonHierarchy,
  ScreenSpaceEventType,
  type Viewer,
} from 'cesium'
import { loadMassingIndex, loadMassingTile } from '../data/torontoData'
import { BuildingCollider, type Building } from '../drone/collision'

/** How long to wait for the building data around a click to load before giving up. */
const LOAD_WAIT_MS = 2000
/**
 * What a click shows depends on how far out the camera is (from the drone it chases, or
 * from the clicked point when it isn't chasing one): closer than CLOSE_M nothing (it's for
 * flying, and the drone fills the view); out to FAR_M the address there; beyond, the
 * neighbourhood.
 */
export const CLICK_CLOSE_M = 60
export const CLICK_FAR_M = 1500
/** Off a building at mid zoom: the nearest address this close, else the neighbourhood. */
const NEAR_ADDRESS_M = 40

export type ClickDetail = 'none' | 'address' | 'neighbourhood'

/** Which kind of info a click shows from this far out (see CLICK_CLOSE_M). */
export function clickDetail(zoomM: number): ClickDetail {
  return zoomM < CLICK_CLOSE_M ? 'none' : zoomM <= CLICK_FAR_M ? 'address' : 'neighbourhood'
}

/**
 * Click info for the photorealistic map, by zoom (clickDetail):
 *  - very close (chasing a drone): nothing;
 *  - mid zoom: the address. On a building, its name and address (City of Toronto Address
 *    Points), heights (3D Massing) and neighbourhood; off one, the nearest address, else
 *    the neighbourhood;
 *  - far out: the neighbourhood.
 *
 * Buildings are found by whether the clicked point is inside a City footprint,
 * ignoring the clicked height: from far away the 3D click position is too imprecise
 * vertically (tens of metres) to tell roof from ground reliably. The neighbourhood is
 * found from the City's outlines, so it works with the Neighbourhoods layer hidden too.
 */
export function installBuildingPicking(viewer: Viewer): () => void {
  let collider: BuildingCollider | null = null
  let disposed = false
  loadMassingIndex()
    .then((index) => {
      if (!disposed) collider = new BuildingCollider(index, loadMassingTile, 50)
    })
    .catch((err: unknown) => console.warn('Building info off: massing data unavailable', err))

  const handler = viewer.screenSpaceEventHandler
  type ClickAction = (click: { position: Cartesian2 }) => void
  const original = handler.getInputAction(ScreenSpaceEventType.LEFT_CLICK) as ClickAction | undefined

  handler.setInputAction(async (click: { position: Cartesian2 }) => {
    const { scene } = viewer
    const position =
      (scene.pickPositionSupported ? scene.pickPosition(click.position) : undefined) ??
      viewer.camera.pickEllipsoid(click.position)
    if (!position) return // the sky
    const detail = clickDetail(zoomM(viewer, position))
    if (detail === 'none') return
    const carto = Cartographic.fromCartesian(position)
    const lon = CesiumMath.toDegrees(carto.longitude)
    const lat = CesiumMath.toDegrees(carto.latitude)
    const neighbourhood = neighbourhoodAt(viewer, lon, lat)
    const showNeighbourhood = () => {
      viewer.selectedEntity = neighbourhood
    }

    const c = collider
    if (detail === 'neighbourhood' || !c) return showNeighbourhood()
    c.setPosition(lon, lat)
    const start = performance.now()
    while (!c.ready && performance.now() - start < LOAD_WAIT_MS) await new Promise((r) => setTimeout(r, 50))
    if (disposed || viewer.isDestroyed()) return

    const building = buildingAt(c, lon, lat)
    if (building) {
      viewer.selectedEntity = new Entity({ name: buildingTitle(building), position, description: buildingDescription(building, neighbourhood) })
      return
    }
    const near = c.nearestAddressed(lon, lat, NEAR_ADDRESS_M)
    if (!near?.building.address) return showNeighbourhood()
    viewer.selectedEntity = new Entity({
      name: `Near ${near.building.address.place ?? near.building.address.addresses[0]}`,
      position,
      description: nearDescription(near.building, near.distanceM, neighbourhood),
    })
  }, ScreenSpaceEventType.LEFT_CLICK)

  return () => {
    disposed = true
    if (viewer.isDestroyed()) return
    if (original) handler.setInputAction(original, ScreenSpaceEventType.LEFT_CLICK)
    else handler.removeInputAction(ScreenSpaceEventType.LEFT_CLICK)
  }
}

/** How far out the camera is: from the drone it orbits (chase camera), else from the clicked point. */
function zoomM(viewer: Viewer, clicked: Cartesian3): number {
  const camera = viewer.camera
  return Matrix4.equals(camera.transform, Matrix4.IDENTITY) ? Cartesian3.distance(camera.positionWC, clicked) : Cartesian3.magnitude(camera.position)
}

const NEIGHBOURHOOD_FILL = /^neighbourhood-[^-]+-\d+$/
const ringsOf = new WeakMap<Entity, { outer: [number, number][]; holes: [number, number][][] }>()

/** The City neighbourhood (its fill entity, to select) containing the point, if any. */
function neighbourhoodAt(viewer: Viewer, lon: number, lat: number): Entity | undefined {
  const source = viewer.dataSources.getByName('Neighbourhoods')[0]
  if (!source) return undefined
  const now = JulianDate.now()
  for (const e of source.entities.values) {
    if (!NEIGHBOURHOOD_FILL.test(e.id)) continue
    let rings = ringsOf.get(e)
    if (!rings) {
      const h = e.polygon?.hierarchy?.getValue(now) as PolygonHierarchy | undefined
      if (!h) continue
      const toLonLat = (ps: Cartesian3[]) =>
        ps.map((p) => {
          const c = Cartographic.fromCartesian(p)
          return [CesiumMath.toDegrees(c.longitude), CesiumMath.toDegrees(c.latitude)] as [number, number]
        })
      rings = { outer: toLonLat(h.positions), holes: (h.holes ?? []).map((x) => toLonLat(x.positions)) }
      ringsOf.set(e, rings)
    }
    if (inRing(lon, lat, rings.outer) && !rings.holes.some((r) => inRing(lon, lat, r))) return e
  }
  return undefined
}

function inRing(lon: number, lat: number, ring: [number, number][]): boolean {
  let hit = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) hit = !hit
  }
  return hit
}

function neighbourhoodRow(neighbourhood: Entity | undefined): string {
  if (!neighbourhood) return ''
  const number = String(neighbourhood.id).split('-')[1]
  return `<tr><th>Neighbourhood</th><td>${escapeHtml(neighbourhood.name ?? '')}${number ? ` (#${number})` : ''}</td></tr>`
}

/** Off a building: the nearest address, how far, and the neighbourhood. */
function nearDescription(b: Building, distanceM: number, neighbourhood: Entity | undefined): string {
  const a = b.address!
  const row = (label: string, value: string) => `<tr><th>${label}</th><td>${value}</td></tr>`
  return `
    <table class="cesium-infoBox-defaultTable"><tbody>
      ${row('Nearest address', `${a.addresses.map(escapeHtml).join('<br>')}${a.place ? `<br>(${escapeHtml(a.place)})` : ''}`)}
      ${row('Distance', `${Math.max(1, Math.round(distanceM))} m`)}
      ${neighbourhoodRow(neighbourhood)}
      ${a.ward ? row('Ward', escapeHtml(a.ward)) : ''}
      ${row('Source', 'City of Toronto 3D Massing and Address Points')}
    </tbody></table>`
}

/** The building whose footprint contains the point (the tallest, if footprints overlap). */
function buildingAt(c: BuildingCollider, lon: number, lat: number): Building | null {
  const hits = c.footprintsAt(lon, lat)
  return hits.reduce<Building | null>((best, b) => (!best || b.roofM > best.roofM ? b : best), null)
}

/** Infobox title: the place name, else the address, else the height. */
function buildingTitle(b: Building): string {
  const a = b.address
  if (a?.place) return a.place
  if (a) return a.count > 1 ? `${a.addresses[0]} (+${a.count - 1} more)` : a.addresses[0]
  return `Building (${(b.roofM - b.groundM).toFixed(0)} m)`
}

function buildingDescription(b: Building, neighbourhood: Entity | undefined): string {
  const height = b.roofM - b.groundM
  const a = b.address
  const more = a && a.count > a.addresses.length ? `<br>…and ${a.count - a.addresses.length} more` : ''
  const row = (label: string, value: string) => `<tr><th>${label}</th><td>${value}</td></tr>`
  return `
    <table class="cesium-infoBox-defaultTable"><tbody>
      ${a ? row(a.count > 1 ? 'Addresses' : 'Address', a.addresses.map(escapeHtml).join('<br>') + more) : row('Address', 'Not on record')}
      ${neighbourhoodRow(neighbourhood)}
      ${a?.ward ? row('Ward', escapeHtml(a.ward)) : ''}
      ${row('Height', `${height.toFixed(1)} m (highest point)`)}
      ${row('Ground', `${b.groundM.toFixed(1)} m above sea level`)}
      ${row('Roof', `${b.roofM.toFixed(1)} m above sea level`)}
      ${row('Source', 'City of Toronto 3D Massing and Address Points')}
    </tbody></table>`
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)
}
