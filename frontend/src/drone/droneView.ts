import {
  CallbackPositionProperty,
  BoxGeometry,
  CallbackProperty,
  Cartesian3,
  Cartographic,
  Color,
  ColorGeometryInstanceAttribute,
  CylinderGeometry,
  DistanceDisplayCondition,
  Ellipsoid,
  EllipsoidGeometry,
  GeometryInstance,
  HeadingPitchRoll,
  HeightReference,
  Math as CesiumMath,
  Matrix3,
  Matrix4,
  PerInstanceColorAppearance,
  PolylineDashMaterialProperty,
  Primitive,
  Quaternion,
  Transforms,
  type Entity,
  type Viewer,
} from 'cesium'
import { addHtmlLabel, groundPoint, type HtmlLabel } from '../cesium/htmlLabels'
import { TORONTO_GEOID_OFFSET_M } from '../config'
import { distanceM } from '../places/geo'
import { crashState, type CrashSite } from './crash'
import { lerpAngleDeg, StateBuffer } from './interpolate'
import type { DroneSource, DroneState } from './types'
import { droneColour } from './droneColours'

/** How far above the drone (on screen) its name label sits, and a marker's above its ring. */
const NAME_OFFSET_PX = 28
const MARKER_LABEL_OFFSET_PX = 14

/** Real quadcopter is ~0.5 m across; drawn larger so it's visible from the chase camera. */
const VISUAL_SCALE = 4
/**
 * Propeller spin as drawn, radians per second. Real props turn ~100 times a second, which
 * on screen would alias into a crawl or a stand-still; this reads as fast but smooth.
 */
const ROTOR_SPIN_RAD_S = 28
/** Spin-up and spin-down, as a fraction of full speed per second. */
const ROTOR_SPIN_UP_PER_S = 1.5
/** Starting chase view: this far from the drone, looking down at this angle. */
const CHASE_RANGE_M = 30
const CHASE_PITCH_DEG = -15
/** Zoom limits for the chase camera (scroll wheel). */
const MIN_ZOOM_M = 3
const MAX_ZOOM_M = 30_000 // far enough to see the whole city around the drone
const TRAIL_INTERVAL_MS = 400
const TRAIL_MAX_POINTS = 600
const HUD_INTERVAL_MS = 200
/**
 * The ground height under a drone comes from a pick render of the 3D tiles (scene.sampleHeight),
 * about 50 ms each: done every HUD tick for three drones it took most of every frame and made
 * keyboard flying lag. So a height is reused until the drone has moved GROUND_RESAMPLE_M (or it's
 * GROUND_MAX_AGE_MS old: tiles sharpen as they load), and drones not being viewed are sampled at
 * most every GROUND_INTERVAL_OTHER_MS.
 */
const GROUND_RESAMPLE_M = 2
const GROUND_MAX_AGE_MS = 5000
const GROUND_INTERVAL_OTHER_MS = 1000
/** Ground heights (ellipsoid, metres) outside these are bad samples: Toronto is ~40–300 m with its tallest roofs. */
const GROUND_MIN_M = -100
const GROUND_MAX_M = 1000
const POSE_REUSE_MS = 5

/** Local frame with x = north (forward at heading 0), y = west, z = up. */
const NORTH_WEST_UP = Transforms.localFrameToFixedFrameGenerator('north', 'west')

export type FlyToTarget = {
  lat: number
  lon: number
  label: string
  /** The place is on a building (picked on the map): its height, metres. */
  building?: { heightM: number }
  /** A turning point on a detour round tall buildings, or a point on a circle: not a stop the user chose. */
  via?: boolean
  /** Hover here this long on arrival, seconds. */
  hoverS?: number
  /** A point on a circle (one of the hidden turning points after its entry stop). */
  circle?: boolean
  /**
   * A circle starts here (the entry stop): its points follow as `circle` stops, flown
   * through without stopping. Its centre and size (to bend it round tall buildings).
   */
  orbit?: { lat: number; lon: number; radiusM: number; laps: number; clockwise: boolean }
}

/** A point on a planned route's path, metres above home; `atDrone` points sit over the drone. */
export type PreviewPoint = { lat: number; lon: number; relAltM: number } | { atDrone: true; relAltM: number }

/** A planned route, drawn in the drone's colour: a labelled marker per stop and the path it will fly. */
export type RoutePreview = {
  markers: { lat: number; lon: number; label: string }[]
  path: PreviewPoint[]
  /** Start the line at the drone (while planning), or at the first point (the rest of a route in flight). */
  fromDrone: boolean
}


export type { CrashSite } from './crash'

/** Within this distance (and nearly stopped) the target counts as reached. */
const TARGET_REACHED_M = 5

export type HudInfo = {
  state: DroneState
  /** Height above whatever is directly below (ground, roof or terrain); null if unknown. */
  aglM: number | null
  distanceFromHomeM: number
}

type PartGeometry = BoxGeometry | CylinderGeometry | EllipsoidGeometry

