import { useState } from 'react'
import { droneColour } from '../drone/droneColours'
import { PART_LETTERS, type ScheduleSpec } from '../drone/routeLibrary'
import { formatDistance, formatDuration, type RouteEstimate } from '../drone/routePlan'
import type { ComposeStatus } from '../drone/useDrone'
import type { FleetPlanState, FleetResult } from '../drone/useFleetPlan'
import { ScheduleForm } from './ScheduleForm'

export type FleetPlanItem = {
  id: number
  name: string
  /** Its part of the plan, as its planner has it. */
  compose: ComposeStatus
  stops: number
  estimate: RouteEstimate | null
  inAir: boolean
  /** The pilot flying it, and whether that's you. */
  controller: string | null
  mine: boolean
  /** Start all's outcome for it. */
  result: FleetResult | undefined
}

type Props = {
  plan: FleetPlanState
  items: FleetPlanItem[]
  /** The time zone schedules run in (the bridge's). */
  timeZone: string
  /** Logged in as a pilot (viewers only look). */
  canEdit: boolean
  onSelect: (id: number) => void
  onStartAll: () => void
  /** Reject with the bridge's reason. */
  onSchedule: (name: string, spec: ScheduleSpec) => Promise<unknown>
  onSave: (name: string) => Promise<unknown>
  onCancel: () => void
  onClose: () => void
}

/**
 * A mission for several drones: each drone's part (planned and checked against the
 * buildings in its own planner; open one to change it), and Start all, Schedule or Save.
 */
