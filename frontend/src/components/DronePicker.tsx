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
}

type Props = {
  drones: DronePickerItem[]
  selectedId: number
  onSelect: (id: number) => void
}

/**
 * Which drone you're looking at: the camera, the drone card and the readouts follow the
 * selected one. Each shows whether it's flying and who has control.
 */
export function DronePicker({ drones, selectedId, onSelect }: Props) {
  return (
    <nav className="drone-picker" aria-label="Drones">
      {drones.map((d) => (
        <button
          key={d.id}
          type="button"
          className={`drone-picker__item${d.id === selectedId ? ' is-selected' : ''}`}
          aria-pressed={d.id === selectedId}
          onClick={() => onSelect(d.id)}
          title={`View ${d.name}`}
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
  )
}

function stateText(d: DronePickerItem): string {
  if (d.status !== 'connected') return d.status === 'px4-offline' ? 'PX4 not running' : 'Offline'
  const battery = d.battery === null ? '' : ` · ${Math.round(d.battery * 100)}%`
  return `${d.inAir ? (d.flightMode ?? 'Flying') : 'Landed'}${battery}`
}
