import { useCallback, useEffect, useRef, useState } from 'react'
import { centreOf, type MapApi, type Place } from '../places/types'
import type { DroneView, FlyToTarget, HudInfo, RoutePreview } from './droneView'
import { BatteryEstimator, batteryThresholds, type BatteryInfo } from './battery'
import { DEFAULT_SIM_CONFIG, RETURN_MIN_ALT_M, returnMaxAltM, type SimConfig } from './simConfig'
import { KeyboardFlight } from './keyboardFlight'
import {
  CommandError,
  type BridgeRoute,
  type BridgeStatus,
  type BridgeUser,
  type DroneLink,
  type DroneTraffic,
  type Px4Command,
  type Px4CommandParams,
} from './px4Bridge'
import type { CrashSite } from './crash'
import type { PlanSource, RoutePlan, ScheduleSpec } from './routeLibrary'
import { useCollisions } from './useCollisions'
import { loadMassingIndex, loadMassingTile, loadPlaces } from '../data/torontoData'
import { namedPlace, nearestPlaces } from '../places/nearby'
import { bendCircles, compilePlan, type ComposeLookups, type ComposePlan, type ComposeStep } from './routeCompose'
import { buildingName, type Building } from './collision'
import { LANDING_CLEARANCE_M, RouteSafety, type LatLon, type RouteCheck } from './routeSafety'
import { pathLengthM } from './detour'
import { distanceM } from '../places/geo'
import {
  checkBattery,
  estimateReturn,
  estimateRoute,
  formatLatLon,
  planPreview,
  remainingPreview,
  ROUTE_HEIGHT_TOLERANCE_M,
  ROUTE_MAX_STOPS,
  routeSteps,
  realStops,
  returnSteps,
  missionItems,
  missionPoints,
  stepStop,
  withReturn,
  type BatteryCheck,
  type MissionItem,
  type RouteEnding,
  type RouteEstimate,
  type RouteStart,
  type RouteStep,
} from './routePlan'

/** Where the autopilot is in a planned route. */
export type RoutePhase = 'climbing' | 'flying' | 'descending' | 'landing' | 'hovering' | 'circling' | 'arrived'

/** Buildings along the planned route (see routeSafety.ts). */
export type RouteCheckInfo =
  | { status: 'checking' }
  | { status: 'error' }
  | {
      status: 'done'
      /** Lowest safe height above home for crossing, metres (0 = nothing in the way). */
      minSafeRelAltM: number
      highest: { name: string | null; heightM: number } | null
      /** Lowest safe height to end at, over the destination. */
      destMinSafeRelAltM: number
      destHighest: { name: string | null; heightM: number } | null
      /** Lowest safe crossing height for each leg (drone → stop 1, stop 1 → stop 2, …). */
      legMinSafeM: number[]
      /** Lowest safe height for the straight line home from the last stop (PX4's own Return height there). */
      returnMinSafeM: number
      /**
       * The way home from the last stop, as Return flies it: straight, or round buildings too
       * tall to fly over (via points), ending at home; homeLegMinSafeM is per leg. null if
       * there's no way round (PX4 would fly straight).
       */
      homePath: FlyToTarget[] | null
      homeLegMinSafeM: number[]
      /**
       * The route as flown: the stops, with turning points (`via`) added where a leg goes
       * round buildings too tall to cross under the ceiling. legMinSafeM is per leg of this.
       */
      path: FlyToTarget[]
      /** Legs that go round buildings: the tallest one in the way, and how much longer it is. */
      detours: { around: { name: string | null; heightM: number } | null; extraM: number }[]
      /**
       * The nearest building closer than LANDING_CLEARANCE_M to the last stop (0 m: on it), if
       * any: a route can't end by landing there (see routeProblem).
       */
      landingNear: { name: string | null; heightM: number; distanceM: number } | null
    }

/**
 * Why a route ending at `altM` can't be flown, or null if it can. The autopilot picks
 * its own crossing height (see crossingAltM), so only three things block a route: it
 * needs more than the ceiling, `altM` is too low for the destination itself, or it ends by
 * landing less than LANDING_CLEARANCE_M from a building (needM: the clearance it needs).
 */
export function routeProblem(
  c: Extract<RouteCheckInfo, { status: 'done' }>,
  altM: number,
  ceilingM: number = DEFAULT_SIM_CONFIG.ceilingM,
  ending: RouteEnding = 'hover',
): { kind: 'ceiling' | 'destination' | 'landing'; needM: number } | null {
  if (c.minSafeRelAltM > ceilingM) return { kind: 'ceiling', needM: c.minSafeRelAltM }
  if (ending === 'land' && c.landingNear) return { kind: 'landing', needM: LANDING_CLEARANCE_M }
  if (altM < c.destMinSafeRelAltM) return { kind: 'destination', needM: c.destMinSafeRelAltM }
  return null
}

/** Why a route can't land at its last stop: the building too close, as a sentence. */
export function landingWarning(near: { name: string | null; heightM: number; distanceM: number }): string {
  const what = near.name ?? 'a building'
  return near.distanceM < 1
    ? `It can’t land on ${what}: the last stop is on the building. Choose a landing spot at least ${LANDING_CLEARANCE_M} m from any building.`
    : `It can’t land there: ${what} is only ${Math.floor(near.distanceM)} m away. Choose a landing spot at least ${LANDING_CLEARANCE_M} m from any building.`
}

/**
 * Height the autopilot crosses at: the chosen height, the current height (from the air,
 * it never descends before arriving), or the route's minimum safe height, whichever is
 * highest. It descends to the chosen height once over the destination.
 */
export function crossingAltM(altM: number, currentAltM: number | null, minSafeRelAltM: number): number {
  return Math.max(altM, currentAltM ?? 0, minSafeRelAltM)
}

/** A planned route's battery: what the route and the flight home after it use, and whether it's enough. */
export type RouteBattery = BatteryCheck & {
  /** Flying home from the last stop (PX4's Return). */
  home: RouteEstimate
}

/** Return home's height, kept clear of the buildings between the drone and home. */
export type ReturnPlan = {
  /** Height PX4 returns at, metres above home. */
  altM: number
  /** Tallest building on the straight line home, if any. */
  highest: { name: string | null; heightM: number } | null
  /** False when that building is too tall to clear under the ceiling. */
  safe: boolean
  /** Highest Return may fly (5 m under the geofence ceiling). */
  maxM: number
  /**
   * A path home round the buildings is loaded in PX4, so its own Return follows it (true),
   * there's no way round (false), or not known yet / not flying (null).
   */
  pathHome: boolean | null
}

/**
 * A planned route PX4 is flying as a mission: its steps and stops, and the step each
 * mission point belongs to (the bridge reports the point PX4 is flying to).
 */
type RouteRun = {
  /** The id the bridge reports the route by. */
  id: string
  steps: RouteStep[]
  stepOf: number[]
  stops: FlyToTarget[]
  altM: number
  /** A planned route, or flying home (the Return button). */
  kind: 'route' | 'return'
  /** After the last stop: hover, land, or fly home (then the way home is part of the steps). */
  ending: RouteEnding
  /** The first step and stop of the way home (a route ending by coming home); the ends of the lists otherwise. */
  returnFrom: number
  homeFrom: number
}

/** A planned route in flight, as the panel shows it. */
export type RouteProgress = {
  phase: RoutePhase
  /** The stop it's flying to (or climbing/descending for, or arrived at), 0-based. */
  stopIndex: number
  stopCount: number
  stopLabel: string
  /** Height of the current climb, descent or leg, metres above home. */
  heightM: number
  /** Distance and time still to go (null once arrived). */
  remaining: RouteEstimate | null
  /** Descending over the last stop (no more legs to fly). */
  finalDescent: boolean
  /** On a detour round buildings too tall to fly over. */
  detour: boolean
  /** Flying home (the Return button, or a route's ending) rather than to the route's stops. */
  returning: boolean
  /** Paused: PX4 holds where it is until resumed. */
  paused: boolean
  /** Waiting to start (to let another drone pass): seconds to go, else null. */
  startsInS: number | null
}

/** A route refused because it meets another drone, and the wait that would let it pass. */
export type TrafficOffer = { droneName: string; waitS: number }