/** One piece of the drone model, in the body frame (see buildModel). */
type Part = {
  id: string
  geometry: PartGeometry
  colour: Color
  /** Offset from the drone centre in the local frame (metres, before scaling). */
  offset: Cartesian3
  /** Extra rotation of the part relative to the drone body. */
  rotation: Quaternion
  /** Propeller: spins about its own axis while armed, this way round (1 or -1), from this angle. */
  spin?: { direction: 1 | -1; phase: number }
  /** Propeller blur disc: fades in with the rotor speed. */
  blur?: boolean
}

/** A spinning propeller's primitive and where it sits on the body. */
type Prop = { primitive: Primitive; local: Matrix4; rotation: Quaternion; spin: NonNullable<Part['spin']> }

/** Every drone's model primitives, which ground samples must look through (see notGround). */
const MODEL_PRIMITIVES = new Set<Primitive>()

const BLUR_COLOUR = Color.fromCssColorString('#3c3f45')

/**
 * Draws the drone in the Cesium scene from a DroneSource and drives the camera
 * chase camera. Knows nothing about where states come from.
 *
 * The camera always follows the drone: it orbits it at an offset you can change
 * with the mouse (drag to rotate, scroll to zoom), and that offset turns with the
 * drone so the view stays behind it.
 */
export class DroneView {
  /** This drone's colour (droneColours.ts): trail, planned path and stops, map dot. */
  private readonly colour: string
  private readonly viewer: Viewer
  private readonly buffer = new StateBuffer()
  /**
   * The drone model as primitives built once in the body frame and moved with one matrix
   * per frame: the body (everything that doesn't move), each propeller (spinning), and the
   * propeller blur discs (fading). Entities with per-frame positions had their geometry
   * rebuilt every frame: ~70 parts a drone took most of each frame.
   */
  private readonly parts: Part[] = []
  private body!: Primitive
  private blur!: Primitive
  private readonly props: Prop[] = []
  private blurAlpha = -1
  /** Propellers: angle so far, and speed as a fraction of full (eases up when armed, down when not). */
  private rotorAngle = 0
  private rotorSpeed = 0
  private rotorAt = performance.now()
  private readonly others: Entity[] = []
  private readonly trail: Cartesian3[] = []
  private lastTrailAt = -Infinity
  private readonly dronePosition = new Cartesian3()
  private groundPosition: Cartesian3 | undefined
  private current: DroneState | null = null
  /** When (performance.now) the pose below was computed; recomputed once per frame. */
  private poseAt = -Infinity
  private hasPose = false
  /** Shown at all: a drone that's turned off is hidden (see setVisible). */
  private visible = true
  /** The trail is shown (Settings → Flight trail). */
  private trailShown = true
  /** Camera offset from the drone in its local east-north-up frame (metres). */
  private orbit: Cartesian3 | null = null
  /** Smoothed drone heading the orbit was last turned to. */
  private orbitHeadingDeg = 0
  private lastFrameAt = performance.now()
  private lastHudAt = 0
  private aglM: number | null = null
  /** The last ground height sampled under the drone, and where and when (see GROUND_RESAMPLE_M). */
  private ground: { lon: number; lat: number; heightM: number; at: number } | null = null
  private lastGroundSampleAt = -Infinity
  private readonly hudListeners = new Set<(h: HudInfo | null) => void>()
  private readonly targetListeners = new Set<(t: FlyToTarget | null) => void>()
  private target: FlyToTarget | null = null
  private crashSite: { site: CrashSite; at: number } | null = null
  private readonly targetPosition = new Cartesian3()
  /** targetPosition is valid for the current frame (computed with the pose). */
  private hasTargetPosition = false
  /** A planned route, before it's flown. */
  private preview: RoutePreview | null = null
  /** The preview's path for the current frame. */
  private previewPath: Cartesian3[] = []
  private previewMarkers: Entity[] = []
  private previewLabels: HtmlLabel[] = []
  private readonly cleanups: (() => void)[] = []
  private unsubscribeSource: (() => void) | undefined
  private source: DroneSource | undefined
  private destroyed = false
  /** Prefix for this drone's entity ids (several drones share the scene). */
  private readonly idPrefix: string
  /** This drone drives the camera (the one being viewed). */
  private follow: boolean

  /**
   * `id` and `name`: which drone (for entity ids, and a name label over it when there are
   * several); `follow`: whether its chase camera drives the view (see setFollow).
   */
  constructor(viewer: Viewer, source: DroneSource, options: { id?: number; name?: () => string; follow?: boolean } = {}) {
    this.viewer = viewer
    this.colour = droneColour(options.id)
    this.idPrefix = options.id === undefined ? '' : `d${options.id}:`
    this.follow = options.follow ?? true
    // Mouse: drag rotates around the drone, scroll zooms. No panning away from it.
    const controller = viewer.scene.screenSpaceCameraController
    controller.enableInputs = true
    controller.enableTranslate = false
    controller.enableLook = false
    controller.minimumZoomDistance = MIN_ZOOM_M
    controller.maximumZoomDistance = MAX_ZOOM_M
    // Zoom through buildings: Cesium normally picks the surface under the screen centre
    // and slows the zoom to a stop at it, so a building between the camera and the drone
    // blocks zooming in. With no picking, zoom steps scale with the distance to the drone.
    controller.minimumPickingTerrainHeight = 0
    controller.minimumPickingTerrainDistanceWithInertia = 0
    this.buildModel()
    this.buildOverlays()
    if (options.name) this.buildNameLabel(options.name)

    this.setSource(source)
    this.cleanups.push(viewer.scene.preRender.addEventListener(() => this.onFrame()))
  }

