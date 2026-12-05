import { useState } from 'react'
import { formatDistance } from '../drone/routePlan'
import {
  chosenStops,
  describePlan,
  describeSpec,
  type HistoryRun,
  type RoutePlan,
  type SavedRoute,
  type Schedule,
  type ScheduleSpec,
} from '../drone/routeLibrary'

type Props = {
  open: boolean
  onToggle: () => void
  saved: SavedRoute[]
  runs: HistoryRun[]
  schedules: Schedule[]
  /** The time zone schedules run in (the bridge's). */
  timeZone: string
  error: string | null
  /** The viewed drone's name, and why a route can't be loaded into it now (null: it can). */
  droneName: string
  loadBlocked: string | null
  onLoad: (plan: RoutePlan, from: string) => void
  /** The route being planned for the viewed drone, to save or schedule (null: none). */
  planned: RoutePlan | null
  /** Why the planned route can't be scheduled now (null: it can). */
  scheduleBlocked: string | null
  /** Logged in as a pilot (viewers only look). */
  canEdit: boolean
  onSave: (name: string, plan: RoutePlan, replace: boolean) => Promise<unknown>
  onDelete: (id: number) => Promise<unknown>
  onSchedule: (name: string, spec: ScheduleSpec) => Promise<unknown>
  onPauseSchedule: (id: number, paused: boolean) => Promise<unknown>
  /** Fly it now, with the same checks as at its time. */
  onRunSchedule: (id: number) => Promise<{ result: 'started' | 'skipped'; note: string | null }>
  onDeleteSchedule: (id: number) => Promise<unknown>
  droneNameOf: (id: number) => string
}

type Tab = 'saved' | 'scheduled' | 'history'
type Draft = { plan: RoutePlan; name: string; error: string | null; taken: boolean; busy: boolean }
type Repeat = 'once' | 'daily' | 'weekdays' | 'weekends' | 'days'
type ScheduleDraft = { name: string; at: string; repeat: Repeat; date: string; days: number[]; error: string | null; busy: boolean }

const WHEN = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const DAY_LETTERS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const REPEATS: { value: Repeat; label: string }[] = [
  { value: 'once', label: 'Once' },
  { value: 'daily', label: 'Every day' },
  { value: 'weekdays', label: 'Weekdays' },
  { value: 'weekends', label: 'Weekends' },
  { value: 'days', label: 'Chosen days' },
]

/**
 * Saved routes (templates), scheduled routes and the route history: load a saved or past
 * route into the viewed drone's planner (it's planned afresh from that drone, then started
 * as usual), save the route being planned, or schedule it to fly at set times.
 */