/** Pre-flight choice: free flying with the keyboard, or a planned route to a destination. */
export type Mission = 'choose' | 'free' | 'route'

/** Free fly takes off straight away to this height (above the launch point). */
const FREE_FLY_ALT_M = 30

type Options = {
  /** The drone (over the shared bridge connection). */
  link: DroneLink
  /** This is the drone being viewed: its keyboard flying and camera are live. */
  active: boolean
  /** Its 3D view (from CesiumViewer; null until the map is ready). */
  droneView: DroneView | null
  /** Map click picker (from the map API), for "pick on map" fly-to. */
  pickLocation?: MapApi['pickLocation']
  /** Place search by name (the geocoder), for routes described in words. */
  searchPlace?: MapApi['searchGoogle']
  /**
   * A route described in words named other drones ("drone 1 to the CN Tower, drone 2 …"):
   * hands the whole plan to the fleet (App), which loads each drone's part into its planner.
   */
  onFleetPlan?: (plan: ComposePlan, text: string) => void
}

/** How a route start went: started (after `waitS` seconds, if it had to wait for another drone), or why not. */
export type StartResult = { ok: true; waitS: number | null } | { ok: false; error: string }

export type StartOptions = {
  /** Planned in the background (a fleet plan): fly at least as high as the destination needs. */
  raiseToSafe?: boolean
  /** Meets another drone's route: wait the time the bridge suggests instead of asking. */
  autoWait?: boolean
  /** Part of a multi-drone mission: which, for the history. */
  group?: MissionGroup
  /** Start this long from now at the earliest (a mission part's offset). */
  minWaitS?: number
}

/** The multi-drone mission a route is part of (the history shows its parts as one entry). */
export type MissionGroup = { id: string; name: string | null; size: number; part: number }

/** A planned route as PX4 mission points, checked (see buildRoute). */
type BuiltRoute = {
  altM: number
  path: FlyToTarget[]
  plan: { steps: RouteStep[]; stops: FlyToTarget[] }
  returnFrom: number
  items: MissionItem[]
  stepOf: ReturnType<typeof missionItems>['stepOf']
  record: RoutePlan
  batteryNeeded: number | null
}

/** A route described in words: asking Claude, its questions, a problem, or the route it made. */
export type ComposeStatus =
  | { state: 'idle' }
  | { state: 'asking'; text: string }
  | { state: 'questions'; text: string; questions: string[] }
  | { state: 'error'; text: string; message: string; problems: string[] }
  | {
      state: 'done'
      text: string
      summary: string
      /** What was looked up ("Nearest hospital: …"). */
      notes: string[]
    }

/** Real stops with the circle points after each, so a circle moves and goes as one. */
function stopGroups(stops: FlyToTarget[]): FlyToTarget[][] {
  const groups: FlyToTarget[][] = []
  for (const s of stops) {
    if (s.via && groups.length) groups[groups.length - 1].push(s)
    else groups.push([s])
  }
  return groups
}

/**
 * All of one drone's state for the UI: its PX4 status (via the bridge), HUD data, PX4
 * commands, keyboard flying, fly-to, collisions and crash/reset. One per drone (useFleet
 * holds the connection); only a drone this pilot controls can be flown.
 */
