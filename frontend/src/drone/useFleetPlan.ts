import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComposePlan, ComposeStep } from './routeCompose'
import type { StartResult } from './useDrone'

/** What the fleet plan needs from each drone's useDrone. */
export type FleetSlot = {
  /** The pilot flying it, and whether that's this pilot. */
  controller: string | null
  mine: boolean
  fleet: {
    applyComposed: (steps: ComposeStep[], text: string, summary: string) => Promise<boolean>
    claim: () => Promise<void>
    start: () => Promise<StartResult>
    cancel: () => void
  }
}

/** How a drone's start went, or that it's being started. */
export type FleetResult = StartResult | { ok: null }

export type FleetPlanState = {
  text: string
  summary: string
  /** The drones the words named, in order. */
  droneIds: number[]
  /** Start all: each drone's outcome so far. */
  results: Partial<Record<number, FleetResult>>
  starting: boolean
  /** Start all has run. */
  started: boolean
}

/**
 * A route described in words for several drones ("drone 1 to the CN Tower, drone 2 circles
 * City Hall"): each drone's part goes into its own planner (checked against the buildings
 * there), and Start all takes control of the free ones and starts them one after another.
 * The bridge checks each against the routes already started; one that would meet another
 * waits the time the bridge suggests, so they never meet.
 *
 * `onFleetPlan` goes to every useDrone; then `useFleetSlots` hands it the drones (by id - 1).
 */
export function useFleetPlan() {
  const slotsRef = useRef<FleetSlot[]>([])
  const [plan, setPlan] = useState<FleetPlanState | null>(null)

  const onFleetPlan = useCallback((p: ComposePlan, text: string) => {
    const routes = p.routes.filter((r): r is { droneId: number; steps: ComposeStep[] } => r.droneId !== null && !!slotsRef.current[r.droneId - 1])
    routes.sort((a, b) => a.droneId - b.droneId)
    setPlan({ text, summary: p.summary, droneIds: routes.map((r) => r.droneId), results: {}, starting: false, started: false })
    for (const r of routes) void slotsRef.current[r.droneId - 1].fleet.applyComposed(r.steps, text, p.summary)
  }, [])

  const startAll = useCallback(async () => {
    const ids = plan?.droneIds ?? []
    const set = (id: number, r: FleetResult) => setPlan((prev) => prev && { ...prev, results: { ...prev.results, [id]: r } })
    setPlan((prev) => prev && { ...prev, starting: true, results: {} })
    // One after another: each is checked against the ones already started (and waits for them if it must).
    for (const id of ids) {
      const slot = slotsRef.current[id - 1]
      if (!slot) continue
      set(id, { ok: null })
      if (!slot.mine) {
        if (slot.controller) {
          set(id, { ok: false, error: `${slot.controller} is flying it` })
          continue
        }
        try {
          await slot.fleet.claim()
        } catch (e) {
          set(id, { ok: false, error: e instanceof Error ? e.message : String(e) })
          continue
        }
      }
      set(id, await slotsRef.current[id - 1].fleet.start())
    }
    setPlan((prev) => prev && { ...prev, starting: false, started: true })
  }, [plan?.droneIds])

  /** Drop the plan: every drone's planner too (before Start all). */
  const cancel = useCallback(() => {
    for (const id of plan?.droneIds ?? []) slotsRef.current[id - 1]?.fleet.cancel()
    setPlan(null)
  }, [plan?.droneIds])

  const close = useCallback(() => setPlan(null), [])

  return { plan, onFleetPlan, startAll, cancel, close, slotsRef }
}

/** Gives the fleet plan the drones, after each render (they're made after it, with its onFleetPlan). */
export function useFleetSlots(fleetPlan: ReturnType<typeof useFleetPlan>, slots: FleetSlot[]) {
  const { slotsRef } = fleetPlan
  useEffect(() => {
    slotsRef.current = slots
  })
}
