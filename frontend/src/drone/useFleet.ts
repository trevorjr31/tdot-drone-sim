import { useCallback, useEffect, useMemo, useState } from 'react'
import type { MapKeys } from '../config'
import { BridgeConnection, type BridgeStatus, type BridgeUser, type DroneHome, type DroneInfo } from './px4Bridge'

/** The app has a drone slot (useDrone) for each of drones 1 to MAX_DRONES. */
export const MAX_DRONES = 3

const SELECTED_KEY = 'tdot.drone'

/**
 * The bridge connection shared by all the drones: logging in, which drones the bridge has,
 * and which one is being viewed (remembered in this browser).
 */
export function useFleet() {
  const [connection] = useState(() => new BridgeConnection())
  const links = useMemo(() => Array.from({ length: MAX_DRONES }, (_, i) => connection.drone(i + 1)), [connection])
  const [status, setStatus] = useState<BridgeStatus>(connection.status)
  const [user, setUser] = useState<BridgeUser | null>(connection.user)
  const [mapKeys, setMapKeys] = useState<MapKeys | null>(connection.mapKeys)
  const [known, setKnown] = useState<DroneInfo[]>(connection.drones)
  const [selected, setSelected] = useState(loadSelected)

  useEffect(() => connection.onStatus(setStatus), [connection])
  useEffect(() => connection.onUser(setUser), [connection])
  useEffect(() => connection.onMapKeys(setMapKeys), [connection])
  useEffect(() => connection.onDrones(setKnown), [connection])
  // Connect (and keep reconnecting) for as long as the app is open.
  useEffect(() => {
    connection.connect()
    return () => connection.disconnect()
  }, [connection])

  const all = useMemo(() => known.filter((d) => d.id >= 1 && d.id <= MAX_DRONES), [known])
  // The drones that are on: the rest are hidden (turned on again with "Add a drone").
  const drones = useMemo(() => all.filter((d) => d.enabled), [all])
  // Viewing a drone the bridge doesn't have (or that's off): view its first one.
  const selectedId = drones.length && !drones.some((d) => d.id === selected) ? drones[0].id : selected

  const select = useCallback((id: number) => {
    setSelected(id)
    try {
      localStorage.setItem(SELECTED_KEY, String(id))
    } catch {
      // blocked storage: not remembered
    }
  }, [])

  return {
    connection,
    /** One link per drone slot, drone 1 first. */
    links,
    /** The drones that are on (empty until the bridge's first status). */
    drones,
    /** Every drone the bridge has, on or off. */
    all,
    /** Turn a drone on (a simulated one) or off. */
    setEnabled: (id: number, on: boolean, home?: DroneHome) => connection.setDroneEnabled(id, on, 'simulation', home),
    selectedId,
    select,
    /** Logging in to the bridge (the login screen and Settings → Account). */
    auth: {
      status,
      user,
      /** The map's keys: null until the first login (the map isn't drawn before then). */
      mapKeys,
      login: (name: string, password: string) => connection.login(name, password),
      logout: () => connection.logout(),
    },
  }
}

function loadSelected(): number {
  try {
    const id = Number(localStorage.getItem(SELECTED_KEY))
    return Number.isInteger(id) && id >= 1 && id <= MAX_DRONES ? id : 1
  } catch {
    return 1
  }
}
