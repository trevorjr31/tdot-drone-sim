import { useCallback, useEffect, useState } from 'react'
import type { BridgeConnection } from './px4Bridge'
import type { HistoryRun, RoutePlan, SavedRoute, Schedule } from './routeLibrary'

/** How often the lists refresh while the card is open (routes finish, others save). */
const REFRESH_MS = 10_000

/**
 * Saved routes, scheduled routes and the route history, from the bridge: fetched when the
 * card opens and every REFRESH_MS while it's open (another pilot may save one; routes finish).
 */
export function useRouteLibrary(connection: BridgeConnection, open: boolean, connected: boolean) {
  const [saved, setSaved] = useState<SavedRoute[]>([])
  const [runs, setRuns] = useState<HistoryRun[]>([])
  const [schedules, setSchedules] = useState<Schedule[]>([])
  const [timeZone, setTimeZone] = useState('America/Toronto')
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [t, h, sc] = await Promise.all([connection.savedRoutes(), connection.history(), connection.schedules()])
      setSaved(t)
      setRuns(h)
      setSchedules(sc.schedules)
      setTimeZone(sc.timeZone)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [connection])

  useEffect(() => {
    if (!open || !connected) return
    // Fetching from the bridge (an external system) when the card opens, then on a timer.
    const first = window.setTimeout(() => void refresh(), 0)
    const timer = window.setInterval(() => void refresh(), REFRESH_MS)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(timer)
    }
  }, [open, connected, refresh])

  /** Save a plan under a name; resolves with the saved route (rejects with the bridge's reason). */
  const save = useCallback(
    async (name: string, plan: RoutePlan, replace = false) => {
      const t = await connection.saveRoute(name, plan, replace)
      await refresh()
      return t
    },
    [connection, refresh],
  )

  const remove = useCallback(
    async (id: number) => {
      await connection.deleteSavedRoute(id)
      await refresh()
    },
    [connection, refresh],
  )

  const pauseSchedule = useCallback(
    async (id: number, paused: boolean) => {
      await connection.pauseSchedule(id, paused)
      await refresh()
    },
    [connection, refresh],
  )

  const runSchedule = useCallback(
    async (id: number) => {
      const r = await connection.runSchedule(id)
      await refresh()
      return r
    },
    [connection, refresh],
  )

  const removeSchedule = useCallback(
    async (id: number) => {
      await connection.deleteSchedule(id)
      await refresh()
    },
    [connection, refresh],
  )

  return { saved, runs, schedules, timeZone, error, refresh, save, remove, pauseSchedule, runSchedule, removeSchedule }
}
