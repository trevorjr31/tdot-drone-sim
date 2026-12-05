import { formatDistance, formatDuration, type RouteEstimate } from '../drone/routePlan'
import type { ComposeStatus } from '../drone/useDrone'
import type { FleetPlanState, FleetResult } from '../drone/useFleetPlan'

export type FleetPlanItem = {
  id: number
  name: string
  /** Its part of the plan, as its planner has it. */
  compose: ComposeStatus
  stops: number
  estimate: RouteEstimate | null
  /** The pilot flying it, and whether that's you. */
  controller: string | null
  mine: boolean
  /** Start all's outcome for it. */
  result: FleetResult | undefined
}

type Props = {
  plan: FleetPlanState
  items: FleetPlanItem[]
  onSelect: (id: number) => void
  onStartAll: () => void
  onCancel: () => void
  onClose: () => void
}

/**
 * A route described in words for several drones: each drone's part (planned and checked
 * against the buildings in its own planner; open one to change it), and Start all.
 */
export function FleetPlan({ plan, items, onSelect, onStartAll, onCancel, onClose }: Props) {
  const ready = items.every((d) => d.compose.state === 'done')
  const takenByOthers = items.filter((d) => d.controller && !d.mine)
  return (
    <section className="layer-panel fleet-plan" aria-label="Plan for several drones">
      <div className="fleet-plan__body">
        <div className="drone-panel__label">Plan for {items.length} drones</div>
        {plan.summary && <div className="fleet-plan__summary">{plan.summary}</div>}
        <ul className="fleet-plan__list">
          {items.map((d) => (
            <li key={d.id}>
              <button type="button" className="fleet-plan__drone" onClick={() => onSelect(d.id)} title={`View ${d.name} and its plan`}>
                <span className="fleet-plan__name">{d.name}</span>
                <span className={`fleet-plan__state${stateTone(d)}`}>{stateText(d)}</span>
              </button>
              {d.compose.state === 'error' && d.compose.problems.length > 0 && (
                <ul className="fleet-plan__problems">
                  {d.compose.problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
        {!plan.started ? (
          <>
            {takenByOthers.length > 0 && (
              <div className="drone-panel__hint">
                {takenByOthers.map((d) => `${d.controller} is flying ${d.name}`).join('; ')}: those won't start.
              </div>
            )}
            <button type="button" className="btn btn--primary btn--block" onClick={onStartAll} disabled={!ready || plan.starting}>
              {plan.starting ? 'Starting…' : `Start all ${items.length}`}
            </button>
            <div className="drone-panel__hint">
              Takes control of the free drones and starts them in turn. One whose route would meet another&rsquo;s waits until
              the way is clear.
            </div>
            <button type="button" className="btn btn--block" onClick={onCancel} disabled={plan.starting}>
              Cancel the plan
            </button>
          </>
        ) : (
          <button type="button" className="btn btn--block" onClick={onClose}>
            Done
          </button>
        )}
      </div>
    </section>
  )
}

function stateText(d: FleetPlanItem): string {
  const r = d.result
  if (r) {
    if (r.ok === null) return 'Starting…'
    if (!r.ok) return `Didn't start: ${r.error}`
    return r.waitS ? `Starts in ${formatDuration(r.waitS)}, to let another drone pass` : 'Started'
  }
  const c = d.compose
  if (c.state === 'idle' || c.state === 'asking') return 'Planning…'
  if (c.state === 'questions') return c.questions.join(' ')
  if (c.state === 'error') return c.message
  if (!d.stops) return 'Flies home'
  const stops = `${d.stops} ${d.stops === 1 ? 'stop' : 'stops'}`
  return d.estimate ? `${stops} · ${formatDistance(d.estimate.distanceM)} · about ${formatDuration(d.estimate.timeS)}` : stops
}

function stateTone(d: FleetPlanItem): string {
  const r = d.result
  if (r) return r.ok === false ? ' is-bad' : r.ok ? ' is-good' : ''
  return d.compose.state === 'error' || d.compose.state === 'questions' ? ' is-bad' : ''
}
