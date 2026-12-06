import { devMapKeys, type MapKeys } from '../config'
import type { VelocityCommand } from './keyboardFlight'
import { parseComposePlan, type ComposePlan } from './routeCompose'
import {
  parseRuns,
  parseSavedRoute,
  parseSavedRoutes,
  parseSchedule,
  parseSchedules,
  type AnyPlan,
  type HistoryRun,
  type MultiPlan,
  type RoutePlan,
  type SavedRoute,
  type Schedule,
  type ScheduleSpec,
} from './routeLibrary'
import type { MissionItem } from './routePlan'
import { parseSimConfig, type SimConfig } from './simConfig'
import type { DroneSource, DroneState } from './types'

/**
 * Live drone states from PX4 via the bridge (sim/bridge/bridge.py), over one WebSocket for
 * all the drones: BridgeConnection is the connection (login, sim config, routes in words),
 * and each drone is a DroneLink (its state, status, commands). Reconnects with backoff, so
 * it copes with the bridge or PX4 starting later.
 *
 * The bridge wants a login first. A successful login gives a session token, kept in this
 * browser (SESSION_KEY) and sent again on every (re)connect, so the user logs in once. It
 * is only a session token: the password is never stored, and the token stops working when
 * it expires, on Log out, or when the user is removed or given a new password (users.py).
 */

/** Where a simulated drone starts: the ground there, in metres above sea level. */
export type DroneHome = { lat: number; lon: number; altM: number }

export type BridgeStatus =
  /** Not trying to connect (another source is selected). */
  | 'idle'
  | 'connecting'
  /** Can't reach the bridge (is `docker compose up` running?). */
  | 'bridge-offline'
  /** The bridge is up and wants a login (no saved session, or it ran out). */
  | 'login-needed'
  /** Bridge is up but hasn't found PX4 yet. */
  | 'px4-offline'
  | 'connected'

export type Px4Command =
  | 'takeoff'
  | 'land'
  | 'rtl'
  | 'hold'
  | 'arm'
  | 'disarm'
  | 'goto'
  | 'crash'
  | 'reset'
  | 'returnAlt'
  | 'returnPath'
  | 'config'
  | 'flyRoute'
  | 'pauseRoute'
  | 'resumeRoute'
  | 'cancelRoute'
  | 'claim'
  | 'release'

export type Px4CommandParams = {
  /** takeoff: height above launch. */
  altitudeM?: number
  /** goto: destination; height defaults to the current one. returnAlt: Return home's height (relAltM). */
  lat?: number
  lon?: number
  relAltM?: number
  /**
   * returnPath: the path home for PX4's own Return, drone → home ([] clears it). flyRoute:
   * the route as PX4 mission points (see routePlan.ts, missionItems).
   */
  points?: MissionItem[]
  /** flyRoute: an id the bridge reports the route by. */
  routeId?: string
  /** flyRoute: the route as planned (stops, ending, height, words), for the history. */
  plan?: RoutePlan
  /** flyRoute: start it this many seconds from now (to let another drone pass). */
  waitS?: number
  /** flyRoute: the multi-drone mission it's part of (the history keeps the parts together). */
  group?: { id: string; name: string | null; size: number; part: number }
  /**
   * flyRoute: skip the check against the other drones' routes (the flight home: it mustn't
   * be refused; the bridge still keeps the drones apart in the air).
   */
  ignoreTraffic?: boolean
  /** config: the sim settings to change (the bridge saves and applies them). */
  config?: Partial<SimConfig>
}

/**
 * The route PX4 is flying as a mission, as the bridge reports it: the point it's flying to
 * (0-based, `total` once done) and whether it's waiting to start (to let another drone
 * pass; `startsAt`, ms since the epoch), flying, paused, done (the last point reached) or
 * stopped (something else took over).
 */
export type BridgeRoute = {
  id: string
  current: number
  total: number
  state: 'waiting' | 'flying' | 'paused' | 'done' | 'stopped'
  startsAt?: number
}

