import { useState } from 'react'
import { formatDistance } from '../drone/routePlan'
import { chosenStops, describePlan, type HistoryRun, type RoutePlan, type SavedRoute } from '../drone/routeLibrary'

type Props = {
  open: boolean
  onToggle: () => void
  saved: SavedRoute[]
  runs: HistoryRun[]
  error: string | null
  /** The viewed drone's name, and why a route can't be loaded into it now (null: it can). */
  droneName: string
  loadBlocked: string | null
  onLoad: (plan: RoutePlan, from: string) => void
  /** The route being planned for the viewed drone, to save (null: none). */
  planned: RoutePlan | null
  /** Logged in as a pilot (viewers only look). */
  canEdit: boolean
  onSave: (name: string, plan: RoutePlan, replace: boolean) => Promise<unknown>
  onDelete: (id: number) => Promise<unknown>
}

type Tab = 'saved' | 'history'
type Draft = { plan: RoutePlan; name: string; error: string | null; taken: boolean; busy: boolean }

const WHEN = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/**
 * Saved routes (templates) and the route history: load either into the viewed drone's
 * planner (it's planned afresh from that drone, then started as usual), save the route
 * being planned, or save one from the history.
 */
export function RouteLibrary(p: Props) {
  const [tab, setTab] = useState<Tab>('saved')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null)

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

  const loadButton = (plan: RoutePlan, from: string, label: string) => (
    <button
      type="button"
      className="btn btn--small"
      onClick={() => p.onLoad(plan, from)}
      disabled={p.loadBlocked !== null}
      title={p.loadBlocked ?? undefined}
    >
      {label}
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
          {p.canEdit && p.planned && !draft && (
            <button type="button" className="btn btn--block" onClick={() => startSave(p.planned!)}>
              Save the route planned for {p.droneName}
            </button>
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

          <div className="route-library__tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'saved'} className={tab === 'saved' ? 'is-selected' : ''} onClick={() => setTab('saved')}>
              Saved ({p.saved.length})
            </button>
            <button type="button" role="tab" aria-selected={tab === 'history'} className={tab === 'history' ? 'is-selected' : ''} onClick={() => setTab('history')}>
              History
            </button>
          </div>
          {p.error && <div className="drone-panel__error">{p.error}</div>}
          {p.loadBlocked && <div className="route-library__hint">{p.loadBlocked}</div>}

          {tab === 'saved' ? (
            p.saved.length ? (
              <ul className="route-library__list">
                {p.saved.map((t) => (
                  <li key={t.id} className="route-library__item">
                    <div className="route-library__title">{t.name}</div>
                    <div className="route-library__hint">{describePlan(t.plan)}</div>
                    <div className="route-library__hint">
                      {stopCount(t.plan)} · saved by {t.createdBy}
                    </div>
                    <div className="route-library__row">
                      {loadButton(t.plan, `“${t.name}”`, `Load into ${p.droneName}`)}
                      {p.canEdit &&
                        (confirmDelete === t.id ? (
                          <>
                            <button
                              type="button"
                              className="btn btn--small"
                              onClick={() => {
                                setConfirmDelete(null)
                                void p.onDelete(t.id)
                              }}
                            >
                              Delete it
                            </button>
                            <button type="button" className="btn btn--small" onClick={() => setConfirmDelete(null)}>
                              Keep
                            </button>
                          </>
                        ) : (
                          <button type="button" className="btn btn--small" onClick={() => setConfirmDelete(t.id)}>
                            Delete…
                          </button>
                        ))}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="route-library__hint">
                No saved routes yet. Plan a route, then save it here to fly it again on any drone.
              </div>
            )
          ) : p.runs.length ? (
            <ul className="route-library__list">
              {p.runs.map((r) => (
                <li key={r.id} className="route-library__item">
                  <div className="route-library__title">
                    {WHEN.format(r.startedAt)} · {r.droneName}
                  </div>
                  <div className="route-library__hint">{describePlan(r.plan)}</div>
                  <div className={`route-library__hint${r.result === 'done' ? ' is-good' : r.result ? ' is-bad' : ''}`}>
                    {resultText(r)} · {r.user}
                  </div>
                  {r.kind === 'route' && (
                    <div className="route-library__row">
                      {loadButton(r.plan, `the ${WHEN.format(r.startedAt)} flight`, 'Fly again')}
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
          )}
        </div>
      )}
    </section>
  )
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
  const how =
    r.result === null
      ? 'Flying…'
      : r.result === 'done'
        ? 'Done'
        : r.result === 'interrupted'
          ? 'Interrupted (the bridge restarted)'
          : `Stopped${r.note ? `: ${r.note}` : ''}`
  const used = r.batteryStart !== null && r.batteryEnd !== null ? ` · ${Math.max(0, Math.round((r.batteryStart - r.batteryEnd) * 100))}% battery` : ''
  return `${how} · ${formatDistance(r.distanceM)}${used}`
}