  /** Placed from a state and drawn (its model's primitives are ready): the loading screen waits for this. */
  isDrawn(): boolean {
    return this.hasPose && this.body.ready
  }

  /** Show or hide the drone and everything drawn for it (a drone that's turned off is hidden). */
  setVisible(on: boolean) {
    if (on === this.visible) return
    this.visible = on
    for (const e of this.previewMarkers) e.show = on
    this.viewer.scene.requestRender()
  }

  /** Set where the drone's state comes from. Clears the trail. */
  setSource(source: DroneSource) {
    if (source === this.source) return
    this.unsubscribeSource?.()
    this.source = source
    this.buffer.clear()
    this.clearTrail()
    this.aglM = null
    this.groundPosition = undefined
    this.ground = null
    if (source.latest) this.buffer.push(source.latest, performance.now())
    this.unsubscribeSource = source.subscribe((s) => this.buffer.push(s, performance.now()))
  }

  /**
   * Whether this drone's chase camera drives the view. Only the drone being viewed follows;
   * switching to another starts its camera behind it.
   */
  setFollow(on: boolean) {
    if (on === this.follow) return
    this.follow = on
    this.orbit = null
    if (!on && !this.viewer.isDestroyed()) this.viewer.camera.lookAtTransform(Matrix4.IDENTITY)
  }

  /** ~5 times a second: the interpolated state plus height above ground. */
  onHud(listener: (h: HudInfo | null) => void) {
    this.hudListeners.add(listener)
    return () => void this.hudListeners.delete(listener)
  }

  /**
   * The drone hit a building: from now on draw it falling from the impact point
   * (tumbling) and lying at the foot of the wall, instead of where the source says.
   * PX4's physics doesn't know about the building, so its own position would be inside it.
   */
  crash(site: CrashSite) {
    // Land on what's actually below in the 3D scene (e.g. a podium roof), not the street
    // level from the City data, which could be inside a lower part of the building.
    const exclude = this.notGround()
    const below = this.viewer.scene.sampleHeightSupported
      ? this.viewer.scene.sampleHeight(Cartographic.fromDegrees(site.lon, site.lat), exclude)
      : undefined
    if (below !== undefined) {
      const belowAmslM = below - TORONTO_GEOID_OFFSET_M
      if (belowAmslM < site.altAmslM - 0.5) site = { ...site, groundAmslM: belowAmslM }
    }
    this.crashSite = { site, at: performance.now() }
    this.target = null
    for (const listener of this.targetListeners) listener(null)
    this.poseAt = -Infinity
  }

  clearCrash() {
    this.crashSite = null
    this.buffer.clear()
    this.clearTrail()
    this.poseAt = -Infinity
  }

  get crashed() {
    return this.crashSite !== null
  }

  /** Show where the drone is flying to; cleared automatically on arrival. */
  setTarget(target: FlyToTarget | null) {
    this.target = target
    this.hasTargetPosition = false
    this.poseAt = -Infinity // recompute (including the target position) before the next draw
    for (const listener of this.targetListeners) listener(target)
  }

  /** Show a planned route (dashed, in the drone's colour): while planning, and the stops still to come in flight. */
  setPreview(preview: RoutePreview | null) {
    this.preview = preview
    this.previewPath = []
    this.poseAt = -Infinity
    for (const e of this.previewMarkers) this.viewer.entities.remove(e)
    for (const l of this.previewLabels) l.remove()
    const markers = preview?.markers ?? []
    this.previewMarkers = markers.map((m, i) =>
      this.viewer.entities.add({ id: this.eid(`drone-route-stop-${i}`), ...markerGraphics(m.lat, m.lon, this.colour) }),
    )
    this.previewLabels = markers.map((m) => {
      const at = this.markerPoint(m.lon, m.lat)
      return addHtmlLabel(this.viewer, { position: () => (this.visible ? at() : undefined), text: m.label, offsetPx: MARKER_LABEL_OFFSET_PX })
    })
  }

  onTargetChange(listener: (t: FlyToTarget | null) => void) {
    this.targetListeners.add(listener)
    return () => void this.targetListeners.delete(listener)
  }

  setTrailVisible(show: boolean) {
    this.trailShown = show
  }

  clearTrail() {
    this.trail.length = 0
    this.lastTrailAt = -Infinity
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.unsubscribeSource?.()
    this.cleanups.forEach((fn) => fn())
    if (!this.viewer.isDestroyed()) {
      if (this.follow) this.viewer.camera.lookAtTransform(Matrix4.IDENTITY) // release the camera
      for (const e of [...this.others, ...this.previewMarkers]) this.viewer.entities.remove(e)
      for (const l of this.previewLabels) l.remove()
      for (const p of this.modelPrimitives()) {
        MODEL_PRIMITIVES.delete(p)
        this.viewer.scene.primitives.remove(p)
      }
    }
    this.hudListeners.clear()
    this.targetListeners.clear()
  }

  // --- per frame -------------------------------------------------------------