function parseBridgeRoute(r: unknown, now = Date.now()): BridgeRoute | null {
  if (!r || typeof r !== 'object') return null
  const o = r as Record<string, unknown>
  if (
    typeof o.id !== 'string' ||
    typeof o.current !== 'number' ||
    typeof o.total !== 'number' ||
    !['waiting', 'flying', 'paused', 'done', 'stopped'].includes(o.state as string)
  )
    return null
  const route: BridgeRoute = { id: o.id, current: o.current, total: o.total, state: o.state as BridgeRoute['state'] }
  if (o.state === 'waiting' && typeof o.startsInS === 'number') route.startsAt = now + o.startsInS * 1000
  return route
}

/** Same route and state; a waiting route's start moved less than this (status rounding). */
function sameRoute(a: BridgeRoute | null, b: BridgeRoute | null): boolean {
  if (!a || !b) return a === b
  return (
    a.id === b.id &&
    a.current === b.current &&
    a.total === b.total &&
    a.state === b.state &&
    Math.abs((a.startsAt ?? 0) - (b.startsAt ?? 0)) < 2000
  )
}

/**
 * Keeping clear of another drone, as the bridge reports it: giving way (climbing, or
 * descending near the ceiling, out of its way) or stopped (holding) until it has passed.
 */
export type DroneTraffic = { with: number; action: 'climbing' | 'holding' }

function parseTraffic(t: unknown): DroneTraffic | null {
  if (!t || typeof t !== 'object') return null
  const o = t as Record<string, unknown>
  return typeof o.with === 'number' && (o.action === 'climbing' || o.action === 'holding') ? { with: o.with, action: o.action } : null
}

/**
 * A route refused because it would meet another drone: which, how far in (seconds), and the
 * wait that would let it pass (null: waiting won't help, e.g. it's hovering on the way).
 */
export type RouteConflict = { droneId: number; atS: number; waitS: number | null }

/** A refused command: the bridge's reason, and for a route that meets another drone, the details. */
export class CommandError extends Error {
  readonly traffic: RouteConflict | null

  constructor(message: string, traffic: RouteConflict | null = null) {
    super(message)
    this.name = 'CommandError'
    this.traffic = traffic
  }
}

function parseRouteConflict(t: unknown): RouteConflict | null {
  if (!t || typeof t !== 'object') return null
  const o = t as Record<string, unknown>
  return typeof o.droneId === 'number' && typeof o.atS === 'number' && (o.waitS === null || typeof o.waitS === 'number')
    ? { droneId: o.droneId, atS: o.atS, waitS: o.waitS }
    : null
}

/** Who the app is logged in to the bridge as. A viewer can watch but not fly. */
export type BridgeUser = { name: string; role: 'viewer' | 'pilot'; expiresAt: number }

function parseBridgeUser(u: unknown): BridgeUser | null {
  if (!u || typeof u !== 'object') return null
  const o = u as Record<string, unknown>
  return typeof o.name === 'string' && (o.role === 'viewer' || o.role === 'pilot') && typeof o.expiresAt === 'number'
    ? (o as BridgeUser)
    : null
}

/** A drone as the bridge's status lists it. */
type BridgeDrone = {
  id: number
  name: string
  px4Connected: boolean
  px4Version: string | null
  geofence?: GeofenceStatus
  returnAltM?: number | null
  returnPathPoints?: number
  route?: unknown
  /** The pilot flying it (who took control), or null. */
  controller?: string | null
  /** Turned on (an older bridge doesn't say: all on). */
  enabled?: boolean
  traffic?: unknown
}

/** A drone the bridge knows about: id and name. */
/** A drone the bridge has. `enabled`: turned on ("Add a drone"); one that's off is hidden. */
/** One part of a multi-drone mission, built from its drone's position (to schedule it). */
export type MissionPartRoute = { droneId: number; points: MissionItem[]; batteryNeeded: number; offsetS: number }

export type DroneInfo = { id: number; name: string; enabled: boolean }

export type GeofenceStatus = {
  source: string | null
  points: number
  ceilingM: number
  uploaded: boolean
  error: string | null
}

type ServerMessage =
  | {
      type: 'status'
      drones: BridgeDrone[]
      config?: unknown
      /** The bridge can ask Claude to plan routes described in words (it has an API key). */
      ai?: boolean
    }
  | { type: 'state'; droneId: number; state: DroneState }
  | { type: 'ack'; id: string; ok: boolean; error: string | null; plan?: unknown; traffic?: unknown }
  | { type: 'notice'; level: string; message: string; droneId?: number }
  | { type: 'auth'; ok: boolean; user?: unknown; token?: string; error?: string; mapKeys?: unknown }

