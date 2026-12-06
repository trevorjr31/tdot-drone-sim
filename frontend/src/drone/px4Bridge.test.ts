import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryStorage } from '../test/memoryStorage'
import { BridgeConnection, CommandError, parseServerMessage, SESSION_KEY, type BridgeStatus } from './px4Bridge'

const state = {
  timeMs: 1000,
  lat: 43.65255,
  lon: -79.3833,
  altAmslM: 92,
  relAltM: 0,
  headingDeg: 12,
  rollDeg: 0,
  pitchDeg: 0,
  groundSpeedMs: 0,
  climbRateMs: 0,
  battery: 1,
  armed: false,
  inAir: false,
  flightMode: 'Hold',
  home: { lat: 43.65255, lon: -79.3833, altAmslM: 92 },
}

describe('parseServerMessage', () => {
  it('accepts the bridge message types', () => {
    expect(parseServerMessage(JSON.stringify({ type: 'state', droneId: 1, state }))).toEqual({ type: 'state', droneId: 1, state })
    expect(parseServerMessage(JSON.stringify(statusMsg()))?.type).toBe('status')
    expect(parseServerMessage('{"type":"ack","id":"abc","ok":false,"error":"Arming denied"}')?.type).toBe('ack')
    expect(parseServerMessage('{"type":"notice","level":"error","message":"Take off first"}')?.type).toBe('notice')
    expect(parseServerMessage('{"type":"auth","ok":false,"error":"Wrong user name or password"}')?.type).toBe('auth')
  })

  it('rejects malformed or unknown messages instead of crashing the view', () => {
    expect(parseServerMessage('not json')).toBeNull()
    expect(parseServerMessage('{"type":"bogus"}')).toBeNull()
    expect(parseServerMessage(JSON.stringify({ type: 'state', state }))).toBeNull() // no droneId
    expect(parseServerMessage('{"type":"status","px4Connected":true}')).toBeNull() // the one-drone status
    expect(parseServerMessage('null')).toBeNull()
    expect(parseServerMessage(JSON.stringify({ type: 'state', droneId: 1, state: { ...state, lat: 'north' } }))).toBeNull()
    expect(parseServerMessage(JSON.stringify({ type: 'state', droneId: 1, state: { ...state, armed: undefined } }))).toBeNull()
  })

  it('rejects states with NaN or infinite numbers (PX4 sends NaN before a GPS fix)', () => {
    // JSON can't carry NaN, so the bridge would send null; make sure that's rejected too.
    expect(parseServerMessage(JSON.stringify({ type: 'state', droneId: 1, state: { ...state, lat: null } }))).toBeNull()
  })
})