  /**
   * Computes the drone's pose for this frame, once. Called lazily by the entity
   * callbacks (which Cesium evaluates before preRender) and by onFrame, so the
   * model and the camera always use the same pose: no one-frame lag or shake.
   */
  private updatePose() {
    // Keyed on wall-clock time, not the scene clock: with no timeline the scene clock
    // doesn't advance, so every frame would look like the same frame. Entity callbacks
    // and preRender for one frame run within a few ms; frames are ~16 ms apart.
    const now = performance.now()
    if (now - this.poseAt < POSE_REUSE_MS) return
    this.poseAt = now

    const live = this.buffer.sample(now)
    const state = this.crashSite ? crashState(this.crashSite.site, now - this.crashSite.at, live) : live
    this.current = state
    this.hasPose = state !== null
    if (!state) return

    Cartesian3.fromDegrees(state.lon, state.lat, state.altAmslM + TORONTO_GEOID_OFFSET_M, Ellipsoid.WGS84, this.dronePosition)
    const hpr = new HeadingPitchRoll(
      CesiumMath.toRadians(state.headingDeg),
      CesiumMath.toRadians(state.pitchDeg),
      CesiumMath.toRadians(state.rollDeg),
    )
    const frame = Transforms.headingPitchRollToFixedFrame(this.dronePosition, hpr, Ellipsoid.WGS84, NORTH_WEST_UP)
    // Propellers spin while armed (not once crashed: the motors are cut), easing up and down.
    const dt = Math.min(0.1, (now - this.rotorAt) / 1000)
    this.rotorAt = now
    const spinning = state.armed && !this.crashSite
    this.rotorSpeed = Math.max(0, Math.min(1, this.rotorSpeed + (spinning ? 1 : -1) * ROTOR_SPIN_UP_PER_S * dt))
    this.rotorAngle = (this.rotorAngle + this.rotorSpeed * ROTOR_SPIN_RAD_S * dt) % (2 * Math.PI)
    Matrix4.clone(frame, this.body.modelMatrix)
    Matrix4.clone(frame, this.blur.modelMatrix)
    const spinQ = new Quaternion()
    const turned = new Quaternion()
    const local = new Matrix4()
    for (const prop of this.props) {
      Quaternion.fromAxisAngle(Cartesian3.UNIT_Z, prop.spin.phase + prop.spin.direction * this.rotorAngle, spinQ)
      Quaternion.multiply(prop.rotation, spinQ, turned)
      Matrix4.multiplyByMatrix3(prop.local, Matrix3.fromQuaternion(turned), local)
      Matrix4.multiply(frame, local, prop.primitive.modelMatrix)
    }
    this.updateBlur()

    // Fly-to target, drawn at the drone's height so the line shows the path it will fly.
    // Computed here (not in onFrame) because Cesium reads the line's positions before preRender.
    this.hasTargetPosition = this.target !== null
    if (this.target) {
      Cartesian3.fromDegrees(this.target.lon, this.target.lat, state.altAmslM + TORONTO_GEOID_OFFSET_M, Ellipsoid.WGS84, this.targetPosition)
    }
    this.previewPath = this.preview ? previewPath(this.preview, state, this.dronePosition) : []
  }

  private onFrame() {
    if (this.destroyed) return
    const now = performance.now()
    const dt = Math.min((now - this.lastFrameAt) / 1000, 0.1)
    this.lastFrameAt = now

    this.updatePose()
    const state = this.current
    const shown = this.hasPose && this.visible
    for (const p of this.modelPrimitives()) p.show = shown
    for (const e of this.others) e.show = e.id === this.eid('drone-trail') ? this.visible && this.trailShown : shown
    if (!state) {
      // No data (e.g. PX4 selected but not running): clear the HUD rather than show stale numbers.
      if (now - this.lastHudAt >= HUD_INTERVAL_MS) {
        this.lastHudAt = now
        for (const listener of this.hudListeners) listener(null)
      }
      return
    }

    // Trail: a point every TRAIL_INTERVAL_MS of flight time while airborne (not while falling).
    if (!this.crashSite && state.inAir && state.timeMs - this.lastTrailAt >= TRAIL_INTERVAL_MS) {
      this.trail.push(Cartesian3.clone(this.dronePosition))
      if (this.trail.length > TRAIL_MAX_POINTS) this.trail.shift()
      this.lastTrailAt = state.timeMs
    }
    if (!this.crashSite && state.timeMs < this.lastTrailAt) this.clearTrail() // source restarted

    if (this.follow) this.updateCamera(state, dt)

    if (this.target) {
      const remaining = distanceM(state.lon, state.lat, this.target.lon, this.target.lat)
      if (remaining < TARGET_REACHED_M && state.groundSpeedMs < 1) this.setTarget(null)
    }

    if (now - this.lastHudAt >= HUD_INTERVAL_MS) {
      this.lastHudAt = now
      this.sampleGround(state, now)
      const info: HudInfo = {
        state,
        aglM: this.aglM,
        distanceFromHomeM: distanceM(state.lon, state.lat, state.home.lon, state.home.lat),
      }
      for (const listener of this.hudListeners) listener(info)
    }
  }