/** Where the session token is kept (localStorage). */
export const SESSION_KEY = 'tdot.session'
/** The bridge closes with this when the session ends (log out, or ended with users.py). */
const AUTH_CLOSE_CODE = 4001
const RECONNECT_DELAYS_MS = [500, 1000, 2000, 5000]
const COMMAND_TIMEOUT_MS = 30_000
/** Claude usually answers in 5–20 s; the bridge gives up after a minute (plus one retry). */
const COMPOSE_TIMEOUT_MS = 150_000

/** What the app tells Claude about the drone along with the pilot's words. */
/** A drone, as Claude is told about it when planning (to split "drone 1 …, drone 2 …"). */
export type ComposeDrone = { id: number; name: string; inAir: boolean; relAltM: number }

export type ComposeContext = {
  inAir: boolean
  relAltM: number
  plannerAltM: number
  ceilingM: number
  /** The drone being planned for (a route that names no drone is for it). */
  droneId: number
  drones: ComposeDrone[]
}

export const DEFAULT_BRIDGE_URL = import.meta.env.VITE_BRIDGE_URL?.trim() || 'ws://localhost:8765'

/** Parses a bridge message, rejecting anything that isn't one of the known shapes. */
/**
 * The map keys in a login reply. Where the bridge has none (an older bridge, or not set on
 * it), the dev server's own keys (devMapKeys) stand in.
 */
export function parseMapKeys(v: unknown): MapKeys {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  const str = (x: unknown) => (typeof x === 'string' ? x.trim() : '')
  return {
    cesiumIonToken: str(o.cesiumIonToken) || devMapKeys.cesiumIonToken,
    googleMapsApiKey: str(o.googleMapsApiKey) || devMapKeys.googleMapsApiKey,
  }
}

export function parseServerMessage(raw: string): ServerMessage | null {
  let msg: unknown
  try {
    msg = JSON.parse(raw)
  } catch {
    return null
  }
  if (!msg || typeof msg !== 'object' || !('type' in msg)) return null
  const m = msg as Record<string, unknown>
  if (m.type === 'status' && Array.isArray(m.drones) && m.drones.every(isBridgeDrone)) return m as ServerMessage
  if (m.type === 'ack' && typeof m.id === 'string' && typeof m.ok === 'boolean') return m as ServerMessage
  if (m.type === 'state' && typeof m.droneId === 'number' && isDroneState(m.state)) return m as ServerMessage
  if (m.type === 'notice' && typeof m.message === 'string') return m as ServerMessage
  if (m.type === 'auth' && typeof m.ok === 'boolean') return m as ServerMessage
  return null
}

function isBridgeDrone(d: unknown): d is BridgeDrone {
  if (!d || typeof d !== 'object') return false
  const o = d as Record<string, unknown>
  return typeof o.id === 'number' && typeof o.name === 'string' && typeof o.px4Connected === 'boolean'
}

function isDroneState(s: unknown): s is DroneState {
  if (!s || typeof s !== 'object') return false
  const d = s as Record<string, unknown>
  const numbers = ['timeMs', 'lat', 'lon', 'altAmslM', 'relAltM', 'headingDeg', 'rollDeg', 'pitchDeg', 'groundSpeedMs', 'climbRateMs', 'battery']
  return (
    numbers.every((k) => typeof d[k] === 'number' && Number.isFinite(d[k])) &&
    typeof d.armed === 'boolean' &&
    typeof d.inAir === 'boolean' &&
    typeof d.flightMode === 'string' &&
    !!d.home &&
    typeof d.home === 'object'
  )
}

/** Sets of listeners, called with the new value. */
class Listeners<T> {
  private readonly set = new Set<(v: T) => void>()
  add(listener: (v: T) => void) {
    this.set.add(listener)
    return () => void this.set.delete(listener)
  }
  emit(v: T) {
    for (const listener of this.set) listener(v)
  }
}

/**
 * The WebSocket to the bridge: logging in, the sim config, routes in words, and passing
 * each drone's messages to its DroneLink. The status here is the connection's: 'connected'
 * once logged in (each drone's own status says whether its PX4 is there).
 */