/** Stands in for the browser's WebSocket: records what the app sends, lets a test answer. */
class FakeSocket {
  static OPEN = 1
  static last: FakeSocket
  readyState = 0
  sent: Record<string, unknown>[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  readonly url: string
  constructor(url: string) {
    this.url = url
    FakeSocket.last = this
  }
  send(text: string) {
    this.sent.push(JSON.parse(text))
  }
  close(code = 1000) {
    this.readyState = 3
    this.onclose?.({ code })
  }
  open() {
    this.readyState = FakeSocket.OPEN
    this.onopen?.()
  }
  reply(msg: object) {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }
}

const pilot = { name: 'ann', role: 'pilot', expiresAt: Date.now() + 86_400_000 }

/** A bridge status with these drones (by default: 1 and 2 up, 3 with PX4 not running). */
function statusMsg(drones: Record<string, unknown>[] = defaultDrones()) {
  return { type: 'status', drones, config: null, ai: false }
}

function defaultDrones(): Record<string, unknown>[] {
  return [1, 2, 3].map((id) => ({ id, name: `Drone ${id}`, px4Connected: id !== 3, px4Version: '1.16.2', controller: null }))
}

describe('Px4BridgeSource login', () => {
  let statuses: BridgeStatus[]
  let source: BridgeConnection
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage())
    vi.stubGlobal('WebSocket', FakeSocket)
    vi.stubGlobal('window', globalThis)
    source = new BridgeConnection('ws://test')
    statuses = []
    source.onStatus((s) => statuses.push(s))
  })
  afterEach(() => {
    source.disconnect()
    vi.unstubAllGlobals()
  })

  it('asks for a login, keeps the session token, and then takes the status', async () => {
    source.connect()
    FakeSocket.last.open()
    expect(source.status).toBe('login-needed')
    // Nothing but auth counts before logging in.
    FakeSocket.last.reply(statusMsg())
    expect(source.drones).toEqual([])

    const done = source.login('ann', 'password1')
    expect(FakeSocket.last.sent.at(-1)).toEqual({ type: 'login', username: 'ann', password: 'password1' })
    FakeSocket.last.reply({ type: 'auth', ok: true, user: pilot, token: 'tok-123' })
    await done
    expect(source.user?.name).toBe('ann')
    expect(localStorage.getItem(SESSION_KEY)).toBe('tok-123')
    expect(source.status).toBe('connected')
    FakeSocket.last.reply(statusMsg())
    expect(source.drones.map((d) => d.name)).toEqual(['Drone 1', 'Drone 2', 'Drone 3'])
  })

  it('gets the map keys only with a good login, and keeps them', async () => {
    const seen: unknown[] = []
    source.onMapKeys((k) => seen.push(k))
    source.connect()
    FakeSocket.last.open()
    expect(source.mapKeys).toBeNull()
    const keys = { cesiumIonToken: 'ion-tok', googleMapsApiKey: 'goog-key' }
    const done = source.login('ann', 'password1')
    FakeSocket.last.reply({ type: 'auth', ok: false, error: 'Wrong user name or password', mapKeys: keys })
    await expect(done).rejects.toThrow()
    expect(source.mapKeys).toBeNull()
    const again = source.login('ann', 'password1')
    FakeSocket.last.reply({ type: 'auth', ok: true, user: pilot, token: 'tok', mapKeys: keys })
    await again
    expect(source.mapKeys).toEqual(keys)
    // A later auth (a role change) doesn't swap the keys under the map.
    FakeSocket.last.reply({ type: 'auth', ok: true, user: { ...pilot, role: 'viewer' } })
    expect(source.mapKeys).toEqual(keys)
    expect(seen).toEqual([keys])
  })

  it('rejects a wrong password with the bridge\'s reason', async () => {
    source.connect()
    FakeSocket.last.open()
    const done = source.login('ann', 'nope')
    FakeSocket.last.reply({ type: 'auth', ok: false, error: 'Wrong user name or password' })
    await expect(done).rejects.toThrow('Wrong user name or password')
    expect(localStorage.getItem(SESSION_KEY)).toBeNull()
    expect(source.status).toBe('login-needed')
  })

  it('logs back in with a saved session, or asks again when it ran out', () => {
    localStorage.setItem(SESSION_KEY, 'tok-123')
    source.connect()
    FakeSocket.last.open()
    expect(FakeSocket.last.sent[0]).toEqual({ type: 'resume', token: 'tok-123' })
    expect(statuses).not.toContain('login-needed') // no login form flashing up
    FakeSocket.last.reply({ type: 'auth', ok: true, user: pilot })
    expect(source.user?.role).toBe('pilot')

    // The session ended on the bridge (users.py): it closes, the app reconnects, resuming fails.
    FakeSocket.last.close(4001)
    FakeSocket.last.open()
    FakeSocket.last.reply({ type: 'auth', ok: false, error: 'Your login has expired: log in again' })
    expect(source.user).toBeNull()
    expect(localStorage.getItem(SESSION_KEY)).toBeNull()
    expect(source.status).toBe('login-needed')
  })

  it('log out forgets the session and tells the bridge', () => {
    localStorage.setItem(SESSION_KEY, 'tok-123')
    source.connect()
    FakeSocket.last.open()
    FakeSocket.last.reply({ type: 'auth', ok: true, user: pilot })
    source.logout()
    expect(FakeSocket.last.sent.at(-1)).toEqual({ type: 'logout' })
    expect(localStorage.getItem(SESSION_KEY)).toBeNull()
    expect(source.user).toBeNull()
  })
})