  /** Chase camera: orbit the drone at the user's offset, swinging round as it turns. */
  private updateCamera(state: DroneState, dt: number) {
    const camera = this.viewer.camera
    const frame = Transforms.eastNorthUpToFixedFrame(this.dronePosition)

    if (!this.orbit) {
      // First view: behind and a little above the drone.
      camera.cancelFlight()
      this.orbitHeadingDeg = state.headingDeg
      const h = CesiumMath.toRadians(state.headingDeg)
      const p = CesiumMath.toRadians(-CHASE_PITCH_DEG)
      const flat = CHASE_RANGE_M * Math.cos(p)
      this.orbit = new Cartesian3(-Math.sin(h) * flat, -Math.cos(h) * flat, CHASE_RANGE_M * Math.sin(p))
    } else {
      // Keep whatever angle/zoom the user has dragged to (camera.position is in the drone's local frame)…
      if (!Matrix4.equals(camera.transform, Matrix4.IDENTITY)) Cartesian3.clone(camera.position, this.orbit)
      // …and turn it with the drone, smoothly, so the view stays behind it.
      const heading = lerpAngleDeg(this.orbitHeadingDeg, state.headingDeg, 1 - Math.exp(-dt * 2.5))
      const delta = CesiumMath.toRadians(((((heading - this.orbitHeadingDeg) % 360) + 540) % 360) - 180)
      this.orbitHeadingDeg = heading
      if (delta !== 0) {
        // Compass headings turn clockwise, i.e. negative about the local up axis.
        const { x, y } = this.orbit
        this.orbit.x = x * Math.cos(delta) + y * Math.sin(delta)
        this.orbit.y = -x * Math.sin(delta) + y * Math.cos(delta)
      }
    }
    camera.lookAtTransform(frame, this.orbit)
  }

  /**
   * What a ground sample must look through: everything in the viewer's own entity
   * collection, which holds only drawn overlays (every drone's model, trail, height line,
   * label and route markers, and the search pin), never the ground. Excluding only this
   * drone's own let another drone's trail overhead pass for the ground.
   */
  private notGround(): (Entity | Primitive)[] {
    return [...this.viewer.entities.values, ...MODEL_PRIMITIVES]
  }

  /** Height above the ground and the altitude line's foot, sampling the ground only when needed. */
  private sampleGround(state: DroneState, now: number) {
    const scene = this.viewer.scene
    const g = this.ground
    const fresh =
      g !== null && now - g.at < GROUND_MAX_AGE_MS && distanceM(state.lon, state.lat, g.lon, g.lat) < GROUND_RESAMPLE_M
    const due = this.follow || now - this.lastGroundSampleAt >= GROUND_INTERVAL_OTHER_MS
    if (!fresh && due && scene.sampleHeightSupported) {
      this.lastGroundSampleAt = now
      const heightM = scene.sampleHeight(Cartographic.fromDegrees(state.lon, state.lat), this.notGround())
      // Before the tiles below have loaded a sample can come back wildly off (tens of km): not kept.
      const plausible = heightM !== undefined && heightM > GROUND_MIN_M && heightM < GROUND_MAX_M
      this.ground = plausible ? { lon: state.lon, lat: state.lat, heightM, at: now } : null
    }
    const ground = this.ground
    if (!ground) {
      this.aglM = null
      this.groundPosition = undefined
      return
    }
    this.aglM = state.altAmslM + TORONTO_GEOID_OFFSET_M - ground.heightM
    this.groundPosition = Cartesian3.fromDegrees(state.lon, state.lat, ground.heightM)
  }

  // --- scene objects ---------------------------------------------------------