export class BridgeConnection {
  readonly url: string
  private ws: WebSocket | null = null
  private _status: BridgeStatus = 'idle'
  private _config: SimConfig | null = null
  private _ai = false
  private _drones: DroneInfo[] = []
  private _user: BridgeUser | null = null
  private _mapKeys: MapKeys | null = null
  private readonly links = new Map<number, DroneLink>()
  readonly statusListeners = new Listeners<BridgeStatus>()
  private readonly configListeners = new Listeners<SimConfig | null>()
  private readonly droneListeners = new Listeners<DroneInfo[]>()
  readonly userListeners = new Listeners<BridgeUser | null>()
  readonly aiListeners = new Listeners<boolean>()
  readonly mapKeyListeners = new Listeners<MapKeys | null>()
  private readonly pending = new Map<string, { resolve: (ack: Record<string, unknown>) => void; reject: (e: Error) => void; timer: number }>()
  /** A login form submission waiting for the bridge's answer. */
  private loginWait: { resolve: () => void; reject: (e: Error) => void } | null = null
  /** The saved session was sent and not answered yet. */
  private resuming = false
  private wanted = false
  private attempt = 0
  private retryTimer: number | undefined

  constructor(url = DEFAULT_BRIDGE_URL) {
    this.url = url
  }

  get status() {
    return this._status
  }

  onStatus(listener: (s: BridgeStatus) => void) {
    return this.statusListeners.add(listener)
  }

  /** The drones the bridge has (from its status; empty until then). */
  get drones() {
    return this._drones
  }

  onDrones(listener: (d: DroneInfo[]) => void) {
    return this.droneListeners.add(listener)
  }

  /** This drone's link (made on first use, so it can be wired up before the bridge lists it). */
  drone(id: number): DroneLink {
    let link = this.links.get(id)
    if (!link) {
      link = new DroneLink(this, id)
      this.links.set(id, link)
    }
    return link
  }

  /** The bridge can plan routes described in words (it has an Anthropic API key). */
  get ai() {
    return this._ai
  }

  /** The sim settings the bridge has applied, shared by every drone (null until it reports them). */
  get config() {
    return this._config
  }

  onConfig(listener: (c: SimConfig | null) => void) {
    return this.configListeners.add(listener)
  }

  /** Who the app is logged in as (null until logged in). */
  get user() {
    return this._user
  }

  onUser(listener: (u: BridgeUser | null) => void) {
    return this.userListeners.add(listener)
  }

  /**
   * The map's keys, from the first good login (null until then). They stay for as long as the
   * page is open: the map already drawn with them stays up behind the login form.
   */
  get mapKeys() {
    return this._mapKeys
  }

  onMapKeys(listener: (k: MapKeys | null) => void) {
    return this.mapKeyListeners.add(listener)
  }

  /** Logs in; rejects with the bridge's reason (wrong password, locked, …). */
  login(username: string, password: string): Promise<void> {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Not connected to the bridge'))
    this.loginWait?.reject(new Error('Cancelled'))
    return new Promise((resolve, reject) => {
      this.loginWait = { resolve, reject }
      ws.send(JSON.stringify({ type: 'login', username, password }))
    })
  }

