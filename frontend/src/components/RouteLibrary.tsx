import { useState } from 'react'
import { droneColour } from '../drone/droneColours'
import { formatDistance, formatDuration } from '../drone/routePlan'
import {
  chosenStops,
  describePlan,
  describeSpec,
  groupByDay,
  isMulti,
  PART_LETTERS,
  runTags,
  type AnyPlan,
  type HistoryRun,
  type MultiPlan,
  type PlanSource,
  type RoutePlan,
  type SavedRoute,
  type Schedule,
  type ScheduleSpec,
} from '../drone/routeLibrary'
import { ScheduleForm } from './ScheduleForm'

type Props = {
  saved: SavedRoute[]
  /** One page of the history, newest first. */
  runs: HistoryRun[]
  /** Which page (1: the newest), whether there are older ones, and turning the page. */
  history: { page: number; more: boolean; olderPage: () => void; newerPage: () => void }
  schedules: Schedule[]
  /** The time zone schedules run in (the bridge's). */
  timeZone: string
  error: string | null
  /** The viewed drone's name, and why a mission can't be loaded into it now (null: it can). */
  droneName: string
  loadBlocked: string | null
  onLoad: (plan: RoutePlan, from: string, source: PlanSource) => void
  /** The drones that are on, to fly a multi-drone mission's parts. */
  enabledDrones: { id: number; name: string }[]
  /** Load a multi-drone mission's parts into these drones' planners (part i → droneIds[i]); returns why not, or null. */
  onLoadMission: (plan: MultiPlan, name: string, droneIds: number[]) => string | null
  /** The mission being planned for the viewed drone, to save or schedule (null: none). */
  planned: RoutePlan | null
  /** Why the planned mission can't be scheduled now (null: it can). */
  scheduleBlocked: string | null
  /** Logged in as a pilot (viewers only look). */
  canEdit: boolean
  onSave: (name: string, plan: AnyPlan, replace: boolean) => Promise<unknown>
  onDelete: (id: number) => Promise<unknown>
  onSchedule: (name: string, spec: ScheduleSpec) => Promise<unknown>
  onPauseSchedule: (id: number, paused: boolean) => Promise<unknown>
  /** Fly it now, with the same checks as at its time. */
  onRunSchedule: (id: number) => Promise<{ result: 'started' | 'skipped'; note: string | null }>
  onDeleteSchedule: (id: number) => Promise<unknown>
  droneNameOf: (id: number) => string
}

type Tab = 'saved' | 'scheduled' | 'history'
type Draft = { plan: AnyPlan; name: string; error: string | null; taken: boolean; busy: boolean }
/** A multi-drone mission being put together: a plan per part, taken from the planner. */
type Builder = { parts: (RoutePlan | null)[] }

const WHEN = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const TIME = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })

/**
 * The Missions menu: saved missions (templates), scheduled missions and the history. Load a
 * saved or past mission into the viewed drone's planner (it's planned afresh from that
 * drone, then started as usual), save the mission being planned, or schedule it to fly at
 * set times. A multi-drone mission is put together a part at a time from the planner (any
 * drone's, so it can be made before its drones are on), and flown or scheduled by choosing a
 * drone for each part. The history shows a page at a time, by day.
 */
