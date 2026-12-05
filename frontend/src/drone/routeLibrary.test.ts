import { describe, expect, it } from 'vitest'
import { describePlan, parsePlan, parseRuns, parseSavedRoutes } from './routeLibrary'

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
})