  /** Ends the session on the bridge and forgets it here; the bridge then wants a login again. */
  logout() {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'logout' }))
    saveToken(null)
    this.setUser(null)
  }

  /** Start connecting (and keep reconnecting) until disconnect(). */
  connect() {
    if (this.wanted) return
    this.wanted = true
    this.attempt = 0
    this.open()
  }

  disconnect() {
    this.wanted = false
    window.clearTimeout(this.retryTimer)
    this.ws?.close()
    this.ws = null
    this.failPending('Disconnected')
    for (const link of this.links.values()) link.clear()
    this.setStatus('idle')
  }

  /**
   * Asks the bridge (Claude) to turn a route described in words into steps. Works without
   * PX4. Rejects with a message for the pilot (no API key, Claude declined, …).
   */
  async composeRoute(text: string, context: ComposeContext): Promise<ComposePlan> {
    const ack = await this.send('composeRoute', { text, context }, COMPOSE_TIMEOUT_MS, 'Claude took too long to answer')
    const plan = parseComposePlan(ack.plan)
    if (!plan) throw new Error("Claude's answer wasn't a mission")
    return plan
  }

  /** The latest routes flown, newest first (every drone, or one). */
  /**
   * A page of the history, newest first: `before` is the last run of the newer page (none:
   * the newest). `more`: there are older runs.
   */
  async history(
    opts: { droneId?: number; limit?: number; before?: { startedAt: number; id: number } } = {},
  ): Promise<{ runs: HistoryRun[]; more: boolean }> {
    const { droneId, limit = 50, before } = opts
    const ack = await this.send('history', { droneId, limit, before }, COMMAND_TIMEOUT_MS, 'No reply from the bridge')
    return { runs: parseRuns(ack.runs), more: ack.more === true }
  }

  /** The saved routes (templates), by name. */
  async savedRoutes(): Promise<SavedRoute[]> {
    const ack = await this.send('templates', {}, COMMAND_TIMEOUT_MS, 'No reply from the bridge')
    return parseSavedRoutes(ack.templates)
  }

  /** Save a plan under a name (refused if the name is taken, unless `replace`). */
  async saveRoute(name: string, plan: AnyPlan, replace = false): Promise<SavedRoute> {
    const ack = await this.send('saveTemplate', { name, plan, replace }, COMMAND_TIMEOUT_MS, 'No reply from the bridge')
    const saved = parseSavedRoute(ack.template)
    if (!saved) throw new Error('The bridge didn’t save it')
    return saved
  }

  deleteSavedRoute(templateId: number): Promise<unknown> {
    return this.send('deleteTemplate', { templateId }, COMMAND_TIMEOUT_MS, 'No reply from the bridge')
  }

  /** The scheduled routes, the next first, and the time zone their times are in. */
  async schedules(): Promise<{ schedules: Schedule[]; timeZone: string }> {
    const ack = await this.send('schedules', {}, COMMAND_TIMEOUT_MS, 'No reply from the bridge')
    return { schedules: parseSchedules(ack.schedules), timeZone: typeof ack.timeZone === 'string' ? ack.timeZone : 'America/Toronto' }
  }

  /** Schedule a route for a drone on the ground: its mission points start where it is now. */
  async scheduleRoute(p: {
    droneId: number
    name: string
    plan: RoutePlan
    points: MissionItem[]
    batteryNeeded: number
    spec: ScheduleSpec
  }): Promise<Schedule> {
    const ack = await this.send('scheduleRoute', p, COMMAND_TIMEOUT_MS, 'No reply from the bridge')
    const s = parseSchedule(ack.schedule)
    if (!s) throw new Error('The bridge didn’t schedule it')
    return s
  }

  /** A multi-drone mission to fly at set times: each part from where its drone is now. */
  async scheduleMission(p: { name: string; plan: MultiPlan; spec: ScheduleSpec; parts: MissionPartRoute[] }): Promise<Schedule> {
    const ack = await this.send('scheduleMission', p, COMMAND_TIMEOUT_MS, 'No reply from the bridge')
    const s = parseSchedule(ack.schedule)
    if (!s) throw new Error('The bridge didn’t schedule it')
    return s
  }

  /** When each part of a multi-drone mission can start (seconds after the first) so none meets another. */
  async checkMission(parts: { droneId: number; points: MissionItem[]; offsetS: number }[]): Promise<number[]> {
    const ack = await this.send('checkMission', { parts }, COMMAND_TIMEOUT_MS, 'No reply from the bridge')
    const starts = ack.startsS
    if (!Array.isArray(starts) || !starts.every((n) => typeof n === 'number')) throw new Error('The bridge didn’t check it')
    return starts as number[]
  }

  /** Turn a drone on (a simulated one; "px4" is refused for now) or off. */
  /** On or off; turning a simulated drone on at `home` (ground AMSL) restarts its PX4 there if it's elsewhere. */
  setDroneEnabled(droneId: number, enabled: boolean, kind: 'simulation' | 'px4' = 'simulation', home?: DroneHome): Promise<unknown> {
    return this.send('setDroneEnabled', { droneId, enabled, kind, ...(home && { home }) }, COMMAND_TIMEOUT_MS, 'No reply from the bridge')
  }

  pauseSchedule(scheduleId: number, paused: boolean): Promise<unknown> {
    return this.send('pauseSchedule', { scheduleId, paused }, COMMAND_TIMEOUT_MS, 'No reply from the bridge')
  }

  /** Fly a scheduled route now, with the same checks: started, or skipped and why. */
  async runSchedule(scheduleId: number): Promise<{ result: 'started' | 'skipped'; note: string | null }> {
    const ack = await this.send('runSchedule', { scheduleId }, COMMAND_TIMEOUT_MS, 'No reply from the bridge')
    return { result: ack.result === 'started' ? 'started' : 'skipped', note: typeof ack.note === 'string' ? ack.note : null }
  }

  deleteSchedule(scheduleId: number): Promise<unknown> {
    return this.send('deleteSchedule', { scheduleId }, COMMAND_TIMEOUT_MS, 'No reply from the bridge')
  }

  /** Keyboard flying for one drone: fire-and-forget (the bridge streams it to PX4). */
  sendVelocity(droneId: number, v: VelocityCommand) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'velocity', droneId, ...v }))
  }

  send(action: string, params: object, timeoutMs: number, timeoutMessage: string): Promise<Record<string, unknown>> {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Not connected to the bridge'))
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(timeoutMessage))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      ws.send(JSON.stringify({ type: 'command', id, action, ...params }))
    })
  }

  private open() {
    if (!this.wanted) return
    this.setStatus('connecting')
    let ws: WebSocket
    try {
      ws = new WebSocket(this.url)
    } catch {
      this.scheduleReconnect()
      return
    }
    this.ws = ws
    ws.onopen = () => {
      this.attempt = 0
      const token = loadToken()
      if (token) {
        // Stay 'connecting' until the bridge answers: no login form flashing up.
        this.resuming = true
        ws.send(JSON.stringify({ type: 'resume', token }))
      } else this.setStatus('login-needed')
    }
    ws.onmessage = (event) => this.onMessage(String(event.data))
    ws.onclose = (event) => {
      if (this.ws !== ws) return
      this.ws = null
      this.resuming = false
      this.loginWait?.reject(new Error('Connection to the bridge was lost'))
      this.loginWait = null
      if (event.code === AUTH_CLOSE_CODE && this.wanted) {
        // Logged out, or the session was ended on the bridge: reconnect now (to the login form).
        this.failPending('Logged out')
        this.open()
        return
      }
      this.failPending('Connection to the bridge was lost')
      this.scheduleReconnect()
    }
    ws.onerror = () => ws.close()
  }

  private scheduleReconnect() {
    if (!this.wanted) return
    this.setStatus('bridge-offline')
    const delay = RECONNECT_DELAYS_MS[Math.min(this.attempt++, RECONNECT_DELAYS_MS.length - 1)]
    this.retryTimer = window.setTimeout(() => this.open(), delay)
  }

  private onMessage(raw: string) {
    const msg = parseServerMessage(raw)
    if (!msg) return
    if (msg.type === 'auth') {
      const user = msg.ok ? parseBridgeUser(msg.user) : null
      if (user) {
        if (msg.token) saveToken(msg.token)
        this.resuming = false
        if (!this._mapKeys) {
          this._mapKeys = parseMapKeys(msg.mapKeys)
          this.mapKeyListeners.emit(this._mapKeys)
        }
        this.setUser(user)
        this.loginWait?.resolve()
        this.loginWait = null
        this.setStatus('connected')
      } else if (this.resuming) {
        // The saved session ran out (or was ended): ask for a login.
        this.resuming = false
        saveToken(null)
        this.setUser(null)
        this.setStatus('login-needed')
      } else {
        this.loginWait?.reject(new Error(msg.error ?? 'Login refused'))
        this.loginWait = null
      }
      return
    }
    if (!this._user) return // nothing else comes before a login; ignore anything that does
    if (msg.type === 'status') {
      if ((msg.ai === true) !== this._ai) {
        this._ai = msg.ai === true
        this.aiListeners.emit(this._ai)
      }
      const config = parseSimConfig(msg.config)
      if (JSON.stringify(config) !== JSON.stringify(this._config)) {
        this._config = config
        this.configListeners.emit(config)
      }
      const drones = msg.drones.map((d) => ({ id: d.id, name: d.name, enabled: d.enabled !== false }))
      if (JSON.stringify(drones) !== JSON.stringify(this._drones)) {
        this._drones = drones
        this.droneListeners.emit(drones)
      }
      const listed = new Set(drones.map((d) => d.id))
      for (const d of msg.drones) this.drone(d.id).applyStatus(d)
      for (const [id, link] of this.links) if (!listed.has(id)) link.applyStatus(null)
    } else if (msg.type === 'state') {
      this.drone(msg.droneId).applyState(msg.state)
    } else if (msg.type === 'notice') {
      if (msg.droneId !== undefined) this.drone(msg.droneId).applyNotice(msg.message)
      else for (const link of this.links.values()) link.applyNotice(msg.message)
    } else if (msg.type === 'ack') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      window.clearTimeout(p.timer)
      if (msg.ok) p.resolve(msg)
      else p.reject(new CommandError(msg.error ?? 'Command refused', parseRouteConflict(msg.traffic)))
    }
  }

  private failPending(reason: string) {
    for (const p of this.pending.values()) {
      window.clearTimeout(p.timer)
      p.reject(new Error(reason))
    }
    this.pending.clear()
  }

  private setUser(user: BridgeUser | null) {
    if (JSON.stringify(user) === JSON.stringify(this._user)) return
    this._user = user
    this.userListeners.emit(user)
  }

  private setStatus(status: BridgeStatus) {
    if (status === this._status) return
    this._status = status
    this.statusListeners.emit(status)
    for (const link of this.links.values()) link.refreshStatus()
  }
}

