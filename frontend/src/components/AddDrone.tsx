type Props = {
  /** Starts adding the next drone that's off: its card (NewDroneCard) takes the drone card's place. */
  onStart: () => void
  /** A drone is being added now. */
  active: boolean
  /** Drawn as a small "+" at the end of the drone picker, or as a button (Settings). */
  variant: 'tile' | 'button'
}

/** "Add a drone": opens the new drone's card, where its type and home are picked. */
export function AddDrone({ onStart, active, variant }: Props) {
  return (
    <div className={`add-drone add-drone--${variant}`}>
      <button
        type="button"
        className={variant === 'tile' ? 'add-drone__tile' : 'btn btn--small'}
        aria-pressed={active}
        aria-label={variant === 'tile' ? 'Add a drone' : undefined}
        onClick={onStart}
        disabled={active && variant === 'button'}
        title="Add a drone"
      >
        {variant === 'tile' ? (
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
            <path fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" d="M12 5v14M5 12h14" />
          </svg>
        ) : (
          'Add a drone…'
        )}
      </button>
    </div>
  )
}