export function useDrone({ link, active, droneView, pickLocation, searchPlace, onFleetPlan }: Options) {
  const px4 = link
  const [hud, setHud] = useState<HudInfo | null>(null)
  const [trailVisible, setTrailVisible] = useState(true)
  const [px4Status, setPx4Status] = useState<BridgeStatus>(px4.status)
  /** Who's logged in to the bridge; only a pilot flies (a viewer just watches). */
  const [user, setUser] = useState<BridgeUser | null>(px4.user)
  useEffect(() => px4.onUser(setUser), [px4])
  const isPilot = user?.role === 'pilot'
  /** Who's flying this drone (took control on the bridge), and whether it's this pilot. */
  const [controller, setController] = useState<string | null>(px4.controller)
  useEffect(() => px4.onController(setController), [px4])
  const mine = isPilot && !!user && controller === user.name
  const mineRef = useRef(mine)
  useEffect(() => {
    mineRef.current = mine
  }, [mine])
  const [px4Busy, setPx4Busy] = useState<Px4Command | null>(null)
  const [px4Error, setPx4Error] = useState<string | null>(null)
  const [keysActive, setKeysActive] = useState(false)
  const [target, setTarget] = useState<FlyToTarget | null>(null)
  const [picking, setPicking] = useState(false)
  const [crashed, setCrashed] = useState(false)
  const [mission, setMission] = useState<Mission>('choose')
  /** The route being planned: its stops, in order. */
  const [routeStops, setRouteStops] = useState<FlyToTarget[]>([])
  /** A route described in words, and a height it asked for (the planner takes it). */
  const [compose, setCompose] = useState<ComposeStatus>({ state: 'idle' })
  const [composedAltM, setComposedAltM] = useState<{ altM: number; id: number } | null>(null)
  /** What the route does after its last stop (the planner's "At the end"). */
  const [routeEnding, setRouteEnding] = useState<RouteEnding>('hover')
  /** The route being flown (state for rendering, ref for event handlers). */
  const [routeRun, setRouteRun] = useState<RouteRun | null>(null)
  const routeRunRef = useRef<RouteRun | null>(null)
  const updateRun = useCallback((run: RouteRun | null) => {
    routeRunRef.current = run
    setRouteRun(run)
  }, [])
  /** The last planned route flown: where it started and its path (Return can retrace it). */
  const lastRoute = useRef<{ start: LatLon; path: FlyToTarget[] } | null>(null)
  /** The route PX4 is flying as a mission, as the bridge reports it. */
  const [bridgeRoute, setBridgeRoute] = useState<BridgeRoute | null>(px4.route)
  useEffect(() => px4.onRoute(setBridgeRoute), [px4])
  /** Keeping clear of another drone (the bridge's in-flight guard). */
  const [traffic, setTraffic] = useState<DroneTraffic | null>(px4.traffic)
  useEffect(() => px4.onTraffic(setTraffic), [px4])
  /** The route just refused for meeting another drone: "Start in X" sends it again with the wait. */
  const [trafficOffer, setTrafficOffer] = useState<(TrafficOffer & { start: () => void }) | null>(null)
  /** The last command's refusal (px4Command shows it; startRoute looks at its details). */
  const lastErrorRef = useRef<unknown>(null)
  /** A fleet plan's part for this drone is only "come home" (flown on Start all). */
  const homeOnlyRef = useRef(false)
  // A plan loaded to fly again (a saved mission or from the history), while its stops are unchanged.
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  /** returnHome, for callbacks defined before it. */
  const returnHomeRef = useRef<() => Promise<void>>(async () => {})
  const [routeSafety, setRouteSafety] = useState<RouteSafety | null>(null)
  /** Battery level and minutes left (from the drain rate) while flying. */
  const [battery, setBattery] = useState<BatteryInfo | null>(null)
  /** The simulated drone's settings, as the bridge reports them (defaults until it does). */
  const [simConfig, setSimConfig] = useState<SimConfig>(() => px4.config ?? DEFAULT_SIM_CONFIG)
  const simConfigRef = useRef(simConfig)
  useEffect(() => {
    simConfigRef.current = simConfig
  }, [simConfig])
  useEffect(() => px4.onConfig((c) => setSimConfig(c ?? DEFAULT_SIM_CONFIG)), [px4])
  const [checkResult, setCheckResult] = useState<{ key: string; info: RouteCheckInfo } | null>(null)
  /** Latest drone state, for commands that need the current position. */
  const stateRef = useRef<HudInfo['state'] | null>(null)
  /** The autopilot is flying a planned route (until landing or "Take over controls"). */
  const [autopilot, setAutopilot] = useState(false)
  const inAirRef = useRef(false)

  useEffect(() => {
    if (!droneView) return
    let wasFlying = false
    const batteryEstimator = new BatteryEstimator()
    const offHud = droneView.onHud((h) => {
      setHud(h)
      const b = h
        ? batteryEstimator.update(h.state.timeMs, h.state.battery, h.state.armed, batteryThresholds(simConfigRef.current))
        : null
      setBattery((prev) => (sameBattery(prev, b) ? prev : b))
      const flying = !!h && (h.state.armed || h.state.inAir)
      inAirRef.current = !!h?.state.inAir
      stateRef.current = h?.state ?? null
      // Landed after a flight: back to the pre-flight choice.
      if (wasFlying && h && !flying) {
        setMission('choose')
        setRouteStops([])
        setCompose({ state: 'idle' })
        setRouteEnding('hover')
        updateRun(null)
        setAutopilot(false)
      }
      wasFlying = flying
    })
    const offTarget = droneView.onTargetChange(setTarget)
    return () => {
      offHud()
      offTarget()
    }
  }, [droneView, updateRun])

  useEffect(() => px4.onStatus(setPx4Status), [px4])
  useEffect(() => px4.onNotice(setPx4Error), [px4])
  useEffect(() => droneView?.setTrailVisible(trailVisible), [droneView, trailVisible])

  // Dev only: poke at the drone from the browser console (window.tdot).
  useEffect(() => {
    if (import.meta.env.DEV && active) (window as unknown as { tdot: unknown }).tdot = { px4, droneView }
  }, [px4, droneView, active])

  /** Sends a PX4 command; resolves true if PX4 accepted it (errors show in the panel). */
  const px4Command = useCallback(
    (action: Px4Command, params?: Px4CommandParams): Promise<boolean> => {
      setPx4Busy(action)
      setPx4Error(null)
      setTrafficOffer(null)
      lastErrorRef.current = null
      if (action === 'takeoff') droneView?.clearTrail()
      if (action !== 'goto') droneView?.setTarget(null) // a new command replaces any fly-to
      return px4
        .command(action, params)
        .then(() => true)
        .catch((err: unknown) => {
          lastErrorRef.current = err
          setPx4Error(err instanceof Error ? err.message : String(err))
          if (action === 'goto') droneView?.setTarget(null)
          return false
        })
        .finally(() => setPx4Busy(null))
    },
    [px4, droneView],
  )

  // The route in flight: the step PX4 is on, from the mission point it's flying to (all
  // done: past the last step). PX4 flies the route itself; the app only follows it.
  /**
   * The route being flown as the bridge last reported it, kept after the bridge clears it
   * (on landing) so the panel doesn't jump back to the first step. Its disappearing
   * mid-route means PX4 lost it (restarted); not once done, or landed.
   */
  const routeSeen = useRef<BridgeRoute | null>(null)
  const [seenRoute, setSeenRoute] = useState<BridgeRoute | null>(null)
  const live = routeRun && bridgeRoute?.id === routeRun.id ? bridgeRoute : routeRun && seenRoute?.id === routeRun.id ? seenRoute : null
  const stepIndex = !routeRun || !live ? 0 : live.current >= routeRun.stepOf.length ? routeRun.steps.length : routeRun.stepOf[live.current]
  useEffect(() => {
    const run = routeRunRef.current
    if (!run) return
    const before = routeSeen.current
    if (bridgeRoute?.id === run.id) {
      routeSeen.current = bridgeRoute
      setSeenRoute(bridgeRoute)
    }
    const seen = routeSeen.current
    const lost = !bridgeRoute && seen?.id === run.id && seen.state !== 'done' && inAirRef.current
    if (!lost && !(bridgeRoute?.id === run.id && bridgeRoute.state === 'stopped')) return
    // Something else took over (PX4 itself, e.g. a low-battery Return; another app; a PX4 restart),
    // or a route waiting to start didn't (the bridge's notice says why).
    const neverStarted = before?.id === run.id && before.state === 'waiting'
    updateRun(null)
    setAutopilot(false)
    setMission(neverStarted && !inAirRef.current ? 'choose' : 'free')
    droneView?.setTarget(null)
    if (!neverStarted) setPx4Error(`The mission stopped: PX4 took over (${stateRef.current?.flightMode ?? 'another mode'}).`)
  }, [bridgeRoute, droneView, updateRun])
  // Where it's heading: the next stop (not circle points, which come every few seconds).
  const headingTo = routeRun?.steps.find((st, k) => k >= stepIndex && (st.kind === 'fly' || st.kind === 'hover' || st.kind === 'land'))
  const headingKey = routeRun && headingTo?.kind === 'fly' && !headingTo.dest.circle ? `${routeRun.id}|${stepIndex}` : null
  useEffect(() => {
    if (!headingKey) return
    const run = routeRunRef.current
    const [, k] = headingKey.split('|')
    const next = run?.steps.find((st, j) => j >= Number(k) && st.kind === 'fly')
    if (next?.kind === 'fly') droneView?.setTarget(next.dest)
  }, [droneView, headingKey])

  // Building data for route checks.
  useEffect(() => {
    let cancelled = false
    loadMassingIndex()
      .then((index) => !cancelled && setRouteSafety(new RouteSafety(index, loadMassingTile)))
      .catch((err: unknown) => console.warn('Route checks off: massing data unavailable', err))
    return () => {
      cancelled = true
    }
  }, [])

  // While planning a route: the buildings along each leg.
  // Rechecked when the stops change or the drone moves ~100 m.
  const planning = mission === 'route' && !autopilot && routeStops.length > 0
  const posKey = hud ? `${hud.state.lat.toFixed(3)},${hud.state.lon.toFixed(3)}` : null
  const stopsKey = routeStops.map((st) => `${st.lat},${st.lon}`).join(';')
  const checkKey = planning && posKey && routeSafety ? `${stopsKey}|${posKey}` : null
  useEffect(() => {
    const s = stateRef.current
    if (!checkKey || !routeSafety || !routeStops.length || !s) return
    let cancelled = false
    checkRoute(routeSafety, s, routeStops, simConfigRef.current.ceilingM)
      .then((info) => !cancelled && setCheckResult({ key: checkKey, info }))
      .catch(() => !cancelled && setCheckResult({ key: checkKey, info: { status: 'error' } }))
    return () => {
      cancelled = true
    }
  }, [checkKey, routeSafety, routeStops])
  // Return home: PX4 climbs to its return height and flies straight home, not knowing about
  // buildings. Keep that height clear of the buildings between the drone and home, rechecked
  // every ~10 m the drone moves (left alone during a return, which has already started).
  // While flying, also keep a path home round any buildings too tall to fly over loaded in
  // PX4 (as a mission its Return follows), re-sent every RETURN_PATH_EVERY_M or so.
  const [returnPlan, setReturnPlan] = useState<ReturnPlan | null>(null)
  const returnSending = useRef(false)
  /** The return path last sent to PX4: from where, and its points (to skip unchanged ones). */
  const returnPathSent = useRef<{ lat: number; lon: number; sig: string } | null>(null)
  const returnKey =
    px4Status === 'connected' && mine && hud && !crashed && !RETURN_BUSY_MODES.has(hud.state.flightMode)
      ? `${hud.state.lat.toFixed(4)},${hud.state.lon.toFixed(4)}|${hud.state.home.lat.toFixed(5)},${hud.state.home.lon.toFixed(5)}`
      : null
  /** Sends PX4 a path home round tall buildings, or clears it (on the ground, or no way round). */
  const updateReturnPath = useCallback(
    async (s: HudInfo['state']) => {
      // PX4 restarted (or the bridge did): it has no path any more, whatever was sent.
      if (returnPathSent.current && returnPathSent.current.sig.startsWith('[') && px4.returnPathPoints === 0)
        returnPathSent.current = null
      const sent = returnPathSent.current
      const send = (points: { lat: number; lon: number; relAltM: number }[], sig: string) => {
        returnPathSent.current = { lat: s.lat, lon: s.lon, sig }
        return px4.command('returnPath', { points }).catch((err: unknown) => console.warn('Could not set the return path', err))
      }
      if (!s.inAir || !routeSafety) {
        if (sent && sent.sig !== '') await send([], '')
        return
      }
      if (sent && sent.sig !== '' && distanceM(sent.lon, sent.lat, s.lon, s.lat) < RETURN_PATH_EVERY_M) return
      const config = simConfigRef.current
      const home: FlyToTarget = { lat: s.home.lat, lon: s.home.lon, label: 'Home' }
      const check = await checkRoute(routeSafety, s, [home], config.ceilingM).catch(() => null)
      if (check?.status !== 'done') return
      if (routeProblem(check, 0, config.ceilingM)?.kind === 'ceiling') {
        setReturnPlan((p) => (p ? { ...p, pathHome: false } : p))
        await send([], 'none') // no way round: PX4's straight return is all there is
        return
      }
      const start = { lat: s.lat, lon: s.lon, relAltM: s.relAltM, inAir: true }
      const points = missionPoints(s, returnSteps(start, check.path, check.legMinSafeM, RETURN_MIN_ALT_M, false))
      setReturnPlan((p) => (p ? { ...p, pathHome: true } : p))
      await send(points, JSON.stringify(points))
    },
    [px4, routeSafety],
  )
  useEffect(() => {
    const s = stateRef.current
    if (!returnKey || !routeSafety || !s) return
    let cancelled = false
    routeSafety
      .check({ lat: s.lat, lon: s.lon }, s.home, s.home.altAmslM)
      .then((r) => {
        if (cancelled) return
        const max = returnMaxAltM(simConfigRef.current)
        const altM = Math.max(RETURN_MIN_ALT_M, Math.min(max, r.minSafeRelAltM))
        setReturnPlan((prev) => ({
          altM,
          highest: describe(r.highest),
          safe: r.minSafeRelAltM <= max,
          maxM: max,
          pathHome: s.inAir ? (prev?.pathHome ?? null) : null,
        }))
        void updateReturnPath(s)
        // Tell PX4 when it changed (the bridge reports what's set, so a PX4 restart is picked up).
        if (returnSending.current || Math.abs((px4.returnAltM ?? -1) - altM) < 1) return
        returnSending.current = true
        px4
          .command('returnAlt', { relAltM: altM })
          .catch((err: unknown) => console.warn('Could not set the return height', err))
          .finally(() => (returnSending.current = false))
      })
      .catch((err: unknown) => console.warn('Return height check failed', err))
    return () => {
      cancelled = true
    }
    // simConfig.ceilingM: a new ceiling changes the highest Return may fly.
  }, [returnKey, routeSafety, px4, simConfig.ceilingM, updateReturnPath])

  const routeCheck: RouteCheckInfo | null = !checkKey
    ? null
    : checkResult?.key === checkKey
      ? checkResult.info
      : { status: 'checking' }

  // While planning: the steps it would fly (from the planner's height and, once known, each
  // leg's safe height), how far and how long that is, and a grey preview on the map. In
  // flight: the same for what's left.
  const [planAltM, setPlanAltM] = useState(30)
  const planAltRef = useRef(planAltM)
  useEffect(() => {
    planAltRef.current = planAltM
  }, [planAltM])
  const start: RouteStart | null = hud
    ? { lat: hud.state.lat, lon: hud.state.lon, relAltM: hud.state.relAltM, inAir: hud.state.inAir }
    : null
  // The route as flown: with detours round tall buildings once the check has found them.
  const planPath = routeCheck?.status === 'done' ? routeCheck.path : routeStops
  const legMinSafeM = routeCheck?.status === 'done' ? routeCheck.legMinSafeM : routeStops.map(() => 0)
  const planSteps = planning && start ? routeSteps(start, planPath, legMinSafeM, planAltM, routeEnding) : null
  const routeEstimate = planSteps && start ? estimateRoute(start, planSteps, simConfig) : null
  const routeBattery =
    planSteps && start && hud && routeEstimate && routeCheck?.status === 'done'
      ? batteryFor(routeEstimate, planPath, routeCheck, planAltM, hud.state, simConfig)
      : null
  const preview = planSteps
    ? planPreview(planPath, planSteps)
    : autopilot && routeRun
      ? remainingPreview(routeRun.stops, routeRun.steps, stepIndex)
      : null
  const previewKey = JSON.stringify(preview)
  useEffect(() => {
    droneView?.setPreview(previewKey === 'null' ? null : (JSON.parse(previewKey) as RoutePreview))
  }, [droneView, previewKey])

  // A clock for a waiting route's countdown (ticks only while one waits).
  const waiting = bridgeRoute?.state === 'waiting'
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!waiting) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [waiting])

  let routeProgress: RouteProgress | null = null
  if (autopilot && routeRun) {
    const { steps, stops } = routeRun
    const i = stepIndex
    const step = steps[i]
    const phase = phaseOf(step, hud?.state.relAltM ?? 0)
    // The way home: the Return button's flight, or a route's "come home" ending once past its stops
    // (a route that ends hovering or landing at its last stop is never "returning").
    const returning = routeRun.kind === 'return' || (routeRun.ending === 'return' && i >= routeRun.returnFrom)
    // Count only the stops the user chose (not the way home): a detour's turning points
    // belong to the stop after them, a circle's points to the stop it starts at.
    const at = Math.min(stepStop(steps, i, stops.length), routeRun.homeFrom - 1)
    const real = realStops(stops.slice(0, routeRun.homeFrom))
    const circling = phase === 'circling'
    const next = (circling ? [...real].reverse().find(([k]) => k <= at) : real.find(([k]) => k >= at)) ?? real[real.length - 1]
    routeProgress = {
      phase,
      stopIndex: next?.[1] ?? 0,
      stopCount: real.length,
      stopLabel: (next && stops[next[0]]?.label) ?? 'the destination',
      detour: !circling && !!stops[stepStop(steps, i, stops.length)]?.via,
      returning,
      paused: live?.state === 'paused',
      startsInS: live?.state === 'waiting' ? Math.max(0, Math.ceil(((live.startsAt ?? now) - now) / 1000)) : null,
      heightM: step ? ('altM' in step ? step.altM : (hud?.state.relAltM ?? 0)) : routeRun.altM,
      remaining: step && start ? estimateRoute(start, steps.slice(i), simConfig) : null,
      finalDescent: phase === 'descending' && !steps.some((st, k) => k > i && st.kind === 'fly'),
    }
  }

  /** Change sim settings: the bridge checks, saves and applies them (rejects with its reason). */
  const updateSimConfig = useCallback((changes: Partial<SimConfig>) => px4.command('config', { config: changes }), [px4])

  // --- pre-flight -----------------------------------------------------------

  /** Free fly: take off straight away and hand over the controls. */
  const freeFly = useCallback(async () => {
    setMission('free')
    if (!(await px4Command('takeoff', { altitudeM: FREE_FLY_ALT_M }))) setMission('choose')
  }, [px4Command])

  /** Back out of Plan a route: to the pre-flight choice, or (in the air) to the manual controls. */
  const backToChoose = useCallback(() => {
    setMission(inAirRef.current ? 'free' : 'choose')
    setRouteStops([])
    setCompose({ state: 'idle' })
    setRouteEnding('hover')
  }, [])

  const addStop = useCallback((stop: FlyToTarget) => {
    setRouteStops((stops) => (stopGroups(stops).length < ROUTE_MAX_STOPS ? [...stops, stop] : stops))
  }, [])

  const pickRouteStop = useCallback(async () => {
    if (!pickLocation) return
    setPicking(true)
    const point = await pickLocation()
    setPicking(false)
    if (!point) return
    // Named after the building there (its name or address), else its coordinates.
    const building = await routeSafety?.buildingAt(point).catch(() => null)
    addStop({
      lat: point.lat,
      lon: point.lon,
      label: building?.name ?? formatLatLon(point.lat, point.lon),
      ...(building && { building: { heightM: building.heightM } }),
    })
  }, [pickLocation, addStop, routeSafety])

  /** Plan a route: a place chosen in the route's search box is added as the next stop. */
  const routeToPlace = useCallback(
    (place: Place) => {
      const { lat, lon } = centreOf(place.target)
      addStop({ lat, lon, label: place.title })
    },
    [addStop],
  )

  /** Stop i (counting real stops: a circle is one) is removed, with its circle points. */
  const removeStop = useCallback((i: number) => setRouteStops((stops) => stopGroups(stops).filter((_, k) => k !== i).flat()), [])
  /** Move stop i one place earlier. */
  const moveStopUp = useCallback(
    (i: number) =>
      setRouteStops((stops) => {
        const g = stopGroups(stops)
        return i < 1 || i >= g.length ? stops : [...g.slice(0, i - 1), g[i], g[i - 1], ...g.slice(i + 1)].flat()
      }),
    [],
  )

  /**
   * Planned route on autopilot, ending at `altM` above home over the last stop. Height
   * changes happen straight up or down, never on the way (see routePlan.ts): each leg is
   * flown at a height that clears every building on it.
   */
  /**
   * The planned route as PX4 mission points, checked from where the drone is now (`s`):
   * clear of the buildings at `chosenAltM` (or higher, with raiseToSafe), landing (if it
   * does) clear of the buildings, with enough battery for it and the way home after. `batteryNeeded`: the battery it
   * needs to start (the route, the way home and the reserve; null without building data).
   */
  const buildRoute = useCallback(
    async (s: HudInfo['state'], chosenAltM: number, opts: StartOptions = {}): Promise<BuiltRoute | { error: string }> => {
      if (!routeStops.length) return { error: 'No mission planned.' }
      let altM = chosenAltM
      const config = simConfigRef.current
      const start = { lat: s.lat, lon: s.lon, relAltM: s.relAltM, inAir: inAirRef.current }
      let legMinSafe = routeStops.map(() => 0)
      let path = routeStops
      let batteryNeeded: number | null = null
      const check = routeSafety ? await checkRoute(routeSafety, s, routeStops, config.ceilingM).catch(() => null) : null
      if (check?.status === 'done') {
        // Planned in the background (a fleet plan): no planner to pick a height, so go
        // high enough for the destination.
        if (opts.raiseToSafe) altM = Math.max(altM, Math.ceil(check.destMinSafeRelAltM))
        const problem = routeProblem(check, altM, config.ceilingM, routeEnding)
        if (problem) {
          return {
            error:
              problem.kind === 'ceiling'
                ? `This mission needs ${problem.needM} m to clear the buildings on the way, above the ${config.ceilingM} m ceiling.`
                : problem.kind === 'landing' && check.landingNear
                  ? landingWarning(check.landingNear)
                  : `Too low for the destination: it needs at least ${problem.needM} m.`,
          }
        }
        legMinSafe = check.legMinSafeM
        path = check.path
        // Enough battery for the route and the flight home after it?
        const steps = routeSteps(start, path, legMinSafe, altM, routeEnding)
        const b = batteryFor(estimateRoute(start, steps, config), path, check, altM, s, config)
        batteryNeeded = Math.min(1, b.now - b.atHome + b.reserve)
        if (!b.ok) {
          return { error: `Not enough battery: this mission and the flight home would leave ${pct(b.atHome)}, under the ${pct(b.reserve)} reserve.` }
        }
      }
      let plan = { steps: routeSteps(start, path, legMinSafe, altM, routeEnding), stops: path }
      let returnFrom = plan.steps.length
      if (routeEnding === 'return') {
        // The way home from the last stop is part of the mission (as the Return button flies it).
        const home: FlyToTarget = { lat: s.home.lat, lon: s.home.lon, label: 'Home' }
        const homePath = check?.status === 'done' ? check.homePath : [home]
        if (!homePath) return { error: 'No way home round the buildings from the last stop: choose another ending.' }
        const homeLegs = check?.status === 'done' ? check.homeLegMinSafeM : [0]
        const last = path[path.length - 1]
        const from = { lat: last.lat, lon: last.lon, relAltM: endHeight(plan.steps, altM), inAir: true }
        const back = returnSteps(from, homePath, homeLegs, RETURN_MIN_ALT_M, config.afterReturn === 'land')
        const joined = withReturn(plan.steps, path, back, homePath)
        plan = joined
        returnFrom = joined.returnFrom
      }
      const { items, stepOf } = missionItems(start, plan.steps)
      // What the history keeps (and "Fly again" loads): the plan, not the mission points.
      const record: RoutePlan = {
        kind: 'route',
        stops: routeStops,
        ending: routeEnding,
        altM,
        text: compose.state === 'done' ? compose.text : null,
        ...sourceOf(loaded, routeStops),
      }
      return { altM, path, plan, returnFrom, items, stepOf, record, batteryNeeded }
    },
    [routeStops, routeSafety, routeEnding, compose, loaded],
  )

  const startRoute = useCallback(
    async (chosenAltM: number, opts: StartOptions = {}): Promise<StartResult> => {
      const s = stateRef.current
      const fail = (error: string): StartResult => {
        setPx4Error(error)
        return { ok: false, error }
      }
      if (!s) return fail('Waiting for the drone’s position.')
      if (homeOnlyRef.current) {
        // A planned "just come home" (from a fleet plan): fly home now.
        homeOnlyRef.current = false
        await returnHomeRef.current()
        return { ok: true, waitS: null }
      }
      // Recheck from exactly where the drone is now.
      const built = await buildRoute(s, chosenAltM, opts)
      if ('error' in built) return fail(built.error)
      const { altM, path, plan, returnFrom, items, stepOf, record } = built
      const start = { inAir: inAirRef.current }
      const firstWait = opts.minWaitS || undefined
      const fly = async (waitS?: number): Promise<StartResult> => {
        const id = crypto.randomUUID()
        if (!(await px4Command('flyRoute', { points: items, routeId: id, waitS, plan: record, group: opts.group }))) {
          // Meets another drone: start it once that one has passed (a fleet start does that
          // straight away; otherwise it's offered).
          const err = lastErrorRef.current
          const conflict = err instanceof CommandError ? err.traffic : null
          const message = err instanceof Error ? err.message : 'Refused'
          if (conflict?.waitS && opts.autoWait && waitS === firstWait) return fly(conflict.waitS)
          if (conflict?.waitS)
            setTrafficOffer({ droneName: px4.nameOf(conflict.droneId), waitS: conflict.waitS, start: () => void fly(conflict.waitS!) })
          return { ok: false, error: message }
        }
        if (!start.inAir) droneView?.clearTrail()
        setAutopilot(true)
        lastRoute.current = { start: { lat: s.lat, lon: s.lon }, path }
        updateRun({ id, steps: plan.steps, stepOf, stops: plan.stops, altM, kind: 'route', ending: routeEnding, returnFrom, homeFrom: path.length })
        return { ok: true, waitS: waitS ?? null }
      }
      return fly(firstWait)
    },
    [buildRoute, updateRun, routeEnding, px4Command, droneView, px4],
  )

  /**
   * Schedule the planned route (the bridge flies it at the times in `spec`), from where the
   * drone is on the ground now: the bridge checks it's there, and has the battery, before each run.
   */
  /** The planned route built from where the drone is, for a multi-drone mission (check or schedule). */
  const buildPart = useCallback(
    async (chosenAltM: number): Promise<{ points: MissionItem[]; batteryNeeded: number; plan: RoutePlan } | { error: string }> => {
      const s = stateRef.current
      if (!s) return { error: 'Waiting for the drone’s position.' }
      const built = await buildRoute(s, chosenAltM, { raiseToSafe: true })
      if ('error' in built) return { error: built.error }
      if (built.batteryNeeded === null) return { error: 'The building data isn’t loaded yet: try again in a moment.' }
      return { points: built.items, batteryNeeded: built.batteryNeeded, plan: built.record }
    },
    [buildRoute],
  )

  const scheduleRoute = useCallback(
    async (name: string, spec: ScheduleSpec, chosenAltM: number) => {
      const s = stateRef.current
      if (!s) throw new Error('Waiting for the drone’s position.')
      if (inAirRef.current) throw new Error('Land first: a scheduled mission starts from where the drone is on the ground.')
      const built = await buildRoute(s, chosenAltM)
      if ('error' in built) throw new Error(built.error)
      if (built.batteryNeeded === null) throw new Error('The building data isn’t loaded yet, so the mission can’t be checked: try again in a moment.')
      return px4.scheduleRoute({ name, plan: built.record, points: built.items, batteryNeeded: built.batteryNeeded, spec })
    },
    [buildRoute, px4],
  )

  /** Leave the autopilot: the drone holds where it is and the manual controls take over. */
  const takeOver = useCallback(() => {
    updateRun(null)
    setAutopilot(false)
    setRouteStops([]) // a new plan from here starts empty
    setMission('free')
    droneView?.setTarget(null)
    void px4Command('hold')
  }, [droneView, px4Command, updateRun])

  // Keyboard flying, enabled while PX4 is connected and the drone is airborne.
  const droneViewRef = useRef(droneView)
  useEffect(() => {
    droneViewRef.current = droneView
  }, [droneView])
  const keyboardRef = useRef<KeyboardFlight | null>(null)
  useEffect(() => {
    // Created in an effect (not during render) so React dev mode's double render can't leak listeners.
    const keyboard = new KeyboardFlight(
      (v) => px4.sendVelocity(v),
      (active) => {
        setKeysActive(active)
        if (active) droneViewRef.current?.setTarget(null) // taking the sticks cancels a fly-to
      },
    )
    keyboardRef.current = keyboard
    return () => {
      keyboard.destroy()
      keyboardRef.current = null
    }
  }, [px4])
  // No keyboard while the autopilot flies a planned route (until "Take over controls").
  const canFly = px4Status === 'connected' && mine && active && !crashed && !autopilot && (hud?.state.inAir ?? false)
  useEffect(() => keyboardRef.current?.setEnabled(canFly), [canFly])
  useEffect(() => keyboardRef.current?.setHorizontalSpeed(simConfig.keyboardMs), [simConfig.keyboardMs])

  /**
   * Return button: fly home from wherever the drone is, on autopilot. Straight if nothing
   * is in the way under the ceiling; else the shortest way round the buildings (as planned
   * routes do); else back the way the last route came. Then land (or hover, per the sim
   * config). PX4's own straight-line Return is the last resort.
   */
  const returnHome = useCallback(async () => {
    const s = stateRef.current
    const config = simConfigRef.current
    const pxReturn = (why: string | null) => {
      if (why) setPx4Error(why)
      void px4Command('rtl')
    }
    if (!s?.home || !routeSafety) return pxReturn(null)
    keyboardRef.current?.interrupt()
    setPx4Busy('rtl')
    const home: FlyToTarget = { lat: s.home.lat, lon: s.home.lon, label: 'Home' }
    let check = await checkRoute(routeSafety, s, [home], config.ceilingM).catch(() => null)
    const blocked = (c: RouteCheckInfo | null) => c?.status !== 'done' || routeProblem(c, 0, config.ceilingM)?.kind === 'ceiling'
    const last = lastRoute.current
    if (blocked(check) && last) {
      // Back the way the last route came: its stops in reverse, its start, then home.
      const back = [...last.path].reverse().slice(1)
      const retrace = [...back, { ...last.start, label: 'Start', via: true }, home]
      check = await checkRoute(routeSafety, s, retrace, config.ceilingM).catch(() => null)
    }
    setPx4Busy(null)
    if (!check || check.status !== 'done' || blocked(check))
      return pxReturn('No way home round the buildings found: PX4 is flying straight home (watch for tall buildings).')
    const start = { lat: s.lat, lon: s.lon, relAltM: s.relAltM, inAir: inAirRef.current }
    const steps = returnSteps(start, check.path, check.legMinSafeM, RETURN_MIN_ALT_M, config.afterReturn === 'land')
    const { items, stepOf } = missionItems(start, steps)
    const id = crypto.randomUUID()
    const record: RoutePlan = { kind: 'return', stops: [], ending: config.afterReturn === 'land' ? 'land' : 'hover', altM: RETURN_MIN_ALT_M, text: null }
    if (!(await px4Command('flyRoute', { points: items, routeId: id, ignoreTraffic: true, plan: record })))
      return pxReturn('Couldn’t start the flight home round the buildings: PX4 is flying straight home (watch for tall buildings).')
    setMission('free')
    setRouteStops([])
    setAutopilot(true)
    const n = check.path.length
    updateRun({ id, steps, stepOf, stops: check.path, altM: RETURN_MIN_ALT_M, kind: 'return', ending: 'hover', returnFrom: 0, homeFrom: n })
  }, [routeSafety, px4Command, updateRun])
  useEffect(() => {
    returnHomeRef.current = returnHome
  }, [returnHome])

  // Building collisions: PX4 doesn't know about buildings, so the app decides it crashed.
  // The drone is drawn falling from the impact point at the wall (never inside), and with
  // PX4 the motors are cut so its own physics drops it too.
  const onBuildingHit = useCallback(
    (site: CrashSite) => {
      // Only the app flying the drone crashes it (and tells PX4); the others see it fall.
      if (!mineRef.current) return
      keyboardRef.current?.interrupt()
      updateRun(null)
      droneView?.crash(site)
      setCrashed(true)
      void px4Command('crash')
    },
    [droneView, px4Command, updateRun],
  )
  const collision = useCollisions(px4, onBuildingHit, !crashed)

  /** Back to the start: PX4 restarts with the drone at home, and the wreck is cleared. */
  const resetAfterCrash = useCallback(async () => {
    if (!(await px4Command('reset'))) return
    droneView?.clearCrash()
    setCrashed(false)
    setMission('choose')
    setRouteStops([])
    updateRun(null)
    setAutopilot(false)
  }, [px4Command, droneView, updateRun])

  /**
   * A route described in words: Claude (via the bridge) turns the text into steps, and the
   * steps become the planned stops (places looked up, moves and circles worked out from
   * where the drone will be), replacing any stops already planned. The usual route check,
   * preview and battery estimate then apply.
   */
  /**
   * Turns this drone's steps (from a route described in words) into a planned route in its
   * planner: places looked up, circles laid out and bent round tall buildings. `fleet`:
   * part of a plan for several drones (flown with Start all, so "just come home" waits too).
   * Resolves whether it made a route.
   */
  const applyComposed = useCallback(
    async (steps: ComposeStep[], text: string, summary: string, fleet = false): Promise<boolean> => {
      const s = stateRef.current
      homeOnlyRef.current = false
      if (!s) {
        setCompose({ state: 'error', text, message: 'Waiting for the drone’s position.', problems: [] })
        return false
      }
      const config = simConfigRef.current
      if (fleet && !autopilot) setMission('route')
      const lookups: ComposeLookups = {
        findPlace: async (name) => {
          if (!searchPlace) return null
          const found = (await searchPlace(name)).places[0]
          if (!found) return null
          const at = centreOf(found.target)
          // The same place in the OpenStreetMap list, if it's there: its outline's centre and size
          // (the geocoder gives a point, often an entrance), so a circle goes round all of it.
          const listed = namedPlace(await loadPlaces().catch(() => []), name, at)
          return listed && listed.radiusM > 0
            ? { lat: listed.lat, lon: listed.lon, label: found.title, radiusM: listed.radiusM }
            : { ...at, label: found.title }
        },
        findNearest: async (category, near) => nearestPlaces(await loadPlaces(), category, near),
        buildingAround: async (at) => (routeSafety ? routeSafety.buildingAround(at) : null),
      }
      const home = s.home ?? { lat: s.lat, lon: s.lon }
      let result
      try {
        result = await compilePlan({ steps }, { lat: s.lat, lon: s.lon, headingDeg: s.headingDeg, home, ceilingM: config.ceilingM }, lookups)
      } catch (e) {
        setCompose({ state: 'error', text, message: `Couldn't look up the places: ${e instanceof Error ? e.message : e}`, problems: [] })
        return false
      }
      if (!result.ok) {
        setCompose({ state: 'error', text, message: "Couldn't make that into a mission:", problems: result.problems })
        return false
      }
      const { route } = result
      if (!route.stops.length) {
        // Only "go home".
        if (!inAirRef.current) {
          setCompose({ state: 'error', text, message: 'The drone is already home.', problems: [] })
          return false
        }
        if (fleet) {
          setRouteStops([])
          homeOnlyRef.current = true
          setCompose({ state: 'done', text, summary, notes: ['Flies home.'] })
          return true
        }
        setCompose({ state: 'idle' })
        void returnHomeRef.current()
        return true
      }
      // Circles passing right beside a building too tall to cross under the ceiling bend
      // round it (see bendCircles) instead of the route being refused.
      let stops = route.stops
      if (routeSafety && route.circles.length) {
        const homeAmslM = s.home?.altAmslM ?? s.altAmslM - s.relAltM
        const maxCrossM = config.ceilingM - DETOUR_BELOW_CEILING_M
        const bent = await bendCircles(route, (at) =>
          routeSafety.check(at, at, homeAmslM).then((c) => c.destMinSafeRelAltM > maxCrossM, () => false),
        )
        if (!bent) {
          setCompose({ state: 'error', text, message: 'Tall buildings stand all round that circle; try a wider one.', problems: [] })
          return false
        }
        if (bent.bent) route.notes.push('The circle bends round tall buildings beside it.')
        stops = bent.stops
      }
      setRouteStops(stops)
      if (route.altM !== null) setComposedAltM((prev) => ({ altM: route.altM!, id: (prev?.id ?? 0) + 1 }))
      setRouteEnding(route.ending)
      setCompose({ state: 'done', text, summary, notes: route.notes })
      return true
    },
    [searchPlace, routeSafety, autopilot],
  )

  /**
   * A route described in words: asks Claude (through the bridge), then plans it here, or,
   * when the words name other drones, hands the plan to the fleet (onFleetPlan).
   */
  const composeRoute = useCallback(
    async (text: string) => {
      const s = stateRef.current
      if (!s) {
        setCompose({ state: 'error', text, message: 'Waiting for the drone’s position.', problems: [] })
        return
      }
      setCompose({ state: 'asking', text })
      const config = simConfigRef.current
      let plan
      try {
        plan = await px4.composeRoute(text, {
          inAir: inAirRef.current,
          relAltM: Math.round(s.relAltM),
          plannerAltM: planAltRef.current,
          ceilingM: config.ceilingM,
          droneId: px4.id,
          drones: px4.fleetInfo(),
        })
      } catch (e) {
        setCompose({ state: 'error', text, message: e instanceof Error ? e.message : String(e), problems: [] })
        return
      }
      if (plan.questions.length) {
        setCompose({ state: 'questions', text, questions: plan.questions })
        return
      }
      const only = plan.routes.length === 1 ? plan.routes[0] : null
      if (only && (only.droneId === null || only.droneId === px4.id)) {
        await applyComposed(only.steps, text, plan.summary)
        return
      }
      if (!plan.routes.length) {
        setCompose({ state: 'error', text, message: 'Claude found nothing to fly in that.', problems: [] })
        return
      }
      if (!onFleetPlan) {
        setCompose({ state: 'error', text, message: 'That names other drones: plan it from one of them.', problems: [] })
        return
      }
      setCompose({ state: 'idle' })
      onFleetPlan(plan, text)
    },
    [px4, applyComposed, onFleetPlan],
  )

  /**
   * A saved route or one from the history, into the planner (to check and start as usual,
   * planned afresh from where this drone is). Not while it flies a route. `from` names it.
   */
  const loadPlan = useCallback(
    (plan: RoutePlan, from: string, source?: PlanSource): boolean => {
      if (autopilot || plan.kind !== 'route' || !plan.stops.length) return false
      homeOnlyRef.current = false
      setLoaded(source ? { stops: plan.stops, source } : null)
      setRouteStops(plan.stops)
      setRouteEnding(plan.ending)
      if (plan.altM !== null) setComposedAltM((prev) => ({ altM: plan.altM!, id: (prev?.id ?? 0) + 1 }))
      setCompose(plan.text ? { state: 'done', text: plan.text, summary: `From ${from}.`, notes: [] } : { state: 'idle' })
      setMission('route')
      return true
    },
    [autopilot],
  )
  /** The route being planned, to save (null when there's none). */
  const plannedRoute: RoutePlan | null =
    mission === 'route' && !autopilot && routeStops.length
      ? { kind: 'route', stops: routeStops, ending: routeEnding, altM: planAltM, text: compose.state === 'done' ? compose.text : null, ...sourceOf(loaded, routeStops) }
      : null

  return {
    /** Drone state for the 3D view (CesiumViewer prop). */
    source: px4,
    droneView,
    hud,
    collision,
    crashed,
    panel: {
      crashed,
      onReset: () => void resetAfterCrash(),
      px4: {
        status: px4Status,
        viewer: !!user && !isPilot,
        name: px4.name,
        controller,
        mine,
        onClaim: () => void px4Command('claim'),
        onRelease: () => void px4Command('release'),
        version: px4.px4Version,
        url: px4.url,
        busy: px4Busy,
        error: px4Error,
        trafficOffer: trafficOffer && { droneName: trafficOffer.droneName, waitS: trafficOffer.waitS },
        onStartLater: () => trafficOffer?.start(),
        traffic: traffic && { ...traffic, droneName: px4.nameOf(traffic.with) },
        onCommand: (action: Px4Command, params?: Px4CommandParams) => void px4Command(action, params),
        canFly,
        keysActive,
        target,
        picking,
        geofence: px4.geofence,
        mission,
        onFreeFly: () => void freeFly(),
        onPlanRoute: () => setMission('route'),
        onBack: backToChoose,
        // The stops the pilot sees (circles as one stop; their turning points are hidden).
        // A hover after a circle sits on its last (hidden) point: show it on the circle.
        routeStops: stopGroups(routeStops).map((g) => {
          const hoverS = g.reduce((t, st) => t + (st.hoverS ?? 0), 0)
          return hoverS ? { ...g[0], hoverS } : g[0]
        }),
        ai: px4.ai,
        compose,
        composedAltM,
        onComposeRoute: (text: string) => void composeRoute(text),
        onComposeClear: () => setCompose({ state: 'idle' }),
        routeEnding,
        onRouteEnding: setRouteEnding,
        onPickRouteStop: () => void pickRouteStop(),
        onRemoveStop: removeStop,
        onMoveStopUp: moveStopUp,
        onPlanAltM: setPlanAltM,
        onStartRoute: (altM: number) => void startRoute(altM),
        routeEstimate,
        routeBattery,
        routeProgress,
        ceilingM: simConfig.ceilingM,
        simConfig,
        routeCheck,
        overBuilding: collision.below,
        returnPlan,
        battery,
        autopilot,
        onTakeOver: takeOver,
        onPauseRoute: () => void px4Command('pauseRoute'),
        onResumeRoute: () => void px4Command('resumeRoute'),
        onCancelRoute: () => void px4Command('cancelRoute'),
        onReturnHome: () => void returnHome(),
      },
      inAir: hud?.state.inAir ?? false,
      armed: hud?.state.armed ?? false,
      relAltM: hud?.state.relAltM ?? null,
    },
    /** Who's flying it, and whether it's this pilot (for the drone picker). */
    controller,
    mine,
    /** Keeping clear of another drone right now (for the drone picker). */
    traffic,
    /** Saved routes and the history (App's route library). */
    library: {
      loadPlan,
      plannedRoute,
      autopilot,
      /** Schedule the planned route at the planner's height (rejects with why it can't be). */
      schedule: (name: string, spec: ScheduleSpec) => scheduleRoute(name, spec, planAltM),
    },
    /** For a plan for several drones (App's fleet plan). */
    fleet: {
      name: px4.name,
      /** Load this drone's steps into its planner. */
      applyComposed: (steps: ComposeStep[], text: string, summary: string) => applyComposed(steps, text, summary, true),
      /** Take control (resolves once the bridge agrees). */
      claim: () => px4.claim(),
      /** Start the planned route: high enough for its destination, waiting for other drones if it must. */
      start: (opts: Pick<StartOptions, 'group' | 'minWaitS'> = {}) =>
        startRoute(composedAltM?.altM ?? planAltRef.current, { raiseToSafe: true, autoWait: true, ...opts }),
      /** The planned route as mission points from where the drone is (for a mission's check or schedule). */
      build: () => buildPart(composedAltM?.altM ?? planAltRef.current),
      /** Load a plan into the planner (a mission part). */
      loadPlan,
      /** An empty planner, to plan a mission part from scratch (false while it flies a route). */
      planNew: () => {
        if (autopilot) return false
        backToChoose()
        homeOnlyRef.current = false
        setLoaded(null)
        setMission('route')
        return true
      },
      /** The route planned now, if any. */
      planned: plannedRoute,
      /** Drop the plan (back to the pre-flight choice, or the controls in the air). */
      cancel: backToChoose,
    },
    trailVisible,
    /** Return home's building-aware height (for Settings). */
    returnPlan,
    battery,
    setTrailVisible,
    /** For the route planner's search box. */
    routeToPlace,
    /** The nearest building within the landing clearance of a point (null: none, or no buildings yet). */
    buildingNear: async (at: LatLon) => {
      const near = routeSafety ? await routeSafety.landingObstacle(at).catch(() => null) : null
      return near && { ...describe(near.building)!, distanceM: near.distanceM }
    },
    /** The simulated drone's settings (Settings → Simulation), and changing them. */
    simConfig,
    updateSimConfig,
  }
}

