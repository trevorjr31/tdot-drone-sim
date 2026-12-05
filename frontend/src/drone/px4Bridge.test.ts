import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryStorage } from '../test/memoryStorage'
import { parseServerMessage, Px4BridgeSource, SESSION_KEY, type BridgeStatus } from './px4Bridge'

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
    expect(parseServerMessage(JSON.stringify({ type: 'state', state }))).toEqual({ type: 'state', state })
    expect(parseServerMessage('{"type":"status","px4Connected":true,"px4Version":"1.16.2"}')?.type).toBe('status')
    expect(parseServerMessage('{"type":"ack","id":"abc","ok":false,"error":"Arming denied"}')?.type).toBe('ack')
    expect(parseServerMessage('{"type":"notice","level":"error","message":"Take off first"}')?.type).toBe('notice')
    expect(parseServerMessage('{"type":"auth","ok":false,"error":"Wrong user name or password"}')?.type).toBe('auth')
  })

  it('rejects malformed or unknown messages instead of crashing the view', () => {
    expect(parseServerMessage('not json')).toBeNull()
    expect(parseServerMessage('{"type":"bogus"}')).toBeNull()
    expect(parseServerMessage('null')).toBeNull()
    expect(parseServerMessage(JSON.stringify({ type: 'state', state: { ...state, lat: 'north' } }))).toBeNull()
    expect(parseServerMessage(JSON.stringify({ type: 'state', state: { ...state, armed: undefined } }))).toBeNull()
  })

  it('rejects states with NaN or infinite numbers (PX4 sends NaN before a GPS fix)', () => {
    // JSON can't carry NaN, so the bridge would send null; make sure that's rejected too.
    expect(parseServerMessage(JSON.stringify({ type: 'state', state: { ...state, lat: null } }))).toBeNull()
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

describe('Px4BridgeSource login', () => {
  let statuses: BridgeStatus[]
  let source: Px4BridgeSource
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage())
    vi.stubGlobal('WebSocket', FakeSocket)
    vi.stubGlobal('window', globalThis)
    source = new Px4BridgeSource('ws://test')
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
    FakeSocket.last.reply({ type: 'status', px4Connected: true, px4Version: '1.16.2' })
    expect(source.status).toBe('login-needed')

    const done = source.login('ann', 'password1')
    expect(FakeSocket.last.sent.at(-1)).toEqual({ type: 'login', username: 'ann', password: 'password1' })
    FakeSocket.last.reply({ type: 'auth', ok: true, user: pilot, token: 'tok-123' })
    await done
    expect(source.user?.name).toBe('ann')
    expect(localStorage.getItem(SESSION_KEY)).toBe('tok-123')
    FakeSocket.last.reply({ type: 'status', px4Connected: true, px4Version: '1.16.2' })
    expect(source.status).toBe('connected')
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