describe('BridgeConnection drones', () => {
  let conn: BridgeConnection
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage())
    vi.stubGlobal('WebSocket', FakeSocket)
    vi.stubGlobal('window', globalThis)
    vi.stubGlobal('crypto', { randomUUID: () => 'cmd-1' })
    conn = new BridgeConnection('ws://test')
    conn.connect()
    FakeSocket.last.open()
    FakeSocket.last.reply({ type: 'auth', ok: true, user: pilot, token: 'tok' })
  })
  afterEach(() => {
    conn.disconnect()
    vi.unstubAllGlobals()
  })

  it("gives each drone its own status, state and controller", () => {
    const one = conn.drone(1)
    const three = conn.drone(3)
    const controllers: (string | null)[] = []
    one.onController((c) => controllers.push(c))
    FakeSocket.last.reply(statusMsg())
    expect(one.status).toBe('connected')
    expect(three.status).toBe('px4-offline')
    expect(one.known).toBe(true)

    const seen: number[] = []
    one.subscribe((s) => seen.push(s.lat))
    FakeSocket.last.reply({ type: 'state', droneId: 2, state: { ...state, lat: 1 } })
    FakeSocket.last.reply({ type: 'state', droneId: 1, state: { ...state, lat: 2 } })
    expect(seen).toEqual([2])
    expect(conn.drone(2).latest?.lat).toBe(1)

    const drones = defaultDrones()
    drones[0].controller = 'ann'
    FakeSocket.last.reply(statusMsg(drones))
    expect(one.controller).toBe('ann')
    expect(controllers).toEqual(['ann'])
  })

  it("sends a drone's commands and keyboard input with its id", () => {
    // Never answered: they fail when the test disconnects.
    conn.drone(2).command('takeoff', { altitudeM: 30 }).catch(() => {})
    expect(FakeSocket.last.sent.at(-1)).toEqual({ type: 'command', id: 'cmd-1', action: 'takeoff', droneId: 2, altitudeM: 30 })
    conn.drone(3).claim().catch(() => {})
    expect(FakeSocket.last.sent.at(-1)).toMatchObject({ action: 'claim', droneId: 3 })
    conn.drone(1).sendVelocity({ forwardMs: 5, rightMs: 0, downMs: 0, yawRateDegS: 0 })
    expect(FakeSocket.last.sent.at(-1)).toEqual({ type: 'velocity', droneId: 1, forwardMs: 5, rightMs: 0, downMs: 0, yawRateDegS: 0 })
  })

  it("reports a drone keeping clear of another, and a route waiting to start", () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const two = conn.drone(2)
    const traffic: unknown[] = []
    const routes: unknown[] = []
    two.onTraffic((t) => traffic.push(t))
    two.onRoute((r) => routes.push(r))
    const drones = defaultDrones()
    drones[1].traffic = { with: 3, action: 'climbing' }
    drones[1].route = { id: 'r1', current: 0, total: 4, state: 'waiting', startsInS: 30 }
    FakeSocket.last.reply(statusMsg(drones))
    expect(two.traffic).toEqual({ with: 3, action: 'climbing' })
    expect(two.route).toMatchObject({ state: 'waiting', startsAt: 1_030_000 })
    expect(two.nameOf(3)).toBe('Drone 3')
    // The next status, a second later, counts down: the same route (no new event).
    vi.spyOn(Date, 'now').mockReturnValue(1_001_000)
    drones[1].route = { id: 'r1', current: 0, total: 4, state: 'waiting', startsInS: 29 }
    drones[1].traffic = null
    FakeSocket.last.reply(statusMsg(drones))
    expect(routes).toHaveLength(1)
    expect(traffic).toEqual([{ with: 3, action: 'climbing' }, null])
  })

  it('a route refused for meeting another drone carries the details', async () => {
    const sent = conn.drone(1).command('flyRoute', { points: [], routeId: 'r' })
    FakeSocket.last.reply({
      type: 'ack',
      id: 'cmd-1',
      ok: false,
      error: 'That mission meets Drone 2 about 20 s in.',
      traffic: { droneId: 2, atS: 20, waitS: 30 },
    })
    const err = await sent.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CommandError)
    expect((err as CommandError).traffic).toEqual({ droneId: 2, atS: 20, waitS: 30 })
  })

  it('a notice goes to its drone', () => {
    const got: string[] = []
    conn.drone(1).onNotice((m) => got.push(`1:${m}`))
    conn.drone(2).onNotice((m) => got.push(`2:${m}`))
    FakeSocket.last.reply({ type: 'notice', level: 'error', droneId: 2, message: 'Take off first' })
    expect(got).toEqual(['2:Take off first'])
  })

  it("a drone's status follows the connection while it's down", () => {
    FakeSocket.last.reply(statusMsg())
    const statuses: BridgeStatus[] = []
    conn.drone(1).onStatus((s) => statuses.push(s))
    FakeSocket.last.close()
    expect(statuses.at(-1)).toBe('bridge-offline')
  })
})