function pct(x: number) {
  return `${Math.max(0, Math.round(x * 100))}%`
}

/**
 * Battery for a planned route: the route itself, then PX4's Return from the last stop
 * (at the height that clears the buildings home), checked against the reserve.
 */
function batteryFor(
  route: RouteEstimate,
  stops: FlyToTarget[],
  check: Extract<RouteCheckInfo, { status: 'done' }>,
  endAltM: number,
  s: HudInfo['state'],
  config: SimConfig,
): RouteBattery {
  const last = stops[stops.length - 1]
  let home: RouteEstimate
  if (check.homePath) {
    // As Return flies it from the last stop: each leg at its height, round any tall buildings, then land.
    const from = { lat: last.lat, lon: last.lon, relAltM: endAltM, inAir: true }
    const land = config.afterReturn === 'land'
    home = estimateRoute(from, returnSteps(from, check.homePath, check.homeLegMinSafeM, RETURN_MIN_ALT_M, land), config)
  } else {
    // No way round: PX4's straight Return at its highest.
    const returnAltM = Math.max(RETURN_MIN_ALT_M, Math.min(returnMaxAltM(config), check.returnMinSafeM))
    home = estimateReturn(last, s.home ?? { lat: s.lat, lon: s.lon }, endAltM, returnAltM, config)
  }
  return { ...checkBattery(s.battery, route, home, config), home }
}

