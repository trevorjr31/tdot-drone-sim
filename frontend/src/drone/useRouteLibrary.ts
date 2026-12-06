import { useCallback, useEffect, useRef, useState } from 'react'
import type { BridgeConnection } from './px4Bridge'
import type { AnyPlan, HistoryRun, SavedRoute, Schedule } from './routeLibrary'

/** How often the lists refresh while the menu is open (missions finish, others save). */
const REFRESH_MS = 10_000
/** History entries per page. */
export const HISTORY_PAGE = 10

type Cursor = { startedAt: number; id: number }

/**
 * Saved missions, scheduled missions and the history, from the bridge: fetched when the
 * menu opens and every REFRESH_MS while it's open (another pilot may save one; missions
 * finish). The history comes a page at a time: Older steps back from the last entry shown,
 * Newer back up the pages already seen.
 */
export function useRouteLibrary(connection: BridgeConnection, open: boolean, connected: boolean) {
  const [saved, setSaved] = useState<SavedRoute[]>([])
  const [runs, setRuns] = useState<HistoryRun[]>([])
  const [schedules, setSchedules] = useState<Schedule[]>([])
  const [timeZone, setTimeZone] = useState('America/Toronto')
  const [error, setError] = useState<string | null>(null)
  // Where each page seen so far starts (null: the newest); the last one is shown.
  const [cursors, setCursors] = useState<(Cursor | null)[]>([null])
  const [more, setMore] = useState(false)
  const cursor = cursors[cursors.length - 1]
  // The page shown now, to drop a page's answer that comes back after turning the page.
  const cursorRef = useRef<Cursor | null>(cursor)
  useEffect(() => {
    cursorRef.current = cursor
  }, [cursor])

  const refresh = useCallback(async () => {
    try {
      const before = cursor ?? undefined
      const [t, h, sc] = await Promise.all([
        connection.savedRoutes(),
        connection.history({ limit: HISTORY_PAGE, before }),
        connection.schedules(),
      ])
      if (cursorRef.current !== (before ?? null)) return // the page changed meanwhile
      setSaved(t)
      setRuns(h.runs)
      setMore(h.more)
      setSchedules(sc.schedules)
      setTimeZone(sc.timeZone)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [connection, cursor])

  useEffect(() => {
    if (!open || !connected) return
    // Fetching from the bridge (an external system) when the menu opens or the page turns, then on a timer.
    const first = window.setTimeout(() => void refresh(), 0)
    const timer = window.setInterval(() => void refresh(), REFRESH_MS)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(timer)
    }
  }, [open, connected, refresh])

  const olderPage = useCallback(() => {
    const last = runs[runs.length - 1]
    if (!more || !last) return
    setCursors((c) => [...c, { startedAt: last.startedAt, id: last.id }])
  }, [runs, more])
  const newerPage = useCallback(() => setCursors((c) => (c.length > 1 ? c.slice(0, -1) : c)), [])
  const history = { page: cursors.length, more, olderPage, newerPage }

  /** Save a plan under a name; resolves with the saved route (rejects with the bridge's reason). */
  const save = useCallback(
    async (name: string, plan: AnyPlan, replace = false) => {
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

  return { saved, runs, history, schedules, timeZone, error, refresh, save, remove, pauseSchedule, runSchedule, removeSchedule }
}
