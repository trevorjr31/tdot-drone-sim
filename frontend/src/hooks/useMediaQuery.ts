import { useSyncExternalStore } from 'react'

/** Whether a CSS media query matches, kept up to date (e.g. the window resized or rotated). */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const m = window.matchMedia(query)
      m.addEventListener('change', onChange)
      return () => m.removeEventListener('change', onChange)
    },
    () => window.matchMedia(query).matches,
    () => false,
  )
}

/** Phones (and very narrow windows): the drone card and the readouts share a dock at the bottom. */
export const SMALL_SCREEN = '(max-width: 640px)'

/**
 * Probably has a keyboard: a mouse or trackpad is there. Browsers can't tell whether a
 * keyboard is attached, but phones and touch-only tablets have no fine pointer, while laptops
 * and tablets with a keyboard case (trackpad) do. Free fly needs the keyboard.
 */
export const HAS_KEYBOARD = '(any-pointer: fine)'