/** What the drone is doing on a route step (`relAltM`: its height now); past the last step it has arrived. */
function phaseOf(step: RouteStep | undefined, relAltM: number): RoutePhase {
  if (!step) return 'arrived'
  if (step.kind === 'fly') return step.dest.circle ? 'circling' : 'flying'
  if (step.kind === 'land') return 'landing'
  if (step.kind === 'hover') return 'hovering'
  return step.kind === 'vertical' && step.altM < relAltM - ROUTE_HEIGHT_TOLERANCE_M ? 'descending' : 'climbing'
}

/** The height a route ends at: its last climb, descent or leg (`altM` if none). */
function endHeight(steps: RouteStep[], altM: number): number {
  for (let k = steps.length - 1; k >= 0; k--) {
    const st = steps[k]
    if (st.kind === 'takeoff' || st.kind === 'vertical' || st.kind === 'fly') return st.altM
  }
  return altM
}

/** Re-send the path home to PX4 after the drone moves this far, metres. */
const RETURN_PATH_EVERY_M = 25
/** Flight modes in which PX4 may be flying the return path: it's left alone then. */
const RETURN_BUSY_MODES = new Set(['Return', 'Mission', 'Land'])

/** Detours are flown this far under the ceiling (like Return), well clear of a geofence breach. */
const DETOUR_BELOW_CEILING_M = 5

