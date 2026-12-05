/**
 * Route history and saved routes (templates), kept by the bridge (sim/bridge/store.py).
 *
 * Both hold a route's plan, not PX4's mission points: the stops as the planner had them
 * (labels, hovers, circles), how it ends, the height and the words it was described in.
 * Flying one again loads the plan into a drone's planner, which plans it afresh from where
 * that drone is (the mission depends on the start: its take-off, each leg's height over
 * the buildings). The bridge checks plans the same way (sim/bridge/plans.py).
 */
import type { FlyToTarget } from './droneView'
import type { RouteEnding } from './routePlan'

export type RoutePlan = {
  /** A planned route, or the Return button's flight home (history only). */
  kind: 'route' | 'return'
  stops: FlyToTarget[]
  ending: RouteEnding
  /** The height it was planned at, metres above home (null: not known). */
  altM: number | null
  /** The words it was described in, if it was. */
  text: string | null
}

/** A route as it was flown. */
export type HistoryRun = {
  id: number
  droneId: number
  droneName: string
  user: string
  kind: 'route' | 'return'
  plan: RoutePlan
  /** ms since the epoch */
  startedAt: number
  endedAt: number | null
  /** null: still flying. */
  result: 'done' | 'stopped' | 'interrupted' | null
  /** Why it stopped ("landed by the pilot", "keyboard flying took over", …). */
  note: string | null
  distanceM: number
  batteryStart: number | null
  batteryEnd: number | null
}

/** A named plan, to fly again on any drone. */
export type SavedRoute = { id: number; name: string; plan: RoutePlan; createdBy: string; createdAt: number; updatedAt: number }

const ENDINGS: readonly RouteEnding[] = ['hover', 'land', 'return']

export function parsePlan(raw: unknown): RoutePlan | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (!Array.isArray(o.stops)) return null
  const stops: FlyToTarget[] = []
  for (const s of o.stops) {
    if (!s || typeof s !== 'object') return null
    const t = s as Record<string, unknown>
    if (typeof t.lat !== 'number' || typeof t.lon !== 'number' || typeof t.label !== 'string') return null
    stops.push(t as unknown as FlyToTarget)
  }
  return {
    kind: o.kind === 'return' ? 'return' : 'route',
    stops,
    ending: ENDINGS.includes(o.ending as RouteEnding) ? (o.ending as RouteEnding) : 'hover',
    altM: typeof o.altM === 'number' ? o.altM : null,
    text: typeof o.text === 'string' ? o.text : null,
  }
}

const RESULTS = ['done', 'stopped', 'interrupted'] as const

export function parseRuns(raw: unknown): HistoryRun[] {
  if (!Array.isArray(raw)) return []
  const out: HistoryRun[] = []
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue
    const o = r as Record<string, unknown>
    const plan = parsePlan(o.plan)
    if (!plan || typeof o.id !== 'number' || typeof o.droneId !== 'number' || typeof o.startedAt !== 'number') continue
    out.push({
      id: o.id,
      droneId: o.droneId,
      droneName: typeof o.droneName === 'string' ? o.droneName : `Drone ${o.droneId}`,
      user: typeof o.user === 'string' ? o.user : '',
      kind: o.kind === 'return' ? 'return' : 'route',
      plan,
      startedAt: o.startedAt,
      endedAt: typeof o.endedAt === 'number' ? o.endedAt : null,
      result: (RESULTS as readonly unknown[]).includes(o.result) ? (o.result as HistoryRun['result']) : null,
      note: typeof o.note === 'string' ? o.note : null,
      distanceM: typeof o.distanceM === 'number' ? o.distanceM : 0,
      batteryStart: typeof o.batteryStart === 'number' ? o.batteryStart : null,
      batteryEnd: typeof o.batteryEnd === 'number' ? o.batteryEnd : null,
    })
  }
  return out
}

export function parseSavedRoute(raw: unknown): SavedRoute | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const plan = parsePlan(o.plan)
  return plan && typeof o.id === 'number' && typeof o.name === 'string'
    ? {
        id: o.id,
        name: o.name,
        plan,
        createdBy: typeof o.createdBy === 'string' ? o.createdBy : '',
        createdAt: typeof o.createdAt === 'number' ? o.createdAt : 0,
        updatedAt: typeof o.updatedAt === 'number' ? o.updatedAt : 0,
      }
    : null
}

export function parseSavedRoutes(raw: unknown): SavedRoute[] {
  return Array.isArray(raw) ? raw.map(parseSavedRoute).filter((t): t is SavedRoute => t !== null) : []
}

/** The stops the pilot chose (not detour or circle points). */
export function chosenStops(plan: RoutePlan): FlyToTarget[] {
  return plan.stops.filter((s) => !s.via && !s.circle)
}

/** "Union → Osgoode Hall (2 stops)", or what the words said. */
export function describePlan(plan: RoutePlan): string {
  if (plan.kind === 'return') return 'Flew home'
  const stops = chosenStops(plan)
  if (!stops.length) return 'No stops'
  const names = stops.map((s) => s.label)
  const shown = names.length > 3 ? `${names.slice(0, 2).join(' → ')} → … → ${names[names.length - 1]}` : names.join(' → ')
  const end = plan.ending === 'land' ? ', then land' : plan.ending === 'return' ? ', then home' : ''
  return `${shown}${end}`
}
