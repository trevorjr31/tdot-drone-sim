import { describe, expect, it } from 'vitest'
import { crossingAltM, landingWarning, routeProblem, type RouteCheckInfo } from './useDrone'

// The route crosses a building that needs 99 m; the destination itself needs 20 m.
const check: Extract<RouteCheckInfo, { status: 'done' }> = {
  status: 'done',
  minSafeRelAltM: 99,
  highest: { name: 'Old City Hall', heightM: 91 },
  destMinSafeRelAltM: 20,
  destHighest: { name: 'Podium', heightM: 8 },
  legMinSafeM: [99],
  returnMinSafeM: 99,
  homePath: [{ lat: 43.65, lon: -79.38, label: 'Home' }],
  homeLegMinSafeM: [99],
  path: [{ lat: 43.65, lon: -79.38, label: 'Destination' }],
  detours: [],
  landingNear: null,
}

describe('routeProblem', () => {
  it('allows any end height that clears the destination (the autopilot picks the crossing height)', () => {
    expect(routeProblem(check, 40)).toBeNull()
    expect(routeProblem(check, 20)).toBeNull()
  })

  it('refuses an end height too low for the destination', () => {
    expect(routeProblem(check, 10)).toEqual({ kind: 'destination', needM: 20 })
  })

  it('refuses routes that need more than the ceiling', () => {
    expect(routeProblem({ ...check, minSafeRelAltM: 140 }, 120)?.kind).toBe('ceiling')
  })

  it('refuses landing near a building, only when the route ends by landing', () => {
    const near = { ...check, landingNear: { name: 'Podium', heightM: 8, distanceM: 6 } }
    expect(routeProblem(near, 40, 120, 'land')).toEqual({ kind: 'landing', needM: 10 })
    expect(routeProblem(near, 40, 120, 'hover')).toBeNull()
    expect(routeProblem(near, 40, 120, 'return')).toBeNull()
    expect(routeProblem(check, 40, 120, 'land')).toBeNull()
    expect(landingWarning(near.landingNear)).toBe('It can’t land there: Podium is only 6 m away. Choose a landing spot at least 10 m from any building.')
    expect(landingWarning({ ...near.landingNear, distanceM: 0 })).toMatch(/on the building/)
  })
})

describe('crossingAltM', () => {
  it('climbs above the chosen height when buildings on the way need it', () => {
    expect(crossingAltM(40, null, 99)).toBe(99)
  })

  it('from the air, never descends before arriving', () => {
    expect(crossingAltM(40, 105, 99)).toBe(105)
  })

  it('uses the chosen height when it already clears everything', () => {
    expect(crossingAltM(60, 30, 20)).toBe(60)
  })
})
