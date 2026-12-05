import type { VelocityCommand } from './keyboardFlight'
import { parseComposePlan, type ComposePlan } from './routeCompose'
import type { MissionItem } from './routePlan'
import { parseSimConfig, type SimConfig } from './simConfig'
import type { DroneSource, DroneState } from './types'

/**
 * Live drone state from PX4 via the bridge (sim/bridge/bridge.py), over a WebSocket.
 * Reconnects with backoff, so it copes with the bridge or PX4 starting later.
 *
 * The bridge wants a login first. A successful login gives a session token, kept in this
 * browser (SESSION_KEY) and sent again on every (re)connect, so the user logs in once. It
 * is only a session token: the password is never stored, and the token stops working when
 * it expires, on Log out, or when the user is removed or given a new password (users.py).
 */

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
  /** config: the sim settings to change (the bridge saves and applies them). */
  config?: Partial<SimConfig>
}

/**
 * The route PX4 is flying as a mission, as the bridge reports it: the point it's flying to
 * (0-based, `total` once done) and whether it's flying, paused, done (the last point
 * reached) or stopped (something else took over).
 */
export type BridgeRoute = { id: string; current: number; total: number; state: 'flying' | 'paused' | 'done' | 'stopped' }

function parseBridgeRoute(r: unknown): BridgeRoute | null {
  if (!r || typeof r !== 'object') return null
  const o = r as Record<string, unknown>
  return typeof o.id === 'string' &&
    typeof o.current === 'number' &&
    typeof o.total === 'number' &&
    ['flying', 'paused', 'done', 'stopped'].includes(o.state as string)
    ? (o as BridgeRoute)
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
      px4Connected: boolean
      px4Version: string | null
      geofence?: GeofenceStatus
      returnAltM?: number | null
      returnPathPoints?: number
      config?: unknown
      /** The bridge can ask Claude to plan routes described in words (it has an API key). */
      ai?: boolean
      route?: unknown
    }
  | { type: 'state'; state: DroneState }
  | { type: 'ack'; id: string; ok: boolean; error: string | null; plan?: unknown }
  | { type: 'notice'; level: string; message: string }
  | { type: 'auth'; ok: boolean; user?: unknown; token?: string; error?: string }

/** Where the session token is kept (localStorage). */
export const SESSION_KEY = 'tdot.session'
/** The bridge closes with this when the session ends (log out, or ended with users.py). */
const AUTH_CLOSE_CODE = 4001
const RECONNECT_DELAYS_MS = [500, 1000, 2000, 5000]
const COMMAND_TIMEOUT_MS = 30_000
/** Claude usually answers in 5–20 s; the bridge gives up after a minute (plus one retry). */
const COMPOSE_TIMEOUT_MS = 150_000

/** What the app tells Claude about the drone along with the pilot's words. */
export type ComposeContext = { inAir: boolean; relAltM: number; plannerAltM: number; ceilingM: number }

export const DEFAULT_BRIDGE_URL = import.meta.env.VITE_BRIDGE_URL?.trim() || 'ws://localhost:8765'

