import { useCallback, useEffect, useState } from 'react'
import type { BridgeConnection } from './px4Bridge'
import type { HistoryRun, RoutePlan, SavedRoute } from './routeLibrary'

/** How often the lists refresh while the card is open (routes finish, others save). */
const REFRESH_MS = 10_000

/**
 * Saved routes and the route history, from the bridge: fetched when the card opens and
 * every REFRESH_MS while it's open (another pilot may save one; routes finish).
 */
export function useRouteLibrary(connection: BridgeConnection, open: boolean, connected: boolean) {
  const [saved, setSaved] = useState<SavedRoute[]>([])
  const [runs, setRuns] = useState<HistoryRun[]>([])
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [t, h] = await Promise.all([connection.savedRoutes(), connection.history()])
      setSaved(t)
      setRuns(h)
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

  return { saved, runs, error, refresh, save, remove }
}