export function RouteLibrary(p: Props) {
  const [tab, setTab] = useState<Tab>('saved')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [scheduling, setScheduling] = useState<ScheduleDraft | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  // The saved route last loaded, to name a schedule after.
  const [loadedName, setLoadedName] = useState<string | null>(null)
  // "Fly it now": the schedule being started, and how the last one went.
  const [running, setRunning] = useState<number | null>(null)
  const [ranNow, setRanNow] = useState<{ id: number; text: string; ok: boolean } | null>(null)
  const runNow = async (id: number) => {
    setRunning(id)
    setRanNow(null)
    try {
      const r = await p.onRunSchedule(id)
      setRanNow({ id, ok: r.result === 'started', text: r.result === 'started' ? `Started${r.note ? ` (${r.note})` : ''}` : `Skipped: ${r.note ?? ''}` })
    } catch (e) {
      setRanNow({ id, ok: false, text: e instanceof Error ? e.message : String(e) })
    } finally {
      setRunning(null)
    }
  }
  const when = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: p.timeZone })
  const zoneNote = Intl.DateTimeFormat().resolvedOptions().timeZone === p.timeZone ? '' : ` (${p.timeZone.split('/').pop()?.replace('_', ' ')} time)`

  const startSave = (plan: RoutePlan) => setDraft({ plan, name: defaultName(plan), error: null, taken: false, busy: false })
  const save = async (replace: boolean) => {
    if (!draft) return
    setDraft({ ...draft, busy: true, error: null })
    try {
      await p.onSave(draft.name, draft.plan, replace)
      setDraft(null)
      setTab('saved')
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setDraft({ ...draft, busy: false, error: message, taken: message.includes('already') })
    }
  }

  const startSchedule = (plan: RoutePlan) =>
    setScheduling({ name: loadedName ?? defaultName(plan), at: '09:00', repeat: 'daily', date: today(p.timeZone), days: [0, 1, 2, 3, 4], error: null, busy: false })
  const schedule = async () => {
    if (!scheduling) return
    const s = scheduling
    setScheduling({ ...s, busy: true, error: null })
    try {
      await p.onSchedule(s.name, specOf(s))
      setScheduling(null)
      setTab('scheduled')
    } catch (e) {
      setScheduling({ ...s, busy: false, error: e instanceof Error ? e.message : String(e) })
    }
  }

  const loadButton = (plan: RoutePlan, from: string, label: string, name: string | null = null) => (
    <button
      type="button"
      className="btn btn--small"
      onClick={() => {
        p.onLoad(plan, from)
        setLoadedName(name)
      }}
      disabled={p.loadBlocked !== null}
      title={p.loadBlocked ?? undefined}
    >
      {label}
    </button>
  )

  const deleteButtons = (key: string, onDelete: () => void) =>
    confirmDelete === key ? (
      <>
        <button
          type="button"
          className="btn btn--small"
          onClick={() => {
            setConfirmDelete(null)
            onDelete()
          }}
        >
          Delete it
        </button>
        <button type="button" className="btn btn--small" onClick={() => setConfirmDelete(null)}>
          Keep
        </button>
      </>
    ) : (
      <button type="button" className="btn btn--small" onClick={() => setConfirmDelete(key)}>
        Delete…
      </button>
    )

  return (
    <section className={`layer-panel route-library${p.open ? '' : ' is-collapsed'}`} aria-label="Saved routes and history">
      <button type="button" className="layer-panel__header" onClick={p.onToggle} aria-expanded={p.open}>
        <span>Saved routes &amp; history</span>
        <span className="layer-panel__chevron" aria-hidden>
          {p.open ? '▾' : '▸'}
        </span>
      </button>
      {p.open && (
        <div className="route-library__body">
          {p.canEdit && p.planned && !draft && !scheduling && (
            <div className="route-library__row">
              <button type="button" className="btn btn--small" onClick={() => startSave(p.planned!)}>
                Save the route planned for {p.droneName}
              </button>
              <button
                type="button"
                className="btn btn--small"
                onClick={() => startSchedule(p.planned!)}
                disabled={p.scheduleBlocked !== null}
                title={p.scheduleBlocked ?? undefined}
              >
                Schedule it…
              </button>
            </div>
          )}
          {draft && (
            <form
              className="route-library__save"
              onSubmit={(e) => {
                e.preventDefault()
                void save(false)
              }}
            >
              <label className="drone-panel__label" htmlFor="route-name">
                Save as
              </label>
              <input
                id="route-name"
                className="route-library__name"
                value={draft.name}
                maxLength={60}
                autoFocus
                onChange={(e) => setDraft({ ...draft, name: e.target.value, error: null, taken: false })}
              />
              <div className="route-library__hint">{describePlan(draft.plan)}</div>
              {draft.error && <div className="drone-panel__error">{draft.error}</div>}
              <div className="route-library__row">
                {draft.taken ? (
                  <button type="button" className="btn btn--small btn--primary" onClick={() => void save(true)} disabled={draft.busy}>
                    Replace it
                  </button>
                ) : (
                  <button type="submit" className="btn btn--small btn--primary" disabled={draft.busy || !draft.name.trim()}>
                    Save
                  </button>
                )}
                <button type="button" className="btn btn--small" onClick={() => setDraft(null)}>
                  Cancel
                </button>
              </div>
            </form>
          )}
          {scheduling && p.planned && (
            <form
              className="route-library__save"
              aria-label="Schedule the route"
              onSubmit={(e) => {
                e.preventDefault()
                void schedule()
              }}
            >
              <label className="drone-panel__label" htmlFor="schedule-name">
                Schedule as
              </label>
              <input
                id="schedule-name"
                className="route-library__name"
                value={scheduling.name}
                maxLength={60}
                autoFocus
                onChange={(e) => setScheduling({ ...scheduling, name: e.target.value, error: null })}
              />
              <div className="route-library__hint">
                {describePlan(p.planned)} · {p.droneName}
              </div>
              <div className="route-library__row">
                <label className="route-library__field">
                  <span>At{zoneNote}</span>
                  <input type="time" value={scheduling.at} required onChange={(e) => setScheduling({ ...scheduling, at: e.target.value, error: null })} />
                </label>
                <label className="route-library__field">
                  <span>Repeat</span>
                  <select value={scheduling.repeat} onChange={(e) => setScheduling({ ...scheduling, repeat: e.target.value as Repeat, error: null })}>
                    {REPEATS.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </label>
                {scheduling.repeat === 'once' && (
                  <label className="route-library__field">
                    <span>On</span>
                    <input type="date" value={scheduling.date} required onChange={(e) => setScheduling({ ...scheduling, date: e.target.value, error: null })} />
                  </label>
                )}
              </div>
              {scheduling.repeat === 'days' && (
                <div className="route-library__days" role="group" aria-label="Days to fly on">
                  {DAY_LETTERS.map((label, d) => (
                    <label key={label} className={scheduling.days.includes(d) ? 'is-selected' : ''}>
                      <input
                        type="checkbox"
                        checked={scheduling.days.includes(d)}
                        onChange={(e) =>
                          setScheduling({
                            ...scheduling,
                            days: e.target.checked ? [...scheduling.days, d].sort() : scheduling.days.filter((x) => x !== d),
                            error: null,
                          })
                        }
                      />
                      {label}
                    </label>
                  ))}
                </div>
              )}
              <div className="route-library__hint">
                It takes off from where {p.droneName} is now. Before each flight the bridge checks it’s still there, on the ground and
                free, with the battery for the route and the way home; if not, that flight is skipped (it shows in the history).
              </div>
              {scheduling.error && <div className="drone-panel__error">{scheduling.error}</div>}
              <div className="route-library__row">
                <button
                  type="submit"
                  className="btn btn--small btn--primary"
                  disabled={scheduling.busy || !scheduling.name.trim() || (scheduling.repeat === 'days' && !scheduling.days.length)}
                >
                  Schedule
                </button>
                <button type="button" className="btn btn--small" onClick={() => setScheduling(null)}>
                  Cancel
                </button>
              </div>
            </form>
          )}

          <div className="route-library__tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'saved'} className={tab === 'saved' ? 'is-selected' : ''} onClick={() => setTab('saved')}>
              Saved ({p.saved.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'scheduled'}
              className={tab === 'scheduled' ? 'is-selected' : ''}
              onClick={() => setTab('scheduled')}
            >
              Scheduled ({p.schedules.filter((s) => s.enabled).length})
            </button>
            <button type="button" role="tab" aria-selected={tab === 'history'} className={tab === 'history' ? 'is-selected' : ''} onClick={() => setTab('history')}>
              History
            </button>
          </div>
          {p.error && <div className="drone-panel__error">{p.error}</div>}
          {p.loadBlocked && tab !== 'scheduled' && <div className="route-library__hint">{p.loadBlocked}</div>}

          {tab === 'saved' &&
            (p.saved.length ? (
              <ul className="route-library__list">
                {p.saved.map((t) => (
                  <li key={t.id} className="route-library__item">
                    <div className="route-library__title">{t.name}</div>
                    <div className="route-library__hint">{describePlan(t.plan)}</div>
                    <div className="route-library__hint">
                      {stopCount(t.plan)} · saved by {t.createdBy}
                    </div>
                    <div className="route-library__row">
                      {loadButton(t.plan, `“${t.name}”`, `Load into ${p.droneName}`, t.name)}
                      {p.canEdit && deleteButtons(`t${t.id}`, () => void p.onDelete(t.id))}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="route-library__hint">
                No saved routes yet. Plan a route, then save it here to fly it again on any drone.
              </div>
            ))}

          {tab === 'scheduled' &&
            (p.schedules.length ? (
              <ul className="route-library__list">
                {p.schedules.map((s) => (
                  <li key={s.id} className="route-library__item">
                    <div className="route-library__title">
                      {s.name} · {p.droneNameOf(s.droneId)}
                    </div>
                    <div className="route-library__hint">{describePlan(s.plan)}</div>
                    <div className="route-library__hint">
                      {describeSpec(s.spec)}
                      {zoneNote} ·{' '}
                      {!s.enabled ? (s.nextAt === null ? 'finished' : 'paused') : s.nextAt !== null ? `next ${when.format(s.nextAt)}` : 'finished'}
                    </div>
                    {s.lastAt !== null && (
                      <div className={`route-library__hint${s.lastResult === 'skipped' ? ' is-bad' : ' is-good'}`}>
                        Last: {when.format(s.lastAt)}, {s.lastResult === 'skipped' ? `skipped: ${s.lastNote ?? ''}` : `started${s.lastNote ? ` (${s.lastNote})` : ''}`}
                      </div>
                    )}
                    <div className="route-library__hint">
                      Needs {Math.round(s.batteryNeeded * 100)}% battery · by {s.createdBy}
                    </div>
                    {ranNow?.id === s.id && <div className={`route-library__hint${ranNow.ok ? ' is-good' : ' is-bad'}`}>{ranNow.text}</div>}
                    {p.canEdit && (
                      <div className="route-library__row">
                        <button type="button" className="btn btn--small" onClick={() => void runNow(s.id)} disabled={running !== null}>
                          {running === s.id ? 'Starting…' : 'Fly it now'}
                        </button>
                        {(s.enabled || s.nextAt !== null) && (
                          <button type="button" className="btn btn--small" onClick={() => void p.onPauseSchedule(s.id, s.enabled)}>
                            {s.enabled ? 'Pause' : 'Resume'}
                          </button>
                        )}
                        {deleteButtons(`s${s.id}`, () => void p.onDeleteSchedule(s.id))}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="route-library__hint">
                Nothing scheduled. Plan a route (or load a saved one) for a drone on the ground, then schedule it here to fly at set
                times.
              </div>
            ))}

          {tab === 'history' &&
            (p.runs.length ? (
              <ul className="route-library__list">
                {p.runs.map((r) => (
                  <li key={r.id} className="route-library__item">
                    <div className="route-library__title">
                      {WHEN.format(r.startedAt)} · {r.droneName}
                    </div>
                    {r.scheduleName && <div className="route-library__hint">Scheduled: {r.scheduleName}</div>}
                    <div className="route-library__hint">{describePlan(r.plan)}</div>
                    <div className={`route-library__hint${r.result === 'done' ? ' is-good' : r.result ? ' is-bad' : ''}`}>
                      {resultText(r)} · {r.user}
                    </div>
                    {r.kind === 'route' && (
                      <div className="route-library__row">
                        {loadButton(r.plan, `the ${WHEN.format(r.startedAt)} flight`, 'Fly again', r.scheduleName)}
                        {p.canEdit && (
                          <button type="button" className="btn btn--small" onClick={() => startSave(r.plan)}>
                            Save…
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="route-library__hint">No routes flown yet.</div>
            ))}
        </div>
      )}
    </section>
  )
}

function specOf(s: ScheduleDraft): ScheduleSpec {
  if (s.repeat === 'once') return { at: s.at, date: s.date }
  const days = s.repeat === 'daily' ? [0, 1, 2, 3, 4, 5, 6] : s.repeat === 'weekdays' ? [0, 1, 2, 3, 4] : s.repeat === 'weekends' ? [5, 6] : s.days
  return { at: s.at, days }
}

/** Today's date in a time zone, "2026-12-05". */
function today(timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
}

function stopCount(plan: RoutePlan): string {
  const n = chosenStops(plan).length
  return `${n} ${n === 1 ? 'stop' : 'stops'}`
}

function defaultName(plan: RoutePlan): string {
  const stops = chosenStops(plan)
  return (stops.length ? stops[stops.length - 1].label : 'Route').slice(0, 60)
}

function resultText(r: HistoryRun): string {
  if (r.result === 'skipped') return `Skipped: ${r.note ?? 'it couldn’t start'}`
  const how =
    r.result === null
      ? 'Flying…'
      : r.result === 'done'
        ? `Done${r.note ? `: ${r.note}` : ''}`
        : r.result === 'interrupted'
          ? 'Interrupted (the bridge restarted)'
          : `Stopped${r.note ? `: ${r.note}` : ''}`
  const used = r.batteryStart !== null && r.batteryEnd !== null ? ` · ${Math.max(0, Math.round((r.batteryStart - r.batteryEnd) * 100))}% battery` : ''
  return `${how} · ${formatDistance(r.distanceM)}${used}`
}
