import { describe, expect, it } from 'vitest'
import { CLICK_CLOSE_M, CLICK_FAR_M, clickDetail } from './buildingPicking'

describe('what a map click shows, by zoom', () => {
  it('nothing when chasing a drone up close', () => {
    expect(clickDetail(30)).toBe('none')
    expect(clickDetail(CLICK_CLOSE_M - 1)).toBe('none')
  })
  it('the address at mid zoom', () => {
    expect(clickDetail(CLICK_CLOSE_M)).toBe('address')
    expect(clickDetail(500)).toBe('address')
    expect(clickDetail(CLICK_FAR_M)).toBe('address')
  })
  it('the neighbourhood far out', () => {
    expect(clickDetail(CLICK_FAR_M + 1)).toBe('neighbourhood')
    expect(clickDetail(20_000)).toBe('neighbourhood')
  })
})
