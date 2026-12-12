export type Axis = 'x' | 'y'
export interface Guide { axis: Axis; position: number }
export interface MonitorView {
  scale: number
  panX: number
  panY: number
  hand: boolean
  rulers: boolean
  guides: boolean
  grid: boolean
  safeArea: boolean
  lockGuides: boolean
  lines: Guide[]
}

export const initialView = (): MonitorView => ({
  scale: 1, panX: 0, panY: 0, hand: false, rulers: false, guides: false,
  grid: false, safeArea: false, lockGuides: false, lines: [],
})

export const levels = [.25, .5, .75, 1, 1.25, 1.5, 2, 3, 4]
export const boundPan = (value: number, scale: number) =>
  scale <= 1 ? 0 : Math.min((scale-1)/2, Math.max((1-scale)/2, value))

// Pan values are normalized to the fitted picture, so resizing or entering
// fullscreen keeps the same source point at the viewport center.
export function zoomed(view: MonitorView, direction: -1 | 0 | 1, anchor?: { x: number; y: number }) {
  const index = Math.max(0, levels.indexOf(view.scale))
  const scale = direction ? levels[Math.max(0, Math.min(index+direction, levels.length-1))] : 1
  const move = (pan: number, at?: number) => boundPan(
    at == null ? pan * scale / view.scale : pan + (at-.5)*(view.scale-scale), scale)
  return { ...view, scale, panX:move(view.panX,anchor?.x), panY:move(view.panY,anchor?.y), hand:scale > 1 && view.hand }
}

export function snapPosition(value: number, axis: Axis, pixels: number, view: MonitorView, free: boolean) {
  if (free || !pixels) return value
  const candidates = [.5]
  if (view.guides) for (const line of view.lines) if (line.axis === axis) candidates.push(line.position)
  if (view.grid) candidates.push(1/3, 2/3)
  if (view.safeArea) candidates.push(.05, .1, .9, .95)
  const best = candidates.reduce((a,b) => Math.abs(a-value) <= Math.abs(b-value) ? a : b)
  return Math.abs(value-best) <= Math.min(.025, 9 / pixels) ? best : value
}
