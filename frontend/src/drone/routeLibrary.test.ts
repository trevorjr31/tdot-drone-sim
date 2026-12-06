import { describe, expect, it } from 'vitest'
import { describePlan, describeSpec, groupByDay, isMulti, parseAnyPlan, parsePlan, parseRuns, parseSavedRoutes, parseSchedules, runTags } from './routeLibrary'

const stop = (label: string, extra = {}) => ({ lat: 43.65, lon: -79.38, label, ...extra })

describe('route library', () => {
  it('describes a plan by the stops the pilot chose', () => {
    const plan = parsePlan({ kind: 'route', stops: [stop('Union'), stop('', { via: true }), stop('Osgoode Hall')], ending: 'land', altM: 40 })!
    expect(describePlan(plan)).toBe('Union → Osgoode Hall, then land')
    const long = parsePlan({ stops: ['A', 'B', 'C', 'D', 'E'].map((l) => stop(l)), ending: 'return' })!
    expect(describePlan(long)).toBe('A → B → … → E, then home')
    expect(describePlan(parsePlan({ kind: 'return', stops: [] })!)).toBe('Flew home')
  })

  it('reads the history and saved routes, skipping anything malformed', () => {
    const runs = parseRuns([
      { id: 1, droneId: 2, droneName: 'Drone 2', user: 'ann', kind: 'route', plan: { stops: [stop('Union')] }, startedAt: 1, endedAt: 2, result: 'done', note: null, distanceM: 300, batteryStart: 1, batteryEnd: 0.96 },
      { id: 2, droneId: 1, plan: { stops: 'x' }, startedAt: 1 },
      'junk',
    ])
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ droneName: 'Drone 2', result: 'done', distanceM: 300, plan: { ending: 'hover', altM: null } })
    expect(parseSavedRoutes([{ id: 3, name: 'Loop', plan: { stops: [stop('Union')] }, createdBy: 'ann' }, { id: 4 }])).toMatchObject([
      { id: 3, name: 'Loop', createdBy: 'ann' },
    ])
    expect(parsePlan({ stops: [{ lat: 'x', lon: 1, label: 'Bad' }] })).toBeNull()
  })

  it('reads skipped runs and schedules', () => {
    const [run] = parseRuns([
      { id: 5, droneId: 1, plan: { stops: [stop('Union')] }, startedAt: 1, result: 'skipped', note: 'not enough battery', scheduleName: 'Morning' },
    ])
    expect(run).toMatchObject({ result: 'skipped', note: 'not enough battery', scheduleName: 'Morning' })
    const schedules = parseSchedules([
      { id: 1, name: 'Morning', droneId: 2, plan: { stops: [stop('Union')] }, spec: { at: '09:00', days: [0, 1, 2, 3, 4] }, batteryNeeded: 0.4, nextAt: 5, enabled: true, createdBy: 'ann', lastResult: 'skipped', lastNote: 'x' },
      { id: 2, name: 'Bad spec', droneId: 2, plan: { stops: [stop('Union')] }, spec: { days: [1] } },
    ])
    expect(schedules).toHaveLength(1)
    expect(schedules[0]).toMatchObject({ name: 'Morning', batteryNeeded: 0.4, enabled: true, lastResult: 'skipped', lastAt: null })
  })

  it('tags history entries by how they came about and how they went', () => {
    const run = (extra: Record<string, unknown>, plan: Record<string, unknown> = {}) =>
      parseRuns([{ id: 1, droneId: 1, startedAt: 1, plan: { stops: [stop('Union')], ...plan }, ...extra }])[0]
    const labels = (r: ReturnType<typeof run>) => runTags(r).map((t) => t.label)
    expect(labels(run({ result: 'done' }))).toEqual([])
    expect(labels(run({ result: 'skipped', note: 'not enough battery', scheduleName: 'Morning' }))).toEqual(['Scheduled', 'Skipped'])
    expect(labels(run({ result: 'done', note: 'landed on the roof of City Hall (simulated)' }))).toEqual(['Roof landing'])
    expect(labels(run({ result: 'done' }, { source: { kind: 'saved', name: 'Loop' } }))).toEqual(['Flown again'])
    expect(runTags(run({}, { source: { kind: 'saved', name: 'Loop' } }))[0].title).toBe('Loaded from the saved mission “Loop”')
    expect(labels(run({ kind: 'return' }, { kind: 'return', stops: [] }))).toEqual(['Flight home'])
    expect(parsePlan({ stops: [stop('A')], source: { kind: 'elsewhere' } })).not.toHaveProperty('source')
  })

  it('groups the history by day', () => {
    const now = new Date(2026, 11, 5, 15, 0).getTime()
    const at = (d: number, h: number) => new Date(2026, 11, d, h, 0).getTime()
    const runs = parseRuns([at(5, 14), at(5, 9), at(4, 20), at(1, 8)].map((startedAt, i) => ({ id: i + 1, droneId: 1, startedAt, plan: { stops: [stop('A')] } })))
    const days = groupByDay(runs, now)
    expect(days.map((d) => [d.label, d.runs.map((r) => r.id)])).toEqual([
      ['Today', [1, 2]],
      ['Yesterday', [3]],
      [new Date(at(1, 8)).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }), [4]],
    ])
  })

  it('describes when a schedule flies', () => {
    expect(describeSpec({ at: '07:00', days: [0, 1, 2, 3, 4, 5, 6] })).toBe('Every day at 07:00')
    expect(describeSpec({ at: '08:30', days: [4, 0, 1, 2, 3] })).toBe('Weekdays at 08:30')
    expect(describeSpec({ at: '10:00', days: [5, 6] })).toBe('Weekends at 10:00')
    expect(describeSpec({ at: '18:00', days: [0, 2] })).toBe('Mon, Wed at 18:00')
    expect(describeSpec({ at: '09:30', date: '2026-12-24' })).toBe('Once, Dec 24 at 09:30')
  })

  it('reads and describes multi-drone missions', () => {
    const multi = parseAnyPlan({
      kind: 'multi',
      parts: [
        { plan: { kind: 'route', stops: [stop('Union')], ending: 'land' }, offsetS: 0 },
        { plan: { kind: 'route', stops: [stop('City Hall')], ending: 'return' }, offsetS: 30 },
      ],
      text: null,
    })!
    expect(isMulti(multi)).toBe(true)
    expect(describePlan(multi)).toBe('A: Union, then land · B: City Hall, then home')
    expect(isMulti(multi) && multi.parts[1].offsetS).toBe(30)
    // One part is not a multi-drone mission; nor is a part that isn't a plan.
    expect(parseAnyPlan({ kind: 'multi', parts: [{ plan: { stops: [stop('A')] } }] })).toBeNull()
    expect(parseAnyPlan({ kind: 'multi', parts: [{ plan: { stops: [stop('A')] } }, { plan: 'x' }] })).toBeNull()
    expect(parseSavedRoutes([{ id: 1, name: 'Pair', plan: multi, createdBy: 'ann' }])[0].plan).toEqual(multi)
  })

  it('reads a multi-drone mission in the history as one entry with its parts', () => {
    const part = (id: number, droneId: number, n: number) => ({
      id,
      droneId,
      droneName: `Drone ${droneId}`,
      plan: { stops: [stop('Union')] },
      startedAt: 1000 + n,
      result: 'done',
      group: { id: 'm1', name: 'Pair', size: 2, part: n },
    })
    const [run] = parseRuns([{ ...part(8, 2, 1), parts: [part(7, 1, 0), part(8, 2, 1)] }])
    expect(run.group).toEqual({ id: 'm1', name: 'Pair', size: 2, part: 1 })
    expect(run.parts?.map((p) => p.droneId)).toEqual([1, 2])
    expect(runTags(run)[0]).toMatchObject({ label: '2-drone mission', tone: 'info' })
    expect(parseRuns([{ ...part(9, 1, 0), group: { id: 3 } }])[0].group).toBeNull()
  })

  it('reads multi-drone schedules with a drone for each part', () => {
    const [s] = parseSchedules([
      {
        id: 4,
        name: 'Pair',
        droneId: 1,
        plan: { kind: 'multi', parts: [{ plan: { stops: [stop('A')] } }, { plan: { stops: [stop('B')] } }] },
        parts: [
          { droneId: 1, batteryNeeded: 0.3, offsetS: 0 },
          { droneId: 3, batteryNeeded: 0.4, offsetS: 20 },
        ],
        spec: { at: '09:00', days: [0] },
        batteryNeeded: 0.3,
        nextAt: 5,
        enabled: true,
        createdBy: 'ann',
      },
    ])
    expect(s.parts?.map((p) => p.droneId)).toEqual([1, 3])
    expect(isMulti(s.plan)).toBe(true)
  })
})