export function RouteLibrary(p: Props) {
  const [tab, setTab] = useState<Tab>('saved')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [scheduling, setScheduling] = useState(false)
  const [builder, setBuilder] = useState<Builder | null>(null)
  // A saved multi-drone mission being given drones: its id and the drone for each part.
  const [assigning, setAssigning] = useState<{ id: number; droneIds: number[]; error?: string } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  // The saved mission last loaded, to name a schedule after.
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

  const startSave = (plan: AnyPlan) => setDraft({ plan, name: defaultName(plan), error: null, taken: false, busy: false })
  const save = async (replace: boolean) => {
    if (!draft) return
    setDraft({ ...draft, busy: true, error: null })
    try {
      await p.onSave(draft.name, draft.plan, replace)
      setDraft(null)
      setBuilder(null)
      setTab('saved')
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setDraft({ ...draft, busy: false, error: message, taken: message.includes('already') })
    }
  }

  const loadButton = (plan: RoutePlan, from: string, label: string, source: PlanSource, name: string | null = null) => (
    <button
      type="button"
      className="btn btn--small"
      onClick={() => {
        p.onLoad(plan, from, source)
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

  /** A saved multi-drone mission: a drone for each part, then into their planners. */
  const missionControls = (t: SavedRoute, plan: MultiPlan) => {
    const n = plan.parts.length
    const short = p.enabledDrones.length < n
    if (assigning?.id !== t.id)
      return (
        <div className="route-library__row">
          <button
            type="button"
            className="btn btn--small"
            disabled={!p.canEdit || short}
            title={short ? `It needs ${n} drones and only ${p.enabledDrones.length} ${p.enabledDrones.length === 1 ? 'is' : 'are'} on: add a drone first` : undefined}
            onClick={() => setAssigning({ id: t.id, droneIds: p.enabledDrones.slice(0, n).map((d) => d.id) })}
          >
            Choose drones…
          </button>
          {p.canEdit && deleteButtons(`t${t.id}`, () => void p.onDelete(t.id))}
        </div>
      )
    const ids = assigning.droneIds
    const clash = new Set(ids).size !== ids.length
    return (
      <div className="route-library__save">
        {plan.parts.map((part, i) => (
          <label key={i} className="route-library__assign">
            <span className="route-library__part">{PART_LETTERS[i]}</span>
            <select
              value={ids[i]}
              onChange={(e) => setAssigning({ id: t.id, droneIds: ids.map((d, k) => (k === i ? Number(e.target.value) : d)) })}
            >
              {p.enabledDrones.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
            <span className="route-library__hint">{describePlan(part.plan)}</span>
          </label>
        ))}
        {clash && <div className="drone-panel__error">Each part needs its own drone.</div>}
        {assigning.error && <div className="drone-panel__error">{assigning.error}</div>}
        <div className="route-library__row">
          <button
            type="button"
            className="btn btn--small btn--primary"
            disabled={clash}
            onClick={() => {
              const error = p.onLoadMission(plan, t.name, ids)
              setAssigning(error ? { ...assigning, error } : null)
            }}
          >
            Plan it on these drones
          </button>
          <button type="button" className="btn btn--small" onClick={() => setAssigning(null)}>
            Cancel
          </button>
        </div>
        <div className="route-library__hint">
          Each part goes into its drone&rsquo;s planner, checked against the buildings from where that drone is. Then start them all
          or schedule them from the mission card.
        </div>
      </div>
    )
  }

  return (
    <div className="route-library route-library__body">
      {p.canEdit && !draft && !scheduling && !builder && (
        <div className="route-library__row">
          {p.planned && (
            <>
              <button type="button" className="btn btn--small" onClick={() => startSave(p.planned!)}>
                Save the mission planned for {p.droneName}
              </button>
              <button
                type="button"
                className="btn btn--small"
                onClick={() => setScheduling(true)}
                disabled={p.scheduleBlocked !== null}
                title={p.scheduleBlocked ?? undefined}
              >
                Schedule it…
              </button>
            </>
          )}
          <button type="button" className="btn btn--small" onClick={() => setBuilder({ parts: [null, null] })}>
            New multi-drone mission…
          </button>
        </div>
      )}
      {builder && !draft && (
        <div className="route-library__save" aria-label="New multi-drone mission">
          <div className="route-library__row route-library__row--between">
            <span className="drone-panel__label">New multi-drone mission</span>
            <span className="route-library__count" role="group" aria-label="How many drones">
              {[2, 3].map((n) => (
                <button
                  key={n}
                  type="button"
                  className={builder.parts.length === n ? 'is-selected' : ''}
                  aria-pressed={builder.parts.length === n}
                  onClick={() => setBuilder({ parts: Array.from({ length: n }, (_, i) => builder.parts[i] ?? null) })}
                >
                  {n} drones
                </button>
              ))}
            </span>
          </div>
          <ol className="route-library__parts">
            {builder.parts.map((part, i) => (
              <li key={i} className="route-library__item">
                <div className="route-library__title">
                  <span className="route-library__part">{PART_LETTERS[i]}</span>
                  {part ? describePlan(part) : 'Not planned yet'}
                </div>
                <div className="route-library__row">
                  <button
                    type="button"
                    className="btn btn--small"
                    disabled={!p.planned}
                    title={p.planned ? undefined : `Plan a mission for ${p.droneName} first (choose its stops in the drone card)`}
                    onClick={() => setBuilder({ parts: builder.parts.map((x, k) => (k === i ? p.planned : x)) })}
                  >
                    {part ? 'Replace with' : 'Use'} the mission planned for {p.droneName}
                  </button>
                  {part && (
                    <button type="button" className="btn btn--small" onClick={() => setBuilder({ parts: builder.parts.map((x, k) => (k === i ? null : x)) })}>
                      Clear
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ol>
          <div className="route-library__hint">
            Plan each part in the drone card (any drone will do), then add it here. Which drone flies each part is chosen when you fly
            or schedule it, so it can need more drones than are on now.
          </div>
          <div className="route-library__row">
            <button
              type="button"
              className="btn btn--small btn--primary"
              disabled={builder.parts.some((x) => !x)}
              onClick={() => startSave({ kind: 'multi', parts: builder.parts.map((plan) => ({ plan: plan!, offsetS: 0 })), text: null })}
            >
              Save…
            </button>
            <button type="button" className="btn btn--small" onClick={() => setBuilder(null)}>
              Cancel
            </button>
          </div>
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
        <ScheduleForm
          defaultName={loadedName ?? defaultName(p.planned)}
          timeZone={p.timeZone}
          summary={`${describePlan(p.planned)} · ${p.droneName}`}
          note={`It takes off from where ${p.droneName} is now. Before each flight the bridge checks it’s still there, on the ground and free, with the battery for the mission and the way home; if not, that flight is skipped (it shows in the history).`}
          onSchedule={async (name, spec) => {
            await p.onSchedule(name, spec)
            setScheduling(false)
            setTab('scheduled')
          }}
          onCancel={() => setScheduling(false)}
        />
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
            {p.saved.map((t) => {
              const plan = t.plan
              return (
                <li key={t.id} className="route-library__item">
                  <div className="route-library__title">{t.name}</div>
                  {isMulti(plan) ? (
                    <>
                      <div className="route-library__tags">
                        <span className="route-tag is-info">{plan.parts.length}-drone mission</span>
                      </div>
                      {plan.parts.map((part, i) => (
                        <div key={i} className="route-library__hint">
                          <span className="route-library__part">{PART_LETTERS[i]}</span>
                          {describePlan(part.plan)}
                          {part.offsetS > 0 && ` · after ${formatDuration(part.offsetS)}`}
                        </div>
                      ))}
                      <div className="route-library__hint">saved by {t.createdBy}</div>
                      {missionControls(t, plan)}
                    </>
                  ) : (
                    <>
                      <div className="route-library__hint">{describePlan(plan)}</div>
                      <div className="route-library__hint">
                        {stopCount(plan)} · saved by {t.createdBy}
                      </div>
                      <div className="route-library__row">
                        {loadButton(plan, `“${t.name}”`, `Load into ${p.droneName}`, { kind: 'saved', name: t.name }, t.name)}
                        {p.canEdit && deleteButtons(`t${t.id}`, () => void p.onDelete(t.id))}
                      </div>
                    </>
                  )}
                </li>
              )
            })}
          </ul>
        ) : (
          <div className="route-library__hint">
            No saved missions yet. Plan a mission, then save it here to fly it again on any drone, or put several together into a
            multi-drone mission.
          </div>
        ))}

      {tab === 'scheduled' &&
        (p.schedules.length ? (
          <ul className="route-library__list">
            {p.schedules.map((s) => (
              <li key={s.id} className="route-library__item">
                <div className="route-library__title">
                  {s.name} · {s.parts ? s.parts.map((x) => p.droneNameOf(x.droneId)).join(', ') : p.droneNameOf(s.droneId)}
                </div>
                {s.parts && isMulti(s.plan) ? (
                  <>
                    <div className="route-library__tags">
                      <span className="route-tag is-info">{s.parts.length}-drone mission</span>
                    </div>
                    {s.plan.parts.map((part, i) => (
                      <div key={i} className="route-library__hint">
                        <span className="route-library__part">{PART_LETTERS[i]}</span>
                        {p.droneNameOf(s.parts![i]?.droneId ?? 0)}: {describePlan(part.plan)}
                        {(s.parts![i]?.offsetS ?? 0) > 0 && ` · after ${formatDuration(s.parts![i].offsetS)}`}
                      </div>
                    ))}
                  </>
                ) : (
                  <div className="route-library__hint">{describePlan(s.plan)}</div>
                )}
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
                  {s.parts
                    ? `Needs ${s.parts.map((x) => `${Math.round(x.batteryNeeded * 100)}%`).join(' / ')} battery`
                    : `Needs ${Math.round(s.batteryNeeded * 100)}% battery`}{' '}
                  · by {s.createdBy}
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
            Nothing scheduled. Plan a mission (or load a saved one) for a drone on the ground, then schedule it here to fly at set
            times. Multi-drone missions are scheduled from their mission card.
          </div>
        ))}

      {tab === 'history' &&
        (p.runs.length ? (
          <>
            {groupByDay(p.runs).map((day) => (
              <section key={day.key} aria-label={day.label} className="route-library__list">
                <h3 className="route-library__day">{day.label}</h3>
                <ul className="route-library__list">
                  {day.runs.map((r) => (r.parts ? missionEntry(r) : runEntry(r)))}
                </ul>
              </section>
            ))}
            {(p.history.page > 1 || p.history.more) && (
              <nav className="route-library__pages" aria-label="History pages">
                <button type="button" className="btn btn--small" onClick={p.history.newerPage} disabled={p.history.page <= 1}>
                  ‹ Newer
                </button>
                <span>Page {p.history.page}</span>
                <button type="button" className="btn btn--small" onClick={p.history.olderPage} disabled={!p.history.more}>
                  Older ›
                </button>
              </nav>
            )}
          </>
        ) : (
          <div className="route-library__hint">{p.history.page > 1 ? 'Nothing older.' : 'No missions flown yet.'}</div>
        ))}
    </div>
  )

  function tagList(r: HistoryRun) {
    const tags = runTags(r)
    return (
      tags.length > 0 && (
        <div className="route-library__tags">
          {tags.map((t) => (
            <span key={t.label} className={`route-tag is-${t.tone}`} title={t.title}>
              {t.label}
            </span>
          ))}
        </div>
      )
    )
  }

  function runEntry(r: HistoryRun) {
    return (
      <li key={r.id} className="route-library__item">
        <div className="route-library__title">
          <span className="route-library__drone" style={{ background: droneColour(r.droneId) }} aria-hidden />
          {TIME.format(r.startedAt)} · {r.droneName}
        </div>
        {tagList(r)}
        {r.scheduleName && <div className="route-library__hint">“{r.scheduleName}”</div>}
        <div className="route-library__hint">{describePlan(r.plan)}</div>
        <div className={`route-library__hint${r.result === 'done' ? ' is-good' : r.result ? ' is-bad' : ''}`}>
          {resultText(r)} · {r.user}
        </div>
        {r.kind === 'route' && (
          <div className="route-library__row">
            {loadButton(r.plan, `the ${WHEN.format(r.startedAt)} flight`, 'Fly again', { kind: 'history', name: r.scheduleName }, r.scheduleName)}
            {p.canEdit && (
              <button type="button" className="btn btn--small" onClick={() => startSave(r.plan)}>
                Save…
              </button>
            )}
          </div>
        )}
      </li>
    )
  }

  /** A multi-drone mission: one entry, a line per part. */
  function missionEntry(r: HistoryRun) {
    const parts = r.parts ?? []
    const first = parts.reduce((t, x) => Math.min(t, x.startedAt), r.startedAt)
    const multi: MultiPlan = {
      kind: 'multi',
      parts: parts.map((x) => ({ plan: x.plan, offsetS: Math.max(0, Math.round((x.startedAt - first) / 1000)) })),
      text: null,
    }
    return (
      <li key={r.id} className="route-library__item">
        <div className="route-library__title">
          {parts.map((x) => (
            <span key={x.id} className="route-library__drone" style={{ background: droneColour(x.droneId) }} aria-hidden />
          ))}
          {TIME.format(first)} · {r.group?.name ? `“${r.group.name}”` : 'Multi-drone mission'}
        </div>
        {tagList(r)}
        <ul className="route-library__parts">
          {parts.map((x, i) => (
            <li key={x.id}>
              <div className="route-library__hint">
                <span className="route-library__part">{PART_LETTERS[x.group?.part ?? i]}</span>
                <strong>{x.droneName}</strong>: {describePlan(x.plan)}
              </div>
              <div className={`route-library__hint${x.result === 'done' ? ' is-good' : x.result ? ' is-bad' : ''}`}>{resultText(x)}</div>
            </li>
          ))}
        </ul>
        <div className="route-library__hint">by {r.user}</div>
        {p.canEdit && parts.length >= 2 && (
          <div className="route-library__row">
            <button type="button" className="btn btn--small" onClick={() => startSave(multi)}>
              Save as a mission…
            </button>
          </div>
        )}
      </li>
    )
  }
}

function stopCount(plan: RoutePlan): string {
  const n = chosenStops(plan).length
  return `${n} ${n === 1 ? 'stop' : 'stops'}`
}

function defaultName(plan: AnyPlan): string {
  if (isMulti(plan)) return `${plan.parts.length}-drone mission`
  const stops = chosenStops(plan)
  return (stops.length ? stops[stops.length - 1].label : 'Mission').slice(0, 60)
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