/** Parses a bridge message, rejecting anything that isn't one of the known shapes. */
export function parseServerMessage(raw: string): ServerMessage | null {
  let msg: unknown
  try {
    msg = JSON.parse(raw)
  } catch {
    return null
  }
  if (!msg || typeof msg !== 'object' || !('type' in msg)) return null
  const m = msg as Record<string, unknown>
  if (m.type === 'status' && typeof m.px4Connected === 'boolean') return m as ServerMessage
  if (m.type === 'ack' && typeof m.id === 'string' && typeof m.ok === 'boolean') return m as ServerMessage
  if (m.type === 'state' && isDroneState(m.state)) return m as ServerMessage
  if (m.type === 'notice' && typeof m.message === 'string') return m as ServerMessage
  if (m.type === 'auth' && typeof m.ok === 'boolean') return m as ServerMessage
  return null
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

export class Px4BridgeSource implements DroneSource {
  readonly name = 'PX4 (live, via bridge)'
  readonly url: string
  private ws: WebSocket | null = null
  private _latest: DroneState | null = null
  private _status: BridgeStatus = 'idle'
  private _px4Version: string | null = null
  private _geofence: GeofenceStatus | null = null
  private _returnAltM: number | null = null
  private _returnPathPoints = 0
  private _config: SimConfig | null = null
  private _ai = false
  private _route: BridgeRoute | null = null
  private _user: BridgeUser | null = null
  private readonly userListeners = new Set<(u: BridgeUser | null) => void>()
  /** A login form submission waiting for the bridge's answer. */
  private loginWait: { resolve: () => void; reject: (e: Error) => void } | null = null
  /** The saved session was sent and not answered yet. */
  private resuming = false
  private readonly routeListeners = new Set<(r: BridgeRoute | null) => void>()
  private readonly configListeners = new Set<(c: SimConfig | null) => void>()
  private readonly listeners = new Set<(s: DroneState) => void>()
  private readonly statusListeners = new Set<(s: BridgeStatus) => void>()
  private readonly noticeListeners = new Set<(message: string) => void>()
  private readonly pending = new Map<string, { resolve: (ack: { plan?: unknown }) => void; reject: (e: Error) => void; timer: number }>()
  private wanted = false
  private attempt = 0
  private retryTimer: number | undefined

  constructor(url = DEFAULT_BRIDGE_URL) {
    this.url = url
  }

  get latest() {
    return this._latest
  }

  get status() {
    return this._status
  }

  get px4Version() {
    return this._px4Version
  }

  /** Height PX4's Return mode climbs to, above home, as last set (null until known). */
  get returnAltM() {
    return this._returnAltM
  }

  /** Points in the return path loaded in PX4 (0: none, PX4 returns straight home). */
  get returnPathPoints() {
    return this._returnPathPoints
  }

  /** The bridge can plan routes described in words (it has an Anthropic API key). */
  get ai() {
    return this._ai
  }

  /** Who the app is logged in as (null until logged in). */
  get user() {
    return this._user
  }

  onUser(listener: (u: BridgeUser | null) => void) {
    this.userListeners.add(listener)
    return () => void this.userListeners.delete(listener)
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

  /** The route PX4 is flying (or last flew) as a mission, or null. */
  get route() {
    return this._route
  }

  onRoute(listener: (r: BridgeRoute | null) => void) {
    this.routeListeners.add(listener)
    return () => void this.routeListeners.delete(listener)
  }

  /** The sim settings the bridge has applied (null until it reports them). */
  get config() {
    return this._config
  }

  onConfig(listener: (c: SimConfig | null) => void) {
    this.configListeners.add(listener)
    return () => void this.configListeners.delete(listener)
  }

  /** PX4 geofence state reported by the bridge (City boundary + height ceiling). */
  get geofence() {
    return this._geofence
  }

  subscribe(listener: (s: DroneState) => void) {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  onStatus(listener: (s: BridgeStatus) => void) {
    this.statusListeners.add(listener)
    return () => void this.statusListeners.delete(listener)
  }

  /** Problems the bridge reports outside a command reply (e.g. keyboard flying refused). */
  onNotice(listener: (message: string) => void) {
    this.noticeListeners.add(listener)
    return () => void this.noticeListeners.delete(listener)
  }

  /** Keyboard flying: body-frame velocity, fire-and-forget (the bridge streams it to PX4). */
  sendVelocity(v: VelocityCommand) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'velocity', ...v }))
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
    this._latest = null
    this.setStatus('idle')
  }

  /** Sends a command to PX4; resolves when PX4 accepts it, rejects with PX4's reason otherwise. */
  async command(action: Px4Command, params: Px4CommandParams = {}): Promise<void> {
    await this.send(action, params, COMMAND_TIMEOUT_MS, `No reply to "${action}" from PX4`)
  }

  /**
   * Asks the bridge (Claude) to turn a route described in words into steps. Works without
   * PX4. Rejects with a message for the pilot (no API key, Claude declined, …).
   */
  async composeRoute(text: string, context: ComposeContext): Promise<ComposePlan> {
    const ack = await this.send('composeRoute', { text, context }, COMPOSE_TIMEOUT_MS, 'Claude took too long to answer')
    const plan = parseComposePlan(ack.plan)
    if (!plan) throw new Error("Claude's answer wasn't a route")
    return plan
  }

  private send(action: string, params: object, timeoutMs: number, timeoutMessage: string): Promise<{ plan?: unknown }> {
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
      if (event.code === AUTH_CLOSE_CODE && this.wanted) {
        // Logged out, or the session was ended on the bridge: reconnect now (to the login form).
        this.ws = null
        this.resuming = false
        this.failPending('Logged out')
        this.open()
        return
      }
      this.ws = null
      this.resuming = false
      this.failPending('Connection to the bridge was lost')
      this.loginWait?.reject(new Error('Connection to the bridge was lost'))
      this.loginWait = null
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
        this.setUser(user)
        this.loginWait?.resolve()
        this.loginWait = null
        if (this._status === 'login-needed' || this._status === 'connecting') this.setStatus('px4-offline') // until the status says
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
      this._px4Version = msg.px4Version
      this._geofence = msg.geofence ?? null
      this._returnAltM = msg.returnAltM ?? null
      this._returnPathPoints = msg.returnPathPoints ?? 0
      this._ai = msg.ai === true
      const route = parseBridgeRoute(msg.route)
      if (JSON.stringify(route) !== JSON.stringify(this._route)) {
        this._route = route
        for (const listener of this.routeListeners) listener(route)
      }
      const config = parseSimConfig(msg.config)
      if (JSON.stringify(config) !== JSON.stringify(this._config)) {
        this._config = config
        for (const listener of this.configListeners) listener(config)
      }
      this.setStatus(msg.px4Connected ? 'connected' : 'px4-offline')
    } else if (msg.type === 'state') {
      this._latest = msg.state
      if (this._status !== 'connected') this.setStatus('connected')
      for (const listener of this.listeners) listener(msg.state)
    } else if (msg.type === 'notice') {
      for (const listener of this.noticeListeners) listener(msg.message)
    } else if (msg.type === 'ack') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      window.clearTimeout(p.timer)
      if (msg.ok) p.resolve(msg)
      else p.reject(new Error(msg.error ?? 'Command refused'))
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
    for (const listener of this.userListeners) listener(user)
  }

  private setStatus(status: BridgeStatus) {
    if (status === this._status) return
    this._status = status
    for (const listener of this.statusListeners) listener(status)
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