/**
 * One drone over the shared connection: its state (a DroneSource for the 3D view), its
 * status, who controls it, and its commands (sent with its id). Its status is the
 * connection's until logged in; then 'connected' or 'px4-offline' from its own PX4.
 */
export class DroneLink implements DroneSource {
  readonly id: number
  private readonly conn: BridgeConnection
  private _info: BridgeDrone | null = null
  private _latest: DroneState | null = null
  private _status: BridgeStatus
  private _route: BridgeRoute | null = null
  private _traffic: DroneTraffic | null = null
  private readonly listeners = new Listeners<DroneState>()
  private readonly statusListeners = new Listeners<BridgeStatus>()
  private readonly routeListeners = new Listeners<BridgeRoute | null>()
  private readonly controllerListeners = new Listeners<string | null>()
  private readonly trafficListeners = new Listeners<DroneTraffic | null>()
  private readonly noticeListeners = new Listeners<string>()

  constructor(conn: BridgeConnection, id: number) {
    this.conn = conn
    this.id = id
    this._status = this.computeStatus()
  }

  get name() {
    return this._info?.name ?? `Drone ${this.id}`
  }

  get url() {
    return this.conn.url
  }

  get latest() {
    return this._latest
  }

  get status() {
    return this._status
  }

  get px4Version() {
    return this._info?.px4Version ?? null
  }

