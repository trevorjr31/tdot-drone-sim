import type { CSSProperties, ReactNode } from 'react'
import { droneColour } from '../drone/droneColours'
import type { BridgeStatus } from '../drone/px4Bridge'

export type DronePickerItem = {
  id: number
  name: string
  status: BridgeStatus
  flightMode: string | null
  inAir: boolean
  battery: number | null
  /** The pilot flying it, or null. */
  controller: string | null
  /** This pilot is flying it. */
  mine: boolean
  /** Keeping clear of another drone: giving way (climbing) or stopped for it. */
  traffic: { with: number; action: 'climbing' | 'holding' } | null
}

type Props = {
  drones: DronePickerItem[]
  selectedId: number
  onSelect: (id: number) => void
  /** After the drones (and the one being added): "Add a drone". */
  children?: ReactNode
  /** The drone being added (NewDroneTile), after the others. */
  adding?: ReactNode
}

/**
 * Which drone you're looking at: the camera, the drone card and the readouts follow the
 * selected one. Each shows whether it's flying and who has control.
 */
export function DronePicker({ drones, selectedId, onSelect, children, adding }: Props) {
  return (
    <div className="drone-row">
      <nav className="drone-picker" aria-label="Drones" style={{ '--tiles': drones.length } as CSSProperties}>
        {drones.map((d) => (
          <button
            key={d.id}
            type="button"
            className={`drone-picker__item${d.id === selectedId ? ' is-selected' : ''}`}
            aria-pressed={d.id === selectedId}
            onClick={() => onSelect(d.id)}
            style={{ '--drone-colour': droneColour(d.id) } as CSSProperties}
            title={`View ${d.name}${d.traffic ? ` (${trafficText(d, drones)})` : ''}`}
          >
            <span className={`drone-picker__name drone-panel__status is-${d.status}`}>
              <span className="drone-panel__dot" aria-hidden />
              {d.name}
            </span>
            <span className="drone-picker__state">{stateText(d)}</span>
            <span className={`drone-picker__who${d.mine ? ' is-mine' : ''}`}>
              {d.mine ? 'You have control' : d.controller ? d.controller : 'Free'}
            </span>
          </button>
        ))}
      </nav>
      {adding}
      {children}
    </div>
  )
}

/** "Giving way to Drone 2" / "Stopped for Drone 2" (the picker only has room for the first words). */
function trafficText(d: DronePickerItem, all: DronePickerItem[]): string {
  const other = all.find((o) => o.id === d.traffic?.with)?.name ?? `Drone ${d.traffic?.with}`
  return `${d.traffic?.action === 'climbing' ? 'Giving way to' : 'Stopped for'} ${other}`
}

function stateText(d: DronePickerItem): string {
  if (d.status !== 'connected') return d.status === 'px4-offline' ? 'PX4 not running' : 'Offline'
  const battery = d.battery === null ? '' : ` · ${Math.round(d.battery * 100)}%`
  if (d.traffic) return `${d.traffic.action === 'climbing' ? 'Giving way' : 'Stopped'}${battery}`
  return `${d.inAir ? (d.flightMode ?? 'Flying') : 'Landed'}${battery}`
}
