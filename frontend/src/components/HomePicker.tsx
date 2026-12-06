import type { CSSProperties } from 'react'
import { droneColour } from '../drone/droneColours'
import type { DroneHome } from '../drone/px4Bridge'

export type HomePick = {
  id: number
  name: string
  /**
   * Choosing what kind of drone it is, waiting for a click on the map, checking the spot, or
   * turning the drone on there.
   */
  phase: 'type' | 'picking' | 'confirm' | 'adding'
  home: DroneHome | null
  /** Why the spot picked won't do (too close to a building or a drone). */
  problem: string | null
  /** The bridge refused. */
  error: string | null
}

type Props = {
  pick: HomePick
  /** A simulated drone: go on to picking its home. */
  onSimulation: () => void
  onAdd: () => void
  onPickAgain: () => void
  /** Back to choosing the type. */
  onBack: () => void
  onCancel: () => void
}

/**
 * Adding a drone, as its own tile in the drone picker (where "+" was): what kind of drone
 * (only a simulated PX4 for now), then where it starts (its home), picked on the map at least
 * 10 m from any building and clear of the other drones, then confirmed.
 */
export function NewDroneTile({ pick, onSimulation, onAdd, onPickAgain, onBack, onCancel }: Props) {
  const { home } = pick
  const adding = pick.phase === 'adding'
  return (
    <div
      className="drone-picker__item drone-picker__item--new is-selected"
      role="group"
      aria-label={`Add ${pick.name}`}
      style={{ '--drone-colour': droneColour(pick.id) } as CSSProperties}
    >
      <span className="drone-picker__name drone-panel__status is-new">
        <span className="drone-panel__dot" aria-hidden />
        {pick.name} · New
      </span>
      {pick.phase === 'type' ? (
        <>
          <span className="drone-picker__state">What kind of drone?</span>
          <div className="new-drone__options">
            <button type="button" className="new-drone__option" onClick={onSimulation}>
              <strong>Simulation</strong>
              <span>A simulated PX4 drone</span>
            </button>
            <button type="button" className="new-drone__option" disabled title="Not available yet">
              <strong>Real PX4</strong>
              <span>Coming later</span>
            </button>
          </div>
        </>
      ) : (
        <>
          <span className="new-drone__row">
            <span className="drone-picker__state">Simulation</span>
            {!adding && (
              <button type="button" className="drone-panel__back" onClick={onBack}>
                Back
              </button>
            )}
          </span>
          {pick.phase === 'picking' ? (
            <span className="new-drone__text">
              <strong>Click the map where it should start:</strong> open ground at least 10 m from any building. Esc cancels.
            </span>
          ) : (
            <>
              {home && (
                <span className="new-drone__text">
                  Home {home.lat.toFixed(5)}, {home.lon.toFixed(5)} · ground {Math.round(home.altM)} m
                </span>
              )}
              {pick.problem && (
                <span className="new-drone__text is-bad" role="alert">
                  {pick.problem}
                </span>
              )}
              {pick.error && <span className="drone-panel__error">{pick.error}</span>}
              <span className="new-drone__row">
                <button type="button" className="btn btn--small btn--primary" onClick={onAdd} disabled={!home || !!pick.problem || adding}>
                  {adding ? 'Adding…' : 'Add it here'}
                </button>
                <button type="button" className="btn btn--small" onClick={onPickAgain} disabled={adding}>
                  Pick again
                </button>
              </span>
            </>
          )}
        </>
      )}
      <button type="button" className="new-drone__cancel" onClick={onCancel} disabled={adding}>
        Cancel
      </button>
    </div>
  )
}