  /** PX4 geofence state reported by the bridge (City boundary + height ceiling). */
  get geofence() {
    return this._info?.geofence ?? null
  }

  /** Height PX4's Return mode climbs to, above home, as last set (null until known). */
  get returnAltM() {
    return this._info?.returnAltM ?? null
  }

  /** Points in the return path loaded in PX4 (0: none, PX4 returns straight home). */
  get returnPathPoints() {
    return this._info?.returnPathPoints ?? 0
  }

  /** The route PX4 is flying (or last flew) as a mission, or null. */
  get route() {
    return this._route
  }

  /** The pilot flying this drone, or null if nobody has taken control. */
  get controller() {
    return this._info?.controller ?? null
  }

  /** Keeping clear of another drone right now (the bridge's in-flight guard), or null. */
  get traffic() {
    return this._traffic
  }

  /** Every drone the bridge has, with where it is, for Claude's context. */
  fleetInfo(): ComposeDrone[] {
    // Only the drones that are on: Claude plans for those.
    return this.conn.drones.filter((d) => d.enabled).map((d) => {
      const s = this.conn.drone(d.id).latest
      return { id: d.id, name: d.name, inAir: s?.inAir ?? false, relAltM: Math.round(s?.relAltM ?? 0) }
    })
  }

  /** Another drone's name, for messages about it. */
  nameOf(id: number) {
    return this.conn.drones.find((d) => d.id === id)?.name ?? `Drone ${id}`
  }