  /**
   * The drone, styled on a DJI Matrice 200-series (M210 V2) industrial quadcopter, in its
   * local frame (x forward, y left, z up; metres before VISUAL_SCALE, origin at the feet so
   * it stands on the ground when landed): a compact matte-black body with a GPS puck on top
   * and two batteries underneath, tube arms with folding joints out to tall motor pods,
   * long two-blade propellers, tall splayed landing legs on skids with round feet, and two
   * cameras hanging under the front on a gimbal plate (a round zoom camera and a boxy
   * thermal one). The LEDs under the motors are red at the front and green at the back,
   * as on the real one, so the heading reads from any angle. The propellers spin while
   * armed, with a faint disc as motion blur.
   */
  private buildModel() {
    const s = VISUAL_SCALE
    const css = (c: string, a = 1) => Color.fromCssColorString(c).withAlpha(a)
    const vertexFormat = PerInstanceColorAppearance.VERTEX_FORMAT
    const box = (x: number, y: number, z: number, colour: Color) => ({
      geometry: BoxGeometry.fromDimensions({ dimensions: new Cartesian3(x * s, y * s, z * s), vertexFormat }),
      colour,
    })
    const disc = (radius: number, length: number, colour: Color) => ({
      geometry: new CylinderGeometry({ length: length * s, topRadius: radius * s, bottomRadius: radius * s, slices: 24, vertexFormat }),
      colour,
    })
    const ball = (radius: number, colour: Color) => ({
      geometry: new EllipsoidGeometry({ radii: new Cartesian3(radius * s, radius * s, radius * s), stackPartitions: 8, slicePartitions: 8, vertexFormat }),
      colour,
    })
    const yaw = (deg: number) => Quaternion.fromAxisAngle(Cartesian3.UNIT_Z, CesiumMath.toRadians(deg))
    const pitch = (deg: number) => Quaternion.fromAxisAngle(Cartesian3.UNIT_Y, CesiumMath.toRadians(deg))
    const I = Quaternion.IDENTITY
    // Body centre height above the feet.
    const H = 0.15
    const at = (x: number, y: number, z: number) => new Cartesian3(x, y, z + H)
    /** A round tube from `a` to `b` (cylinders run along z: turn z onto the tube). */
    const rod = (id: string, a: [number, number, number], b: [number, number, number], radius: number, colour: Color) => {
      const from = at(...a)
      const d = Cartesian3.subtract(at(...b), from, new Cartesian3())
      const length = Cartesian3.magnitude(d)
      Cartesian3.normalize(d, d)
      const axis = Cartesian3.cross(Cartesian3.UNIT_Z, d, new Cartesian3())
      const turn =
        Cartesian3.magnitude(axis) < 1e-9
          ? I
          : Quaternion.fromAxisAngle(Cartesian3.normalize(axis, axis), Math.acos(Math.max(-1, Math.min(1, d.z))))
      const mid = Cartesian3.add(from, Cartesian3.multiplyByScalar(d, length / 2, new Cartesian3()), new Cartesian3())
      this.addPart(id, mid, turn, disc(radius, length, colour))
    }

    const black = css('#1b1c1f')
    const body = css('#2a2d32')
    const cover = css('#383c42')
    const metal = css('#4b5058')
    const glass = css('#1e3a4a')

    // Body: core, top cover with vents and the GPS puck, a dark sensor strip at the front.
    this.addPart('drone-body', at(0, 0, 0), I, box(0.17, 0.12, 0.05, body))
    this.addPart('drone-cover', at(-0.005, 0, 0.031), I, box(0.15, 0.1, 0.012, cover))
    for (const [k, y] of [-0.03, -0.015, 0, 0.015, 0.03].entries()) {
      this.addPart(`drone-vent-${k}`, at(0.03, y, 0.038), I, box(0.05, 0.006, 0.003, black))
    }
    this.addPart('drone-gps', at(-0.04, 0, 0.042), I, disc(0.026, 0.012, metal))
    this.addPart('drone-front', at(0.086, 0, 0.004), I, box(0.004, 0.09, 0.024, black))
    for (const y of [0.025, -0.025]) this.addPart(`drone-sensor-${y}`, at(0.089, y, 0.004), pitch(90), disc(0.007, 0.004, glass))

    // Two batteries side by side underneath.
    for (const y of [0.019, -0.019]) {
      this.addPart(`drone-battery-${y}`, at(-0.015, y, -0.042), I, box(0.12, 0.034, 0.034, black))
    }

    // Gimbal plate under the front, with the two cameras hanging from it: a round zoom
    // camera (big lens) on the right, a boxy thermal camera (two lenses) on the left.
    this.addPart('drone-gimbal-plate', at(0.06, 0, -0.05), I, box(0.05, 0.16, 0.006, metal))
    for (const [name, y] of [['zoom', -0.045], ['thermal', 0.045]] as const) {
      this.addPart(`drone-gimbal-${name}`, at(0.065, y, -0.068), I, box(0.012, 0.012, 0.03, black))
    }
    this.addPart('drone-cam-zoom', at(0.07, -0.045, -0.098), pitch(90), disc(0.026, 0.05, body))
    this.addPart('drone-lens-zoom', at(0.096, -0.045, -0.098), pitch(90), disc(0.019, 0.004, glass))
    this.addPart('drone-cam-thermal', at(0.07, 0.045, -0.098), I, box(0.045, 0.06, 0.04, body))
    for (const y of [0.031, 0.059]) {
      this.addPart(`drone-lens-thermal-${y}`, at(0.094, y, -0.098), pitch(90), disc(0.009, 0.004, glass))
    }

    // Arms (X frame): tubes from the body, a folding joint near it, out to the motor pods.
    const r = 0.163
    const motors = [
      ['fl', r, r, '#ff3b30', -1, 0],
      ['fr', r, -r, '#ff3b30', 1, 45],
      ['bl', -r, r, '#34c759', 1, 90],
      ['br', -r, -r, '#34c759', -1, 135],
    ] as const
    for (const [name, x, y] of motors) {
      const ux = Math.sign(x)
      const uy = Math.sign(y)
      rod(`drone-arm-${name}`, [ux * 0.06, uy * 0.045, 0.008], [x, y, 0.02], 0.011, black)
      this.addPart(`drone-joint-${name}`, at(ux * 0.075, uy * 0.06, 0.01), yaw(Math.atan2(y, x) * (180 / Math.PI)), box(0.034, 0.03, 0.03, body))
    }

    // Motor pods: a tall housing through the arm's end, the motor bell on top, and below
    // the arm a tail with the LED. Diagonal pairs turn the same way (front-left and
    // back-right clockwise, the others anticlockwise), as on a real quad.
    for (const [name, x, y, led, direction, phase] of motors) {
      this.addPart(`drone-pod-${name}`, at(x, y, 0.025), I, disc(0.021, 0.045, body))
      this.addPart(`drone-bell-${name}`, at(x, y, 0.054), I, disc(0.024, 0.014, metal))
      this.addPart(`drone-tail-${name}`, at(x, y, -0.02), I, disc(0.014, 0.045, black))
      this.addPart(`drone-led-${name}`, at(x, y, -0.044), I, disc(0.012, 0.006, css(led)))
      this.addPart(`drone-hub-${name}`, at(x, y, 0.064), I, disc(0.01, 0.008, black))
      this.addPart(`drone-prop-${name}`, at(x, y, 0.066), I, box(0.23, 0.022, 0.004, css('#111214')), {
        direction,
        phase: CesiumMath.toRadians(phase),
      })
      this.addPart(`drone-blur-${name}`, at(x, y, 0.066), I, disc(0.115, 0.002, BLUR_COLOUR), undefined, true)
    }

    // Landing gear: on each side a front and a back leg from the body, splayed outwards,
    // down to a skid with round feet.
    for (const side of [1, -1] as const) {
      const yTop = side * 0.05
      const yFoot = side * 0.11
      for (const x of [0.045, -0.045]) {
        rod(`drone-leg-${side}-${x}`, [x, yTop, -0.02], [x * 1.6, yFoot, -H + 0.008], 0.007, black)
      }
      rod(`drone-skid-${side}`, [0.1, yFoot, -H + 0.008], [-0.1, yFoot, -H + 0.008], 0.007, black)
      for (const x of [0.1, -0.1]) this.addPart(`drone-foot-${side}-${x}`, at(x, yFoot, -H + 0.008), I, ball(0.011, black))
    }
    this.buildPrimitives()
  }

