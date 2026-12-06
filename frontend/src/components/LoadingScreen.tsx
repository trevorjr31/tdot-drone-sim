import { useEffect, useState } from 'react'
import type { BridgeStatus } from '../drone/px4Bridge'
import type { SceneProgress } from './CesiumViewer'

type Props = {
  /** The bridge connection: connecting, can't reach it, or logged in. */
  status: BridgeStatus
  /** How far the first view has got (null before the map starts). */
  progress: SceneProgress | null
  /** Whether the viewed drone is expected (PX4 connected): otherwise that step isn't listed. */
  withDrone: boolean
  /** Everything's in: fades out, then goes. */
  done: boolean
}

const FADE_MS = 400

/**
 * Over everything on the first page load, until the map's tiles for the first view have
 * streamed in and the viewed drone is placed and drawn (CesiumViewer's onSceneReady), so the
 * city doesn't build itself up in front of you. The login screen takes its place when the
 * bridge wants a login.
 */
export function LoadingScreen({ status, progress, withDrone, done }: Props) {
  // Already done when it mounts (back from the login screen later on): not shown at all.
  const [gone, setGone] = useState(done)
  useEffect(() => {
    if (!done) return
    const t = window.setTimeout(() => setGone(true), FADE_MS)
    return () => window.clearTimeout(t)
  }, [done])
  if (gone) return null

  const connected = status === 'connected' || status === 'px4-offline'
  // The drones are usually placed well before the city's tiles are all in, so they come first.
  const steps: { label: string; done: boolean; active: boolean }[] = [{ label: 'Connecting to the drones', done: connected, active: !connected }]
  if (withDrone) steps.push({ label: 'Placing the drones', done: !!progress?.drone, active: connected && !progress?.drone })
  steps.push({ label: 'Streaming 3D Toronto', done: !!progress?.tiles, active: connected && !progress?.tiles })

  return (
    <div className={`loading${done ? ' is-done' : ''}`} role="status" aria-live="polite" aria-busy={!done}>
      <div className="loading__card">
        <h1 className="loading__title">TDot Drone Sim</h1>
        <div className="loading__spinner" aria-hidden />
        {status === 'bridge-offline' ? (
          <p className="loading__note">Can&rsquo;t reach the drone server. Trying again&hellip;</p>
        ) : (
          <ul className="loading__steps">
            {steps.map((s) => (
              <li key={s.label} className={s.done ? 'is-done' : s.active ? 'is-active' : undefined}>
                <span className="loading__mark" aria-hidden>
                  {s.done ? '✓' : ''}
                </span>
                {s.label}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
