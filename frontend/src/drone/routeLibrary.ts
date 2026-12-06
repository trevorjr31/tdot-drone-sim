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
  /** Flown again: loaded from a saved mission (its name) or from the history. */
  source?: PlanSource
}

export type PlanSource = { kind: 'saved' | 'history'; name: string | null }

/** One drone's part of a multi-drone mission: its plan, and how long after the start it sets off. */
export type MissionPart = { plan: RoutePlan; offsetS: number }

/**
 * A multi-drone mission (saved or scheduled): 2 or 3 parts, one per drone. Which drone flies
 * which part is chosen when it's flown or scheduled.
 */
export type MultiPlan = { kind: 'multi'; parts: MissionPart[]; text: string | null }

/** What a saved mission or a schedule holds. */
export type AnyPlan = RoutePlan | MultiPlan

export const PART_LETTERS = ['A', 'B', 'C']

export function isMulti(plan: AnyPlan): plan is MultiPlan {
  return plan.kind === 'multi'
}

export function parseAnyPlan(raw: unknown): AnyPlan | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o.kind !== 'multi') return parsePlan(raw)
  if (!Array.isArray(o.parts) || o.parts.length < 2) return null
  const parts: MissionPart[] = []
  for (const p of o.parts) {
    const plan = p && typeof p === 'object' ? parsePlan((p as Record<string, unknown>).plan) : null
    if (!plan) return null
    const offset = (p as Record<string, unknown>).offsetS
    parts.push({ plan, offsetS: typeof offset === 'number' ? offset : 0 })
  }
  return { kind: 'multi', parts, text: typeof o.text === 'string' ? o.text : null }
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
  /** null: still flying. skipped: a scheduled route that couldn't start (`note` says why). */
  result: 'done' | 'stopped' | 'interrupted' | 'skipped' | null
  /** Why it stopped or was skipped ("landed by the pilot", "not enough battery (35%, it needs 40%)", …). */
  note: string | null
  distanceM: number
  batteryStart: number | null
  batteryEnd: number | null
  /** The schedule that started (or skipped) it, if one did. */
  scheduleName: string | null
  /** Part of a multi-drone mission: which. */
  group: { id: string; name: string | null; size: number; part: number } | null
  /** A multi-drone mission's entry: every part's run (this one included), by part. */
  parts?: HistoryRun[]
}

/** A named plan, to fly again on any drone (or drones, for a multi-drone mission). */
export type SavedRoute = { id: number; name: string; plan: AnyPlan; createdBy: string; createdAt: number; updatedAt: number }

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
    ...parseSource(o.source),
  }
}

function parseSource(raw: unknown): { source?: PlanSource } {
  if (!raw || typeof raw !== 'object') return {}
  const o = raw as Record<string, unknown>
  if (o.kind !== 'saved' && o.kind !== 'history') return {}
  return { source: { kind: o.kind, name: typeof o.name === 'string' ? o.name : null } }
}

const RESULTS = ['done', 'stopped', 'interrupted', 'skipped'] as const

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
      scheduleName: typeof o.scheduleName === 'string' ? o.scheduleName : null,
      group: parseGroup(o.group),
      ...(Array.isArray(o.parts) ? { parts: parseRuns(o.parts) } : {}),
    })
  }
  return out
}

function parseGroup(raw: unknown): HistoryRun['group'] {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (typeof o.id !== 'string' || typeof o.size !== 'number' || typeof o.part !== 'number') return null
  return { id: o.id, name: typeof o.name === 'string' ? o.name : null, size: o.size, part: o.part }
}

export function parseSavedRoute(raw: unknown): SavedRoute | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const plan = parseAnyPlan(o.plan)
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

/** "Union → Osgoode Hall (2 stops)", or what the words said; a mission's parts, one by one. */
export function describePlan(plan: AnyPlan): string {
  if (isMulti(plan)) return plan.parts.map((p, i) => `${PART_LETTERS[i]}: ${describePlan(p.plan)}`).join(' · ')
  if (plan.kind === 'return') return 'Flew home'
  const stops = chosenStops(plan)
  if (!stops.length) return 'No stops'
  const names = stops.map((s) => s.label)
  const shown = names.length > 3 ? `${names.slice(0, 2).join(' → ')} → … → ${names[names.length - 1]}` : names.join(' → ')
  const end = plan.ending === 'land' ? ', then land' : plan.ending === 'return' ? ', then home' : ''
  return `${shown}${end}`
}

/**
 * When a scheduled route flies, in the bridge's time zone (Toronto): once on a date, or on
 * chosen days of the week (0 is Monday). See sim/bridge/schedule.py.
 */
export type ScheduleSpec = { at: string; date: string } | { at: string; days: number[] }

/** A route flown at set times by the bridge, from where the drone was when it was scheduled. */
export type Schedule = {
  id: number
  name: string
  droneId: number
  plan: AnyPlan
  /** A multi-drone mission's parts: the drone for each, its battery and its start after the first. */
  parts: { droneId: number; batteryNeeded: number; offsetS: number }[] | null
  spec: ScheduleSpec
  /** Battery the drone needs to start (0–1): the route, the way home and the reserve. */
  batteryNeeded: number
  /** ms since the epoch; null when a one-off has run. */
  nextAt: number | null
  enabled: boolean
  createdBy: string
  lastAt: number | null
  /** started or skipped (lastNote says why). */
  lastResult: 'started' | 'skipped' | null
  lastNote: string | null
}

