import { useState, type ReactNode } from 'react'
import type { ScheduleSpec } from '../drone/routeLibrary'

type Repeat = 'once' | 'daily' | 'weekdays' | 'weekends' | 'days'

const DAY_LETTERS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const REPEATS: { value: Repeat; label: string }[] = [
  { value: 'once', label: 'Once' },
  { value: 'daily', label: 'Every day' },
  { value: 'weekdays', label: 'Weekdays' },
  { value: 'weekends', label: 'Weekends' },
  { value: 'days', label: 'Chosen days' },
]

type Props = {
  defaultName: string
  /** The time zone schedules run in (the bridge's). */
  timeZone: string
  /** What's being scheduled, under the name. */
  summary: ReactNode
  /** What happens before each flight. */
  note: ReactNode
  /** Rejects with the bridge's reason. */
  onSchedule: (name: string, spec: ScheduleSpec) => Promise<unknown>
  onCancel: () => void
}

/** Naming a schedule and choosing when it flies: once on a date, or on days of the week, at a time. */
export function ScheduleForm({ defaultName, timeZone, summary, note, onSchedule, onCancel }: Props) {
  const [name, setName] = useState(defaultName)
  const [at, setAt] = useState('09:00')
  const [repeat, setRepeat] = useState<Repeat>('daily')
  const [date, setDate] = useState(() => today(timeZone))
  const [days, setDays] = useState([0, 1, 2, 3, 4])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const zoneNote = Intl.DateTimeFormat().resolvedOptions().timeZone === timeZone ? '' : ` (${timeZone.split('/').pop()?.replace('_', ' ')} time)`

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      await onSchedule(name, specOf(repeat, at, date, days))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  return (
    <form
      className="route-library__save"
      aria-label="Schedule the mission"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <label className="drone-panel__label" htmlFor="schedule-name">
        Schedule as
      </label>
      <input
        id="schedule-name"
        className="route-library__name"
        value={name}
        maxLength={60}
        autoFocus
        onChange={(e) => {
          setName(e.target.value)
          setError(null)
        }}
      />
      <div className="route-library__hint">{summary}</div>
      <div className="route-library__row">
        <label className="route-library__field">
          <span>At{zoneNote}</span>
          <input type="time" value={at} required onChange={(e) => setAt(e.target.value)} />
        </label>
        <label className="route-library__field">
          <span>Repeat</span>
          <select value={repeat} onChange={(e) => setRepeat(e.target.value as Repeat)}>
            {REPEATS.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        {repeat === 'once' && (
          <label className="route-library__field">
            <span>On</span>
            <input type="date" value={date} required onChange={(e) => setDate(e.target.value)} />
          </label>
        )}
      </div>
      {repeat === 'days' && (
        <div className="route-library__days" role="group" aria-label="Days to fly on">
          {DAY_LETTERS.map((label, d) => (
            <label key={label} className={days.includes(d) ? 'is-selected' : ''}>
              <input
                type="checkbox"
                checked={days.includes(d)}
                onChange={(e) => setDays(e.target.checked ? [...days, d].sort() : days.filter((x) => x !== d))}
              />
              {label}
            </label>
          ))}
        </div>
      )}
      <div className="route-library__hint">{note}</div>
      {error && <div className="drone-panel__error">{error}</div>}
      <div className="route-library__row">
        <button type="submit" className="btn btn--small btn--primary" disabled={busy || !name.trim() || (repeat === 'days' && !days.length)}>
          {busy ? 'Scheduling…' : 'Schedule'}
        </button>
        <button type="button" className="btn btn--small" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}

function specOf(repeat: Repeat, at: string, date: string, chosen: number[]): ScheduleSpec {
  if (repeat === 'once') return { at, date }
  const days = repeat === 'daily' ? [0, 1, 2, 3, 4, 5, 6] : repeat === 'weekdays' ? [0, 1, 2, 3, 4] : repeat === 'weekends' ? [5, 6] : chosen
  return { at, days }
}

/** Today's date in a time zone, "2026-12-05". */
function today(timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
}
