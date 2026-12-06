import type { ReactNode } from 'react'
import { useHeightVar } from '../hooks/useHeightVar'

export type DockTab = 'drone' | 'stats'

type Props = {
  tab: DockTab
  onTab: (tab: DockTab) => void
  /** The drone card (and a mission card for several drones, if there is one). */
  drone: ReactNode
  /** The flight readouts. */
  stats: ReactNode
  /** Warnings that mustn't hide behind the other tab (collision, crash, height limit), shown over the drone card. */
  alerts?: ReactNode
}

const TABS: { value: DockTab; label: string }[] = [
  { value: 'drone', label: 'Drone' },
  { value: 'stats', label: 'Flight stats' },
]

/**
 * Small screens: the drone card and the flight readouts in one dock along the bottom, one at
 * a time, with a switch between them. Its height goes in --hud-height, so the menus at the
 * top stop above it.
 */
export function BottomDock({ tab, onTab, drone, stats, alerts }: Props) {
  const ref = useHeightVar('--hud-height')
  return (
    <section className="dock" ref={ref} aria-label="Drone and flight stats">
      <div className="dock__tabs segmented" role="tablist" aria-label="Show">
        {TABS.map((t) => (
          <button
            key={t.value}
            type="button"
            role="tab"
            aria-selected={tab === t.value}
            className={`segmented__option${tab === t.value ? ' is-active' : ''}`}
            onClick={() => onTab(t.value)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="dock__body" role="tabpanel">
        {tab === 'drone' ? (
          <>
            {alerts}
            {drone}
          </>
        ) : (
          stats
        )}
      </div>
    </section>
  )
}
