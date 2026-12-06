import type { DroneHome } from '../drone/px4Bridge'

export type HomePick = {
  id: number
  name: string
  /** Waiting for a click on the map, checking the spot, or turning the drone on there. */
  phase: 'picking' | 'confirm' | 'adding'
  home: DroneHome | null
  /** Why the spot picked won't do (too close to a building or a drone). */
  problem: string | null
  /** The bridge refused. */
  error: string | null
}

type Props = {
  pick: HomePick
  onAdd: () => void
  onPickAgain: () => void
  onCancel: () => void
}

/**
 * Adding a simulated drone: where it starts (its home) is picked on the map, at least 10 m
 * from any building and clear of the other drones, then confirmed.
 */
export function HomePicker({ pick, onAdd, onPickAgain, onCancel }: Props) {
  const { home } = pick
  return (
    <section className="layer-panel home-picker" aria-label={`Add ${pick.name}`}>
      <div className="drone-panel__label">Add {pick.name}</div>
      {pick.phase === 'picking' ? (
        <div className="drone-panel__hint">
          <strong>Click the map where {pick.name} should start.</strong> Pick open ground (a square, a park, a car park) at least 10 m
          from any building. Esc cancels.
        </div>
      ) : (
        <>
          {home && (
            <div className="drone-panel__hint">
              Its home: {home.lat.toFixed(5)}, {home.lon.toFixed(5)}, ground {Math.round(home.altM)} m above sea level. It takes off from
              here and comes back here.
            </div>
          )}
          {pick.problem && (
            <div className="drone-panel__check is-bad" role="alert">
              <span>{pick.problem}</span>
            </div>
          )}
          {pick.error && <div className="drone-panel__error">{pick.error}</div>}
          <div className="route-library__row">
            <button type="button" className="btn btn--small btn--primary" onClick={onAdd} disabled={!home || !!pick.problem || pick.phase === 'adding'}>
              {pick.phase === 'adding' ? 'Adding…' : 'Add it here'}
            </button>
            <button type="button" className="btn btn--small" onClick={onPickAgain} disabled={pick.phase === 'adding'}>
              Pick again
            </button>
          </div>
        </>
      )}
      <button type="button" className="btn btn--small btn--block" onClick={onCancel} disabled={pick.phase === 'adding'}>
        Cancel
      </button>
    </section>
  )
}
