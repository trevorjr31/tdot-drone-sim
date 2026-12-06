import { useEffect, useRef, useState } from 'react'
import { droneColour } from '../drone/droneColours'
import type { DroneInfo } from '../drone/px4Bridge'

type Props = {
  /** The drones that are off: the next one is added. */
  off: DroneInfo[]
  /** Turns one on; rejects with the bridge's reason. */
  onAdd: (id: number) => Promise<unknown>
  /** Drawn as a small "+" at the end of the drone picker, or as a button (Settings). */
  variant: 'tile' | 'button'
}

/**
 * "Add a drone": turns on the next drone that's off. A simulated drone (PX4 SITL, already
 * running in Docker) is all there is for now; a real PX4 is shown but can't be picked yet.
 */
export function AddDrone({ off, onAdd, variant }: Props) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const next = off[0]

  useEffect(() => {
    if (!open) return
    const onPointer = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    window.addEventListener('pointerdown', onPointer)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onPointer)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (!next) return null
  const add = async () => {
    setBusy(true)
    setError(null)
    try {
      await onAdd(next.id)
      setOpen(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={`add-drone add-drone--${variant}`} ref={rootRef}>
      <button
        type="button"
        className={variant === 'tile' ? 'add-drone__tile' : 'btn btn--small'}
        aria-expanded={open}
        aria-label={variant === 'tile' ? 'Add a drone' : undefined}
        onClick={() => setOpen((o) => !o)}
        title="Add a drone"
      >
        {variant === 'tile' ? (
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
            <path fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" d="M12 5v14M5 12h14" />
          </svg>
        ) : (
          'Add a drone…'
        )}
      </button>
      {open && (
        <div className="add-drone__menu layer-panel" role="menu" aria-label="Add a drone">
          <div className="add-drone__title">Add {next.name}</div>
          <button type="button" role="menuitem" className="add-drone__option" onClick={() => void add()} disabled={busy}>
            <span className="add-drone__swatch" style={{ background: droneColour(next.id) }} aria-hidden />
            <span>
              <strong>Simulation</strong>
              <span>A simulated PX4 drone: pick where it starts on the map</span>
            </span>
          </button>
          <button type="button" role="menuitem" className="add-drone__option" disabled title="Not available yet">
            <span className="add-drone__swatch" aria-hidden />
            <span>
              <strong>Real PX4</strong>
              <span>A real drone running PX4: coming later</span>
            </span>
          </button>
          {error && <div className="drone-panel__error">{error}</div>}
        </div>
      )}
    </div>
  )
}