  /** The bridge has this drone (it's in the status). */
  get known() {
    return this._info !== null
  }

  // Shared by every drone: forwarded to the connection.
  get ai() {
    return this.conn.ai
  }
  get config() {
    return this.conn.config
  }
  get user() {
    return this.conn.user
  }
  onConfig(listener: (c: SimConfig | null) => void) {
    return this.conn.onConfig(listener)
  }
  onUser(listener: (u: BridgeUser | null) => void) {
    return this.conn.onUser(listener)
  }
  composeRoute(text: string, context: ComposeContext) {
    return this.conn.composeRoute(text, context)
  }
  /** Schedule a route for this drone (see BridgeConnection.scheduleRoute). */
  scheduleRoute(p: { name: string; plan: RoutePlan; points: MissionItem[]; batteryNeeded: number; spec: ScheduleSpec }) {
    return this.conn.scheduleRoute({ ...p, droneId: this.id })
  }

  subscribe(listener: (s: DroneState) => void) {
    return this.listeners.add(listener)
  }
  onStatus(listener: (s: BridgeStatus) => void) {
    return this.statusListeners.add(listener)
  }
  onRoute(listener: (r: BridgeRoute | null) => void) {
    return this.routeListeners.add(listener)
  }
  onController(listener: (name: string | null) => void) {
    return this.controllerListeners.add(listener)
  }
  onTraffic(listener: (t: DroneTraffic | null) => void) {
    return this.trafficListeners.add(listener)
  }
  /** Problems the bridge reports outside a command reply (e.g. keyboard flying refused). */
  onNotice(listener: (message: string) => void) {
    return this.noticeListeners.add(listener)
  }

  /** Sends a command to this drone; resolves when PX4 accepts it, rejects with the reason otherwise. */
  async command(action: Px4Command, params: Px4CommandParams = {}): Promise<void> {
    await this.conn.send(action, { droneId: this.id, ...params }, COMMAND_TIMEOUT_MS, `No reply to "${action}" from PX4`)
  }

  /** Take control of this drone (pilots only; refused while someone else flies it). */
  claim() {
    return this.command('claim')
  }

  /** Give up control (it keeps doing whatever PX4 is doing). */
  release() {
    return this.command('release')
  }

  /** Keyboard flying: body-frame velocity, fire-and-forget. */
  sendVelocity(v: VelocityCommand) {
    this.conn.sendVelocity(this.id, v)
  }

  // --- from the connection ---

  applyStatus(info: BridgeDrone | null) {
    const controller = this.controller
    this._info = info
    const route = parseBridgeRoute(info?.route)
    if (!sameRoute(route, this._route)) {
      this._route = route
      this.routeListeners.emit(route)
    }
    const traffic = parseTraffic(info?.traffic)
    if (JSON.stringify(traffic) !== JSON.stringify(this._traffic)) {
      this._traffic = traffic
      this.trafficListeners.emit(traffic)
    }
    if (this.controller !== controller) this.controllerListeners.emit(this.controller)
    this.refreshStatus()
  }

  applyState(state: DroneState) {
    this._latest = state
    this.listeners.emit(state)
  }

  applyNotice(message: string) {
    this.noticeListeners.emit(message)
  }

  clear() {
    this._latest = null
  }

  refreshStatus() {
    const status = this.computeStatus()
    if (status === this._status) return
    this._status = status
    this.statusListeners.emit(status)
  }

  private computeStatus(): BridgeStatus {
    if (this.conn.status !== 'connected') return this.conn.status
    return this._info?.px4Connected ? 'connected' : 'px4-offline'
  }
}

function loadToken(): string | null {
  try {
    return localStorage.getItem(SESSION_KEY)
  } catch {
    return null
  }
}

function saveToken(token: string | null) {
  try {
    if (token) localStorage.setItem(SESSION_KEY, token)
    else localStorage.removeItem(SESSION_KEY)
  } catch {
    // blocked storage: the login lasts until the page is closed
  }
}