function parseSpec(raw: unknown): ScheduleSpec | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (typeof o.at !== 'string') return null
  if (typeof o.date === 'string') return { at: o.at, date: o.date }
  if (Array.isArray(o.days) && o.days.every((d) => typeof d === 'number')) return { at: o.at, days: o.days as number[] }
  return null
}

export function parseSchedule(raw: unknown): Schedule | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const plan = parseAnyPlan(o.plan)
  const spec = parseSpec(o.spec)
  if (!plan || !spec || typeof o.id !== 'number' || typeof o.droneId !== 'number' || typeof o.name !== 'string') return null
  return {
    id: o.id,
    name: o.name,
    droneId: o.droneId,
    plan,
    parts: Array.isArray(o.parts)
      ? o.parts
          .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object' && typeof (p as Record<string, unknown>).droneId === 'number')
          .map((p) => ({
            droneId: p.droneId as number,
            batteryNeeded: typeof p.batteryNeeded === 'number' ? p.batteryNeeded : 0,
            offsetS: typeof p.offsetS === 'number' ? p.offsetS : 0,
          }))
      : null,
    spec,
    batteryNeeded: typeof o.batteryNeeded === 'number' ? o.batteryNeeded : 0,
    nextAt: typeof o.nextAt === 'number' ? o.nextAt : null,
    enabled: o.enabled === true,
    createdBy: typeof o.createdBy === 'string' ? o.createdBy : '',
    lastAt: typeof o.lastAt === 'number' ? o.lastAt : null,
    lastResult: o.lastResult === 'started' || o.lastResult === 'skipped' ? o.lastResult : null,
    lastNote: typeof o.lastNote === 'string' ? o.lastNote : null,
  }
}

export function parseSchedules(raw: unknown): Schedule[] {
  return Array.isArray(raw) ? raw.map(parseSchedule).filter((t): t is Schedule => t !== null) : []
}

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

/** "Every day at 07:00", "Weekdays at 08:30", "Mon, Wed at 18:00", "Once, Dec 24 at 09:30". */
export function describeSpec(spec: ScheduleSpec): string {
  if ('date' in spec) {
    const [y, m, d] = spec.date.split('-').map(Number)
    const day = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' })
    return `Once, ${day} at ${spec.at}`
  }
  const days = [...spec.days].sort()
  const when =
    days.length === 7
      ? 'Every day'
      : days.join() === '0,1,2,3,4'
        ? 'Weekdays'
        : days.join() === '5,6'
          ? 'Weekends'
          : days.map((d) => DAY_NAMES[d]).join(', ')
  return `${when} at ${spec.at}`
}

/** A label on a history entry: how it came about, or how it went. */
export type RunTag = { label: string; title: string; tone: 'info' | 'good' | 'bad' }

/** The labels a history entry shows: scheduled, skipped, roof landing, flown again, flight home. */
export function runTags(r: HistoryRun): RunTag[] {
  const tags: RunTag[] = []
  if (r.parts) tags.push({ label: `${r.parts.length}-drone mission`, title: `A multi-drone mission: ${r.parts.map((p) => p.droneName).join(', ')}`, tone: 'info' })
  if (r.kind === 'return') tags.push({ label: 'Flight home', title: 'The Return button: home round any tall buildings', tone: 'info' })
  if (r.scheduleName) tags.push({ label: 'Scheduled', title: `Started by the schedule “${r.scheduleName}”`, tone: 'info' })
  if (r.result === 'skipped') tags.push({ label: 'Skipped', title: r.note ?? 'It couldn’t start', tone: 'bad' })
  if (r.result === 'done' && r.note?.startsWith('landed on the roof')) tags.push({ label: 'Roof landing', title: r.note, tone: 'good' })
  const src = r.plan.source
  if (src) {
    const from = src.kind === 'saved' ? `the saved mission${src.name ? ` “${src.name}”` : ''}` : 'the history'
    tags.push({ label: 'Flown again', title: `Loaded from ${from}`, tone: 'info' })
  }
  return tags
}

/** Runs grouped by the day they started (local time): "Today", "Yesterday", then "Sat, Dec 5". */
export function groupByDay(runs: HistoryRun[], now = Date.now()): { key: string; label: string; runs: HistoryRun[] }[] {
  const dayKey = (t: number) => {
    const d = new Date(t)
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
  }
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)
  const today = dayKey(now)
  const yday = dayKey(yesterday.getTime())
  const thisYear = new Date(now).getFullYear()
  const groups: { key: string; label: string; runs: HistoryRun[] }[] = []
  for (const r of runs) {
    const key = dayKey(r.startedAt)
    let g = groups[groups.length - 1]
    if (!g || g.key !== key) {
      const d = new Date(r.startedAt)
      const label =
        key === today
          ? 'Today'
          : key === yday
            ? 'Yesterday'
            : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', ...(d.getFullYear() === thisYear ? {} : { year: 'numeric' }) })
      g = { key, label, runs: [] }
      groups.push(g)
    }
    g.runs.push(r)
  }
  return groups
}