  /** The parts as primitives: the body, each propeller, and the blur discs (see `parts`). */
  private buildPrimitives() {
    const localMatrix = (p: Part) =>
      Matrix4.fromTranslationQuaternionRotationScale(
        Cartesian3.multiplyByScalar(p.offset, VISUAL_SCALE, new Cartesian3()),
        p.rotation,
        new Cartesian3(1, 1, 1),
      )
    const instance = (p: Part, modelMatrix: Matrix4) =>
      new GeometryInstance({
        id: p.id,
        geometry: p.geometry,
        modelMatrix,
        attributes: { color: ColorGeometryInstanceAttribute.fromColor(p.colour) },
      })
    const add = (instances: GeometryInstance[], translucent: boolean) => {
      const primitive = this.viewer.scene.primitives.add(
        new Primitive({
          geometryInstances: instances,
          appearance: new PerInstanceColorAppearance({ translucent, closed: true }),
          asynchronous: false,
          show: false,
          modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
        }),
      ) as Primitive
      MODEL_PRIMITIVES.add(primitive)
      return primitive
    }
    this.body = add(this.parts.filter((p) => !p.spin && !p.blur).map((p) => instance(p, localMatrix(p))), false)
    this.blur = add(this.parts.filter((p) => p.blur).map((p) => instance(p, localMatrix(p))), true)
    for (const p of this.parts.filter((q) => q.spin)) {
      this.props.push({
        primitive: add([instance(p, Matrix4.clone(Matrix4.IDENTITY))], false),
        local: Matrix4.fromTranslation(Cartesian3.multiplyByScalar(p.offset, VISUAL_SCALE, new Cartesian3())),
        rotation: p.rotation,
        spin: p.spin!,
      })
    }
  }

  private modelPrimitives(): Primitive[] {
    return [this.body, this.blur, ...this.props.map((p) => p.primitive)]
  }

  /** Propeller blur: as see-through as the rotors are slow (invisible when stopped). */
  private updateBlur() {
    const alpha = Math.round(25 * this.rotorSpeed) / 100
    if (alpha === this.blurAlpha || !this.blur.ready) return
    this.blurAlpha = alpha
    const value = ColorGeometryInstanceAttribute.toValue(BLUR_COLOUR.withAlpha(alpha))
    for (const p of this.parts) {
      if (p.blur) this.blur.getGeometryInstanceAttributes(p.id).color = value
    }
  }

  private addPart(
    id: string,
    offset: Cartesian3,
    rotation: Quaternion,
    shape: { geometry: PartGeometry; colour: Color },
    spin?: Part['spin'],
    blur = false,
  ) {
    this.parts.push({ id: this.eid(id), ...shape, offset, rotation, spin, blur })
  }

  /** For entity callbacks: true once this frame's pose exists (undefined position hides the entity). */
  private poseFor(): true | undefined {
    this.updatePose()
    return this.hasPose ? true : undefined
  }