export function FleetPlan(p: Props) {
  const { plan, items } = p
  const [form, setForm] = useState<'schedule' | 'save' | null>(null)
  const [saveName, setSaveName] = useState('')
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const multi = items.length > 1
  const ready = items.every((d) => d.compose.state === 'done' || (d.compose.state === 'idle' && d.stops > 0))
  const takenByOthers = items.filter((d) => d.controller && !d.mine)
  const flying = items.filter((d) => d.inAir)
  const title = plan.name ? `“${plan.name}”` : multi ? `Mission for ${items.length} drones` : 'Mission'
  const save = async () => {
    setSaveError(null)
    try {
      await p.onSave(saveName)
      setForm(null)
      setSaved(true)
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <section className="layer-panel fleet-plan" aria-label="Mission for several drones">
      <div className="fleet-plan__body">
        <div className="drone-panel__label">{title}</div>
        {plan.summary && <div className="fleet-plan__summary">{plan.summary}</div>}
        <ul className="fleet-plan__list">
          {items.map((d, i) => (
            <li key={d.id}>
              <button type="button" className="fleet-plan__drone" onClick={() => p.onSelect(d.id)} title={`View ${d.name} and its part`}>
                <span className="fleet-plan__name">
                  <span className="route-library__drone" style={{ background: droneColour(d.id) }} aria-hidden />
                  {multi && <span className="route-library__part">{PART_LETTERS[i]}</span>}
                  {d.name}
                </span>
                <span className={`fleet-plan__state${stateTone(d)}`}>{stateText(d)}</span>
              </button>
              {d.compose.state === 'error' && d.compose.problems.length > 0 && (
                <ul className="fleet-plan__problems">
                  {d.compose.problems.map((x) => (
                    <li key={x}>{x}</li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
        {plan.error && <div className="drone-panel__error">{plan.error}</div>}
        {saved && <div className="drone-panel__hint is-good">Saved: it&rsquo;s in Missions, to fly again on any drones.</div>}
        {form === 'schedule' && (
          <ScheduleForm
            defaultName={plan.name ?? `${items.length}-drone mission`}
            timeZone={p.timeZone}
            summary={items.map((d, i) => `${PART_LETTERS[i]}: ${d.name}`).join(' · ')}
            note="Each part takes off from where its drone is now. Before each flight the bridge checks that every drone is on, there, on the ground and free, with the battery its part needs; if one isn't, none fly (it shows in the history). The parts start so their paths never meet."
            onSchedule={async (name, spec) => {
              await p.onSchedule(name, spec)
              setForm(null)
              p.onClose()
            }}
            onCancel={() => setForm(null)}
          />
        )}
        {form === 'save' && (
          <form
            className="route-library__save"
            onSubmit={(e) => {
              e.preventDefault()
              void save()
            }}
          >
            <label className="drone-panel__label" htmlFor="mission-name">
              Save as
            </label>
            <input
              id="mission-name"
              className="route-library__name"
              value={saveName}
              maxLength={60}
              autoFocus
              onChange={(e) => {
                setSaveName(e.target.value)
                setSaveError(null)
              }}
            />
            {saveError && <div className="drone-panel__error">{saveError}</div>}
            <div className="route-library__row">
              <button type="submit" className="btn btn--small btn--primary" disabled={!saveName.trim()}>
                Save
              </button>
              <button type="button" className="btn btn--small" onClick={() => setForm(null)}>
                Cancel
              </button>
            </div>
          </form>
        )}
        {!plan.started ? (
          !form && (
            <>
              {takenByOthers.length > 0 && (
                <div className="drone-panel__hint">
                  {takenByOthers.map((d) => `${d.controller} is flying ${d.name}`).join('; ')}
                  {multi ? ': the mission can’t start.' : ': it won’t start.'}
                </div>
              )}
              {p.canEdit && (
                <>
                  <button type="button" className="btn btn--primary btn--block" onClick={p.onStartAll} disabled={!ready || plan.starting}>
                    {plan.starting ? 'Starting…' : multi ? `Run now (${items.length === 2 ? 'both' : `all ${items.length}`})` : 'Run now'}
                  </button>
                  <div className="drone-panel__hint">
                    {multi
                      ? 'Takes control of the drones and starts them together. A part whose path would meet another’s starts later, so they never meet.'
                      : 'Takes control of the drone and starts it.'}
                  </div>
                  {multi && (
                    <div className="route-library__row">
                      <button
                        type="button"
                        className="btn btn--small"
                        onClick={() => setForm('schedule')}
                        disabled={!ready || plan.starting || flying.length > 0}
                        title={flying.length ? `Land ${flying.map((d) => d.name).join(' and ')} first: a schedule starts from the ground` : undefined}
                      >
                        Schedule…
                      </button>
                      <button
                        type="button"
                        className="btn btn--small"
                        onClick={() => {
                          setSaveName(plan.name ?? `${items.length}-drone mission`)
                          setSaved(false)
                          setForm('save')
                        }}
                        disabled={!ready || plan.starting}
                      >
                        Save as a mission…
                      </button>
                    </div>
                  )}
                </>
              )}
              <button type="button" className="btn btn--block" onClick={p.onCancel} disabled={plan.starting}>
                Cancel the plan
              </button>
            </>
          )
        ) : (
          <button type="button" className="btn btn--block" onClick={p.onClose}>
            Done
          </button>
        )}
      </div>
    </section>
  )
}

type StepProps = {
  plan: FleetPlanState
  items: FleetPlanItem[]
  onSelect: (id: number) => void
}

/**
 * A new mission made a drone at a time, on the drone card (one card for the whole flow):
 * the steps at the top, the drone's planner under them, then `MissionStepButtons`.
 */
export function MissionSteps({ plan, items, onSelect }: StepProps) {
  return (
    <div className="mission-steps">
      <div className="drone-panel__label">
        New mission for {items.length} drones
        <span className="fleet-plan__progress">
          Step {plan.step + 1} of {items.length}
        </span>
      </div>
      <ol className="fleet-plan__list fleet-plan__steps">
        {items.map((d, i) => (
          <li key={d.id} className={i === plan.step ? 'is-current' : ''}>
            <button
              type="button"
              className="fleet-plan__drone"
              onClick={() => onSelect(d.id)}
              disabled={i >= plan.step}
              title={i < plan.step ? `Change ${d.name}'s part` : undefined}
            >
              <span className="fleet-plan__name">
                <span className="route-library__drone" style={{ background: droneColour(d.id) }} aria-hidden />
                <span className="route-library__part">{PART_LETTERS[i]}</span>
                {d.name}
              </span>
              <span className={`fleet-plan__state${i < plan.step ? ' is-good' : ''}`}>
                {d.stops ? stateText(d) : i === plan.step ? 'Planning now' : 'Next'}
              </span>
            </button>
          </li>
        ))}
      </ol>
      <div className="drone-panel__hint">
        Plan {items[plan.step].name}&rsquo;s part below: its stops, height and how it ends. It takes off from where it is now.
      </div>
    </div>
  )
}

/** Under the planner: on to the next drone (checking this part first), back, or cancel. */
export function MissionStepButtons({
  plan,
  items,
  onNext,
  onBack,
  onCancel,
}: Omit<StepProps, 'onSelect'> & { onNext: () => Promise<unknown>; onBack: () => void; onCancel: () => void }) {
  const [checking, setChecking] = useState(false)
  const current = items[plan.step]
  const last = plan.step === items.length - 1
  return (
    <div className="mission-steps__buttons">
      {plan.error && <div className="drone-panel__error">{plan.error}</div>}
      <button
        type="button"
        className="btn btn--primary btn--block"
        disabled={!current.stops || checking}
        title={current.stops ? undefined : `Add a stop for ${current.name} first`}
        onClick={async () => {
          setChecking(true)
          try {
            await onNext()
          } finally {
            setChecking(false)
          }
        }}
      >
        {checking ? 'Checking…' : last ? 'Done: review the mission' : `Next: ${items[plan.step + 1].name}`}
      </button>
      <div className="route-library__row">
        {plan.step > 0 && (
          <button type="button" className="btn btn--small" onClick={onBack}>
            ← Back to {items[plan.step - 1].name}
          </button>
        )}
        <button type="button" className="btn btn--small" onClick={onCancel}>
          Cancel the mission
        </button>
      </div>
    </div>
  )
}

function stateText(d: FleetPlanItem): string {
  const r = d.result
  if (r) {
    if (r.ok === null) return 'Starting…'
    if (!r.ok) return `Didn't start: ${r.error}`
    return r.waitS ? `Starts in ${formatDuration(r.waitS)}, so the paths never meet` : 'Started'
  }
  const c = d.compose
  if (c.state === 'asking' || (c.state === 'idle' && !d.stops)) return 'Planning…'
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
