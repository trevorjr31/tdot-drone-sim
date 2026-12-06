import { useCallback, useRef } from 'react'

/**
 * Callback ref that keeps a CSS variable on the page set to the element's height (0px once
 * it's gone), so the top panels can stop above the readouts or the bottom dock (index.css).
 */
export function useHeightVar(name: string) {
  const observer = useRef<ResizeObserver | null>(null)
  return useCallback(
    (el: HTMLElement | null) => {
      observer.current?.disconnect()
      observer.current = null
      const root = document.documentElement.style
      if (!el) {
        root.setProperty(name, '0px')
        return
      }
      const update = () => root.setProperty(name, `${el.offsetHeight}px`)
      observer.current = new ResizeObserver(update)
      observer.current.observe(el)
      update()
    },
    [name],
  )
}
