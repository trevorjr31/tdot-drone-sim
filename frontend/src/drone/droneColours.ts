/**
 * Each drone's colour: its trail, its planned path and stops, its dot on the map and its
 * swatch in the drone picker, so several drones' missions can be told apart at a glance.
 */
const COLOURS: Record<number, string> = {
  1: '#0a84ff', // blue
  2: '#ff9f0a', // orange
  3: '#30d158', // green
}

/** A drone's colour (CSS); a neutral grey for a drone without one of its own. */
export function droneColour(id: number | undefined): string {
  return (id !== undefined && COLOURS[id]) || '#d1d1d6'
}
