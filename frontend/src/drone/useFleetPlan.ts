import { useCallback, useEffect, useRef, useState } from 'react'
import type { BridgeConnection, MissionPartRoute, Roof } from './px4Bridge'
import type { ComposePlan, ComposeStep } from './routeCompose'
import { PART_LETTERS, type MultiPlan, type PlanSource, type RoutePlan, type Schedule, type ScheduleSpec } from './routeLibrary'
import type { MissionItem } from './routePlan'
import type { MissionGroup, StartResult } from './useDrone'

type BuiltPart = { points: MissionItem[]; batteryNeeded: number; roof: Roof | null; plan: RoutePlan }

/** What the fleet plan needs from each drone's useDrone. */
export type FleetSlot = {
  /** The pilot flying it, and whether that's this pilot. */
  controller: string | null
  mine: boolean
  fleet: {
    name: string
    applyComposed: (steps: ComposeStep[], text: string, summary: string) => Promise<boolean>
    claim: () => Promise<void>
    start: (opts?: { group?: MissionGroup; minWaitS?: number }) => Promise<StartResult>
    build: () => Promise<BuiltPart | { error: string }>
    loadPlan: (plan: RoutePlan, from: string, source?: PlanSource) => boolean
    planned: RoutePlan | null
    cancel: () => void
  }
}

/** How a drone's start went, or that it's being started. */
export type FleetResult = StartResult | { ok: null }

export type FleetPlanState = {
  /** Words for several drones (Claude), or a saved multi-drone mission. */
  kind: 'words' | 'mission'
  /** The saved mission's name (null for words). */
  name: string | null
  text: string
  summary: string
  /** The drone flying each part, in order (part A first). */
  droneIds: number[]
  /** A saved mission's start offsets, per part (seconds after the first). */
  offsets: number[]
  /** Start all: each drone's outcome so far. */
  results: Partial<Record<number, FleetResult>>
  /** Why Start all stopped before starting any (a part that couldn't be planned, a clash). */
  error: string | null
  starting: boolean
  /** Start all has run. */
  started: boolean
}

let groupSeq = 0
const newGroupId = () => `m${Date.now().toString(36)}${(groupSeq++).toString(36)}`

/**
 * A mission for several drones, each drone's part in its own planner (checked against the
 * buildings there): from words ("drone 1 to the CN Tower, drone 2 circles City Hall") or a
 * saved multi-drone mission. Start all takes control of the free drones, has the bridge
 * work out when each part must start so none meets another (or the drones already flying),
 * and starts them together as one mission in the history. Or schedule it, or save it.
 *
 * `onFleetPlan` goes to every useDrone; then `useFleetSlots` hands it the drones (by id - 1).
 */
