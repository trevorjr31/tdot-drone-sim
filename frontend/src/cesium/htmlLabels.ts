import { Cartesian2, Cartesian3, Cartographic, SceneTransforms, type Viewer } from 'cesium'

/**
 * Text over a point in the 3D view, as HTML rather than a Cesium label. Cesium draws the
 * scene at CSS-pixel resolution (drawing it at a Retina screen's full resolution would cost
 * 4× the pixels), so canvas text is upscaled and soft; the browser draws this crisply. Each
 * label is placed after every render, where its point is on screen that frame, on whole
 * pixels (a half-pixel offset blurs it again).
 */
export type HtmlLabel = {
  /** Change the text (cheap if unchanged). */
  setText: (text: string) => void
  remove: () => void
}

type LabelOptions = {
  /** Where it is now; undefined hides it. */
  position: () => Cartesian3 | undefined
  text: string | (() => string)
  /** How far above the point (on screen) the label's bottom sits. */
  offsetPx: number
  /** Extra class, e.g. a bigger font. */
  className?: string
}

type Placed = {
  el: HTMLDivElement
  opts: LabelOptions
  text: string
  shown: boolean
  half: number
  tall: number
}

const scratch = new Cartesian2()
const byViewer = new WeakMap<Viewer, Set<Placed>>()

function labelsOf(viewer: Viewer): Set<Placed> {
  let set = byViewer.get(viewer)
  if (!set) {
    const labels = new Set<Placed>()
    set = labels
    byViewer.set(viewer, labels)
    viewer.scene.postRender.addEventListener(() => {
      for (const l of labels) place(viewer, l)
    })
  }
  return set
}

function place(viewer: Viewer, l: Placed) {
  const pos = l.opts.position()
  const p = pos && SceneTransforms.worldToWindowCoordinates(viewer.scene, pos, scratch)
  const text = typeof l.opts.text === 'function' ? l.opts.text() : l.text
  if (!p || !text) {
    if (l.shown) l.el.style.display = 'none'
    l.shown = false
    return
  }
  if (!l.shown) l.el.style.display = ''
  if (l.el.textContent !== text || !l.shown) {
    l.el.textContent = text
    l.half = Math.round(l.el.offsetWidth / 2)
    l.tall = l.el.offsetHeight
  }
  l.shown = true
  l.el.style.transform = `translate(${Math.round(p.x) - l.half}px, ${Math.round(p.y) - l.opts.offsetPx - l.tall}px)`
}

export function addHtmlLabel(viewer: Viewer, opts: LabelOptions): HtmlLabel {
  const el = document.createElement('div')
  el.className = opts.className ? `map-label ${opts.className}` : 'map-label'
  el.setAttribute('aria-hidden', 'true')
  el.style.display = 'none'
  viewer.container.appendChild(el)
  const l: Placed = { el, opts, text: typeof opts.text === 'string' ? opts.text : '', shown: false, half: 0, tall: 0 }
  const labels = labelsOf(viewer)
  labels.add(l)
  viewer.scene.requestRender()
  return {
    setText: (text) => {
      if (text === l.text) return
      l.text = text
      if (!viewer.isDestroyed()) viewer.scene.requestRender()
    },
    remove: () => {
      labels.delete(l)
      el.remove()
    },
  }
}

/**
 * A point on whatever is at lon/lat (the 3D tiles: a street or a roof), for a label over
 * something clamped to the ground. Sampled once, without blocking (Cesium loads the tiles
 * there first); until then, at `fallbackHeight` (metres above the ellipsoid), or hidden if
 * there's none. `exclude`: things that aren't the ground (the drones, other markers).
 */
export function groundPoint(viewer: Viewer, lon: number, lat: number, exclude: object[], fallbackHeight?: number): () => Cartesian3 | undefined {
  let point = fallbackHeight === undefined ? undefined : Cartesian3.fromDegrees(lon, lat, fallbackHeight)
  const scene = viewer.scene
  if (scene.sampleHeightSupported) {
    scene
      .sampleHeightMostDetailed([Cartographic.fromDegrees(lon, lat)], exclude)
      .then(([c]) => {
        if (viewer.isDestroyed() || !c || c.height === undefined || !Number.isFinite(c.height)) return
        point = Cartesian3.fromDegrees(lon, lat, c.height)
        scene.requestRender()
      })
      .catch(() => {
        // No surface there (or the viewer went away): keep the fallback.
      })
  }
  return () => point
}