  private buildOverlays() {
    const entities = this.viewer.entities
    // Flight path.
    this.others.push(
      entities.add({
        id: this.eid('drone-trail'),
        polyline: {
          positions: new CallbackProperty(() => this.trail, false),
          width: 3,
          material: Color.fromCssColorString(this.colour).withAlpha(0.85),
        },
      }),
    )
    // Dashed line straight down to the ground: shows height at a glance.
    this.others.push(
      entities.add({
        id: this.eid('drone-altitude-line'),
        polyline: {
          positions: new CallbackProperty(
            () => (this.poseFor() && this.groundPosition ? [this.dronePosition, this.groundPosition] : []),
            false,
          ),
          width: 1.5,
          material: new PolylineDashMaterialProperty({ color: Color.WHITE.withAlpha(0.8), dashLength: 12 }),
        },
      }),
    )
    // Fly-to destination: a ring on the ground plus a dashed line from the drone (blue).
    this.addTargetOverlay(
      'drone-target',
      '#4cc9f0',
      () => this.target,
      () => (this.hasTargetPosition ? [this.dronePosition, this.targetPosition] : []),
      'Fly to',
    )
    // A planned route: markers in the drone's colour (see setPreview) and a dashed line along the path it will fly.
    this.others.push(
      entities.add({
        id: this.eid('drone-route-preview-line'),
        polyline: {
          positions: new CallbackProperty(() => (this.poseFor() ? this.previewPath : []), false),
          width: 2,
          material: new PolylineDashMaterialProperty({ color: Color.fromCssColorString(this.colour), dashLength: 16 }),
        },
      }),
    )
    // A dot that stays visible from far away, when the model itself is too small to see.
    this.others.push(
      entities.add({
        id: this.eid('drone-marker'),
        position: new CallbackPositionProperty(() => this.poseFor() && this.dronePosition, false),
        point: {
          pixelSize: 9,
          color: Color.fromCssColorString(this.colour),
          outlineColor: Color.WHITE,
          outlineWidth: 2,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          distanceDisplayCondition: new DistanceDisplayCondition(250, Number.POSITIVE_INFINITY),
        },
      }),
    )
  }

  private eid(id: string) {
    return this.idPrefix + id
  }

  /** The drone's name floating above it, to tell several apart. */
  /** The drone's name over it (an HTML label: see htmlLabels.ts). */
  private buildNameLabel(name: () => string) {
    const label = addHtmlLabel(this.viewer, {
      position: () => (this.visible && this.poseFor() ? this.dronePosition : undefined),
      text: name,
      offsetPx: NAME_OFFSET_PX,
    })
    this.cleanups.push(label.remove)
  }

  /** Where a marker's label goes: on the surface at lon/lat, at home's ground height until that's sampled. */
  private markerPoint(lon: number, lat: number): () => Cartesian3 | undefined {
    const home = this.current?.home.altAmslM
    return groundPoint(this.viewer, lon, lat, this.notGround(), home === undefined ? undefined : home + TORONTO_GEOID_OFFSET_M)
  }

  /** A destination ring + label on the ground, and a dashed line from the drone to it at the drone's height. */
  private addTargetOverlay(
    id: string,
    css: string,
    get: () => FlyToTarget | null,
    linePositions: () => Cartesian3[],
    prefix: string,
  ) {
    const colour = Color.fromCssColorString(css)
    const entities = this.viewer.entities
    const marker = markerGraphics(0, 0, css)
    // The label's point on the surface, sampled again only when the target moves.
    let at: { lat: number; lon: number; point: () => Cartesian3 | undefined } | null = null
    const label = addHtmlLabel(this.viewer, {
      position: () => {
        const t = get()
        if (!t || !this.visible || !this.hasPose) return undefined
        if (!at || at.lat !== t.lat || at.lon !== t.lon) at = { lat: t.lat, lon: t.lon, point: this.markerPoint(t.lon, t.lat) }
        return at.point()
      },
      text: () => {
        const t = get()
        return t ? `${prefix}: ${t.label}` : ''
      },
      offsetPx: MARKER_LABEL_OFFSET_PX,
    })
    this.cleanups.push(label.remove)
    this.others.push(
      entities.add({
        id: this.eid(id),
        position: new CallbackPositionProperty(() => {
          const t = get()
          return t ? Cartesian3.fromDegrees(t.lon, t.lat) : undefined
        }, false),
        point: marker.point,
      }),
      entities.add({
        id: this.eid(`${id}-line`),
        polyline: {
          positions: new CallbackProperty(() => (this.poseFor() && get() ? linePositions() : []), false),
          width: 2,
          material: new PolylineDashMaterialProperty({ color: colour, dashLength: 16 }),
        },
      }),
    )
  }
}

/** A planned route's path for this frame, from the drone (or its first point) through each point. */
function previewPath(p: RoutePreview, state: DroneState, dronePosition: Cartesian3): Cartesian3[] {
  const toCartesian = (pt: PreviewPoint) =>
    'atDrone' in pt
      ? Cartesian3.fromDegrees(state.lon, state.lat, state.home.altAmslM + pt.relAltM + TORONTO_GEOID_OFFSET_M)
      : Cartesian3.fromDegrees(pt.lon, pt.lat, state.home.altAmslM + pt.relAltM + TORONTO_GEOID_OFFSET_M)
  const path = p.path.map(toCartesian)
  return p.fromDrone ? [Cartesian3.clone(dronePosition), ...path] : path
}

/** A ring on the ground (fly-to target, route stops); its label is HTML (see markerPoint). */
function markerGraphics(lat: number, lon: number, css: string) {
  const colour = Color.fromCssColorString(css)
  return {
    position: Cartesian3.fromDegrees(lon, lat),
    point: {
      pixelSize: 16,
      color: colour.withAlpha(0.25),
      outlineColor: colour,
      outlineWidth: 3,
      heightReference: HeightReference.CLAMP_TO_GROUND,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  }
}
