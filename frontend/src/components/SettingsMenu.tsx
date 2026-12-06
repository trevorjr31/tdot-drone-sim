import { useEffect, useId, useRef, useState, type ReactNode } from 'react'

/** The row of menu buttons in the top-right corner: Missions, then the settings gear. */
export function TopMenus({ children }: { children: ReactNode }) {
  return <div className="top-menus">{children}</div>
}

type TopMenuProps = {
  /** The button's accessible name and tooltip, and the menu's. */
  label: string
  icon: ReactNode
  /** Words beside the icon, if any. */
  text?: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** For the dropdown's width and so on. */
  menuClassName?: string
  children: ReactNode
}

/**
 * A button in the top-right corner opening a dropdown below the row of buttons (right
 * aligned). Closes on Esc or a click outside.
 */
export function TopMenu({ label, icon, text, open, onOpenChange, menuClassName, children }: TopMenuProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const id = useId()

  useEffect(() => {
    if (!open) return
    const onPointer = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) onOpenChange(false)
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onOpenChange(false)
    window.addEventListener('pointerdown', onPointer)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onPointer)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, onOpenChange])

  return (
    <div className="top-menu" ref={rootRef}>
      <button
        type="button"
        className={`settings__button${text ? ' settings__button--text' : ''}${open ? ' is-open' : ''}`}
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        title={label}
        onClick={() => onOpenChange(!open)}
      >
        {icon}
        {text && <span>{text}</span>}
      </button>

      {open && (
        <section className={`settings__menu layer-panel${menuClassName ? ` ${menuClassName}` : ''}`} id={id} aria-label={label}>
          {children}
        </section>
      )}
    </div>
  )
}

/** The settings gear (where Cesium's Home button used to be) and its dropdown. */
export function SettingsMenu({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <TopMenu
      label="Settings"
      open={open}
      onOpenChange={setOpen}
      icon={
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
          <path
            fill="currentColor"
            d="M19.14 12.94a7.07 7.07 0 0 0 .06-.94 7.07 7.07 0 0 0-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.61-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.54c-.59.24-1.13.56-1.63.94l-2.39-.96a.5.5 0 0 0-.61.22L2.71 8.84a.5.5 0 0 0 .12.64l2.03 1.58a7.07 7.07 0 0 0-.06.94c0 .32.02.63.06.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.39.3.61.22l2.39-.96c.5.38 1.04.7 1.63.94l.36 2.54c.04.24.25.42.5.42h3.84c.25 0 .46-.18.5-.42l.36-2.54c.59-.24 1.13-.56 1.63-.94l2.39.96c.22.08.48 0 .61-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58zM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7z"
          />
        </svg>
      }
    >
      {children}
    </TopMenu>
  )
}

/** A titled group inside the settings menu. */
export function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="settings__section">
      <div className="settings__title">{title}</div>
      {children}
    </div>
  )
}
