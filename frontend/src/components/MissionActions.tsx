import { useState } from 'react'
import { chosenStops, describePlan, type AnyPlan, type RoutePlan, type ScheduleSpec } from '../drone/routeLibrary'
import { ScheduleForm } from './ScheduleForm'

type Props = {
  /** The mission being planned for this drone. */
  planned: RoutePlan
  droneName: string
  /** The time zone schedules run in (the bridge's). */
  timeZone: string
  /** Why it can't be scheduled now (null: it can). */
  scheduleBlocked: string | null
  /** Reject with the bridge's reason ("already" in it: the name is taken). */
  onSave: (name: string, plan: AnyPlan, replace: boolean) => Promise<unknown>
  onSchedule: (name: string, spec: ScheduleSpec) => Promise<unknown>
}

type Form = { kind: 'save'; name: string; error: string | null; taken: boolean; busy: boolean } | { kind: 'schedule' }

/**
 * Save or schedule the mission being planned in the drone card: saved, it's in Missions to
 * fly again on any drone; scheduled, it flies from where this drone is at set times.
 */
export function MissionActions(p: Props) {
  const [form, setForm] = useState<Form | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const name = p.planned.source?.name ?? defaultName(p.planned)

  const save = async (replace: boolean) => {
    if (form?.kind !== 'save') return
    setForm({ ...form, busy: true, error: null })
    try {
      const { source: _source, ...plan } = p.planned
      void _source
      await p.onSave(form.name, plan, replace)
      setForm(null)
      setDone(`Saved as “${form.name.trim()}”: it’s in Missions, to fly again on any drone.`)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setForm({ ...form, busy: false, error: message, taken: message.includes('already') })
    }
  }

  if (form?.kind === 'schedule')
    return (
      <ScheduleForm
        defaultName={name}
        timeZone={p.timeZone}
        summary={`${describePlan(p.planned)} · ${p.droneName}`}
        note={`It takes off from where ${p.droneName} is now. Before each flight the bridge checks it’s still there, on the ground and free, with the battery for the mission and the way home; if not, that flight is skipped (it shows in the history).`}
        onSchedule={async (n, spec) => {
          await p.onSchedule(n, spec)
          setForm(null)
          setDone(`Scheduled “${n.trim()}”: see it in Missions → Scheduled.`)
        }}
        onCancel={() => setForm(null)}
      />
    )

  if (form?.kind === 'save')
    return (
      <form
        className="route-library__save"
        onSubmit={(e) => {
          e.preventDefault()
          void save(false)
        }}
      >
        <label className="drone-panel__label" htmlFor="mission-save-name">
          Save as
        </label>
        <input
          id="mission-save-name"
          className="route-library__name"
          value={form.name}
          maxLength={60}
          autoFocus
          onChange={(e) => setForm({ ...form, name: e.target.value, error: null, taken: false })}
        />
        {form.error && <div className="drone-panel__error">{form.error}</div>}
        <div className="route-library__row">
          {form.taken ? (
            <button type="button" className="btn btn--small btn--primary" onClick={() => void save(true)} disabled={form.busy}>
              Replace it
            </button>
          ) : (
            <button type="submit" className="btn btn--small btn--primary" disabled={form.busy || !form.name.trim()}>
              Save
            </button>
          )}
          <button type="button" className="btn btn--small" onClick={() => setForm(null)}>
            Cancel
          </button>
        </div>
      </form>
    )

  return (
    <>
      <div className="route-library__row mission-actions">
        <button
          type="button"
          className="btn btn--small"
          onClick={() => {
            setDone(null)
            setForm({ kind: 'save', name, error: null, taken: false, busy: false })
          }}
        >
          Save…
        </button>
        <button
          type="button"
          className="btn btn--small"
          onClick={() => {
            setDone(null)
            setForm({ kind: 'schedule' })
          }}
          disabled={p.scheduleBlocked !== null}
          title={p.scheduleBlocked ?? 'Fly it from here at set times'}
        >
          Schedule…
        </button>
      </div>
      {done && <div className="drone-panel__hint is-good">{done}</div>}
    </>
  )
}

function defaultName(plan: RoutePlan): string {
  const stops = chosenStops(plan)
  return (stops.length ? stops[stops.length - 1].label : 'Mission').slice(0, 60)
}