/**
 * Buildings along each leg of the route (drone → first stop → … → last stop), as the
 * panel shows them. A leg that can't be flown straight under the ceiling goes round the
 * buildings in the way instead, by the shortest path (see detour.ts), if there is one.
 */
/**
 * Legs from `from` through `stops`, each straight if it can be flown under the ceiling,
 * else round the buildings in the way by the shortest path (see detour.ts), if there is one.
 */
async function planLegs(safety: RouteSafety, from: LatLon, stops: FlyToTarget[], homeAmslM: number, ceilingM: number) {
  const points: LatLon[] = [from, ...stops]
  const path: FlyToTarget[] = []
  const legs: RouteCheck[] = []
  const detours: { around: { name: string | null; heightM: number } | null; extraM: number }[] = []
  let blocked: RouteCheck | null = null
  for (let i = 0; i < stops.length; i++) {
    const a = points[i]
    const to = stops[i]
    const direct = await safety.check(a, to, homeAmslM)
    const via = direct.minSafeRelAltM > ceilingM ? await safety.detour(a, to, homeAmslM, ceilingM - DETOUR_BELOW_CEILING_M) : []
    if (!via || (direct.minSafeRelAltM > ceilingM && via.length === 0)) {
      blocked ??= direct // no way round
      path.push(to)
      legs.push(direct)
      continue
    }
    const pts = [a, ...via, to]
    const sub = via.length ? await Promise.all(pts.slice(1).map((p, k) => safety.check(pts[k], p, homeAmslM))) : [direct]
    for (const p of via) path.push({ lat: p.lat, lon: p.lon, label: `Detour to ${to.label}`, via: true })
    path.push(to)
    legs.push(...sub)
    if (via.length) detours.push({ around: describe(direct.highest), extraM: pathLengthM(pts) - pathLengthM([a, to]) })
  }
  return { path, legs, detours, blocked }
}