export function useFleetPlan(connection: BridgeConnection | null) {
  const slotsRef = useRef<FleetSlot[]>([])
  const [plan, setPlan] = useState<FleetPlanState | null>(null)

  const onFleetPlan = useCallback((p: ComposePlan, text: string) => {
    const routes = p.routes.filter((r): r is { droneId: number; steps: ComposeStep[] } => r.droneId !== null && !!slotsRef.current[r.droneId - 1])
    routes.sort((a, b) => a.droneId - b.droneId)
    setPlan({
      kind: 'words',
      name: null,
      text,
      summary: p.summary,
      droneIds: routes.map((r) => r.droneId),
      offsets: routes.map(() => 0),
      results: {},
      error: null,
      starting: false,
      started: false,
    })
    for (const r of routes) void slotsRef.current[r.droneId - 1].fleet.applyComposed(r.steps, text, p.summary)
  }, [])

  /** A saved multi-drone mission: part i into drone droneIds[i]'s planner. Rejects with why not. */
  const loadMission = useCallback((mission: MultiPlan, name: string, droneIds: number[]) => {
    if (droneIds.length !== mission.parts.length) throw new Error('Choose a drone for each part')
    const slots = droneIds.map((id) => slotsRef.current[id - 1])
    if (slots.some((s) => !s)) throw new Error('Unknown drone')
    mission.parts.forEach((part, i) => {
      if (!slots[i].fleet.loadPlan(part.plan, `“${name}”, part ${PART_LETTERS[i]}`)) throw new Error('A drone is flying a mission: take over or wait for it first')
    })
    setPlan({
      kind: 'mission',
      name,
      text: mission.text ?? '',
      summary: '',
      droneIds,
      offsets: mission.parts.map((p) => p.offsetS),
      results: {},
      error: null,
      starting: false,
      started: false,
    })
  }, [])

  /** Every part built from where its drone is: all or none (with the first reason). */
  const buildAll = useCallback(async (ids: number[], offsets: number[]): Promise<MissionPartRoute[] | string> => {
    const parts: MissionPartRoute[] = []
    for (const [i, id] of ids.entries()) {
      const slot = slotsRef.current[id - 1]
      if (!slot) return `Part ${PART_LETTERS[i]}: unknown drone`
      const b = await slot.fleet.build()
      if ('error' in b) return `Part ${PART_LETTERS[i]} (${slot.fleet.name}): ${b.error}`
      parts.push({ droneId: id, points: b.points, batteryNeeded: b.batteryNeeded, roof: b.roof, offsetS: offsets[i] ?? 0 })
    }
    return parts
  }, [])

  /** The mission as planned now (each planner's plan, so changes made there count). */
  const currentMission = useCallback((p: FleetPlanState): MultiPlan | string => {
    const parts = p.droneIds.map((id) => slotsRef.current[id - 1]?.fleet.planned ?? null)
    const missing = parts.findIndex((x) => !x)
    if (missing >= 0) return `Part ${PART_LETTERS[missing]} has no mission planned`
    return {
      kind: 'multi',
      parts: parts.map((x, i) => {
        const { source: _source, ...plan } = x!
        void _source
        return { plan, offsetS: p.offsets[i] ?? 0 }
      }),
      text: p.text || null,
    }
  }, [])

  const startAll = useCallback(async () => {
    const p = plan
    if (!p) return
    const ids = p.droneIds
    const set = (id: number, r: FleetResult) => setPlan((prev) => prev && { ...prev, results: { ...prev.results, [id]: r } })
    const stop = (error: string) => setPlan((prev) => prev && { ...prev, starting: false, error })
    setPlan((prev) => prev && { ...prev, starting: true, results: {}, error: null })

    // One by one (taking control of the free drones): a lone part, or a drone that only flies home.
    const startPlain = async (id: number) => {
      const slot = slotsRef.current[id - 1]
      if (!slot) return
      set(id, { ok: null })
      if (!slot.mine) {
        try {
          await slot.fleet.claim()
        } catch (e) {
          set(id, { ok: false, error: e instanceof Error ? e.message : String(e) })
          return
        }
      }
      set(id, await slotsRef.current[id - 1].fleet.start())
    }
    // The parts with a mission to fly; the rest (only "come home") just go home.
    const routeIds = ids.filter((id) => slotsRef.current[id - 1]?.fleet.planned)
    const homeIds = ids.filter((id) => !routeIds.includes(id))
    if (routeIds.length < 2) {
      for (const id of ids) await startPlain(id)
      setPlan((prev) => prev && { ...prev, starting: false, started: true })
      return
    }

    // All or nothing: every drone free, every part planned, and a time for each part so none meets another.
    const taken = routeIds.map((id) => slotsRef.current[id - 1]).find((s) => s && !s.mine && s.controller)
    if (taken) return stop(`${taken.controller} is flying one of the drones: none started`)
    const parts = await buildAll(routeIds, routeIds.map((id) => p.offsets[ids.indexOf(id)] ?? 0))
    if (typeof parts === 'string') return stop(parts)
    let starts: number[]
    try {
      if (!connection) throw new Error('Not connected to the bridge')
      starts = await connection.checkMission(parts.map((x) => ({ droneId: x.droneId, points: x.points, offsetS: x.offsetS })))
    } catch (e) {
      return stop(e instanceof Error ? e.message : String(e))
    }
    for (const id of routeIds) {
      const slot = slotsRef.current[id - 1]
      if (slot && !slot.mine) {
        try {
          await slot.fleet.claim()
        } catch (e) {
          return stop(e instanceof Error ? e.message : String(e))
        }
      }
    }
    const group: Omit<MissionGroup, 'part'> = { id: newGroupId(), name: p.name, size: routeIds.length }
    // In order, each waiting its turn (and longer, if the drones flying now are in the way).
    for (const [i, id] of routeIds.entries()) {
      set(id, { ok: null })
      set(id, await slotsRef.current[id - 1].fleet.start({ group: { ...group, part: i }, minWaitS: starts[i] ?? 0 }))
    }
    for (const id of homeIds) await startPlain(id)
    setPlan((prev) => prev && { ...prev, starting: false, started: true })
  }, [plan, buildAll, connection])

  /** Schedule it: every part from where its drone is now, on the ground. Rejects with why not. */
  const scheduleAll = useCallback(
    async (name: string, spec: ScheduleSpec): Promise<Schedule> => {
      if (!plan) throw new Error('Nothing planned')
      if (!connection) throw new Error('Not connected to the bridge')
      const mission = currentMission(plan)
      if (typeof mission === 'string') throw new Error(mission)
      const parts = await buildAll(plan.droneIds, plan.offsets)
      if (typeof parts === 'string') throw new Error(parts)
      return connection.scheduleMission({ name, plan: mission, spec, parts })
    },
    [plan, connection, currentMission, buildAll],
  )

  /** The mission to save (each part's plan from its planner), or why not. */
  const mission = useCallback(() => (plan ? currentMission(plan) : 'Nothing planned'), [plan, currentMission])

  /** Drop the plan: every drone's planner too (before Start all). */
  const cancel = useCallback(() => {
    for (const id of plan?.droneIds ?? []) slotsRef.current[id - 1]?.fleet.cancel()
    setPlan(null)
  }, [plan?.droneIds])

  const close = useCallback(() => setPlan(null), [])

  return { plan, onFleetPlan, loadMission, startAll, scheduleAll, mission, cancel, close, slotsRef }
}

/** Gives the fleet plan the drones, after each render (they're made after it, with its onFleetPlan). */
export function useFleetSlots(fleetPlan: ReturnType<typeof useFleetPlan>, slots: FleetSlot[]) {
  const { slotsRef } = fleetPlan
  useEffect(() => {
    slotsRef.current = slots
  })
}
