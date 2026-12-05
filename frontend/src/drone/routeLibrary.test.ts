import { describe, expect, it } from 'vitest'
import { describePlan, describeSpec, parsePlan, parseRuns, parseSavedRoutes, parseSchedules } from './routeLibrary'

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

  it('describes when a schedule flies', () => {
    expect(describeSpec({ at: '07:00', days: [0, 1, 2, 3, 4, 5, 6] })).toBe('Every day at 07:00')
    expect(describeSpec({ at: '08:30', days: [4, 0, 1, 2, 3] })).toBe('Weekdays at 08:30')
    expect(describeSpec({ at: '10:00', days: [5, 6] })).toBe('Weekends at 10:00')
    expect(describeSpec({ at: '18:00', days: [0, 2] })).toBe('Mon, Wed at 18:00')
    expect(describeSpec({ at: '09:30', date: '2026-12-24' })).toBe('Once, Dec 24 at 09:30')
  })
})