/**
 * Buildings along each leg of the route (drone → first stop → … → last stop), as the
 * panel shows them, going round any too tall to cross under the ceiling; and the way home
 * from the last stop, planned the same way (as Return flies it).
 */
async function checkRoute(
  safety: RouteSafety,
  s: HudInfo['state'],
  stops: FlyToTarget[],
  ceilingM: number,
): Promise<RouteCheckInfo> {
  const homeAmslM = s.home?.altAmslM ?? s.altAmslM - s.relAltM
  const homePoint = s.home ?? { lat: s.lat, lon: s.lon }
  const { path, legs, detours, blocked } = await planLegs(safety, { lat: s.lat, lon: s.lon }, stops, homeAmslM, ceilingM)
  const home: FlyToTarget = { lat: homePoint.lat, lon: homePoint.lon, label: 'Home' }
  const [back, near] = await Promise.all([
    planLegs(safety, stops[stops.length - 1], [home], homeAmslM, ceilingM),
    safety.landingObstacle(stops[stops.length - 1]).catch(() => null),
  ])
  const worst = blocked ?? legs.reduce((w, r) => (r.minSafeRelAltM > w.minSafeRelAltM ? r : w), legs[0])
  const last = legs[legs.length - 1]
  return {
    status: 'done',
    minSafeRelAltM: worst.minSafeRelAltM,
    highest: describe(worst.highest),
    destMinSafeRelAltM: last.destMinSafeRelAltM,
    destHighest: describe(last.destHighest),
    legMinSafeM: legs.map((r) => r.minSafeRelAltM),
    returnMinSafeM: back.legs.reduce((m, r) => Math.max(m, r.minSafeRelAltM), 0),
    homePath: back.blocked ? null : back.path,
    homeLegMinSafeM: back.legs.map((r) => r.minSafeRelAltM),
    path,
    detours,
    landingNear: near && { ...describe(near.building)!, distanceM: near.distanceM },
  }
}

function describe(b: Building | null) {
  return b ? { name: buildingName(b), heightM: Math.round(b.roofM - b.groundM) } : null
}

/** Same level and the same whole minutes left: no re-render needed. */
function sameBattery(a: BatteryInfo | null, b: BatteryInfo | null): boolean {
  if (!a || !b) return a === b
  const m = (x: number | null) => (x === null ? null : Math.round(x * 2))
  return a.level === b.level && m(a.minToReturn) === m(b.minToReturn) && m(a.minToLand) === m(b.minToLand)
}

type Loaded = { stops: FlyToTarget[]; source: PlanSource }

/** Where a plan was loaded from, for the history's "Flown again", if these are still its stops. */
function sourceOf(loaded: Loaded | null, stops: FlyToTarget[]): { source?: PlanSource } {
  return loaded?.stops === stops ? { source: loaded.source } : {}
}
