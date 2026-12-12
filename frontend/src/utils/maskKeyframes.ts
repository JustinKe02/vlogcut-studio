import type { MaskKeyframe, MaskSettings } from '../types'

export interface EvaluatedMask extends MaskSettings {
  type: MaskSettings['type']
  center_x: number
  center_y: number
  size: number
  angle: number
  feather: number
  invert: boolean
}

export const DEFAULT_MASK: EvaluatedMask = {
  type: 'none',
  center_x: 0.5,
  center_y: 0.5,
  size: 0.55,
  angle: 0,
  feather: 0.08,
  invert: false,
}

/**
 * Interpolate MaskSettings (including optional MaskKeyframe[]) at clip-local time (in seconds).
 * Matches backend FFmpeg `_build_mask_and_chromakey_filter` piecewise-linear interpolation 1:1.
 */
export function evaluateMaskAtLocalTime(mask: MaskSettings | undefined, localTime: number): EvaluatedMask {
  if (!mask || mask.type === 'none') {
    return { ...DEFAULT_MASK, ...(mask || {}), type: 'none' }
  }
  const kfs = mask.keyframes
  if (!kfs || kfs.length === 0) {
    return {
      ...DEFAULT_MASK,
      ...mask,
    }
  }
  const sorted: MaskKeyframe[] = [...kfs].sort((a, b) => a.time - b.time)
  if (sorted.length === 1 || localTime <= sorted[0].time) {
    const k = sorted[0]
    return {
      ...mask,
      points: k.points?.length ? k.points : mask.points,
      center_x: k.center_x,
      center_y: k.center_y,
      size: k.size,
      angle: k.angle,
      feather: k.feather,
    }
  }
  const last = sorted[sorted.length - 1]
  if (localTime >= last.time) {
    return {
      ...mask,
      points: last.points?.length ? last.points : mask.points,
      center_x: last.center_x,
      center_y: last.center_y,
      size: last.size,
      angle: last.angle,
      feather: last.feather,
    }
  }
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]
    const b = sorted[i + 1]
    if (localTime >= a.time && localTime <= b.time) {
      const span = Math.max(1e-4, b.time - a.time)
      const t = Math.max(0, Math.min(1, (localTime - a.time) / span))
      return {
        ...mask,
        points: a.points?.length && a.points.length === b.points?.length ? a.points.map((p, j) => {
          const q = b.points![j]
          return { x: p.x + (q.x-p.x)*t, y: p.y + (q.y-p.y)*t,
            dx: p.dx + (q.dx-p.dx)*t, dy: p.dy + (q.dy-p.dy)*t }
        }) : mask.points,
        center_x: a.center_x + (b.center_x - a.center_x) * t,
        center_y: a.center_y + (b.center_y - a.center_y) * t,
        size: a.size + (b.size - a.size) * t,
        angle: a.angle + (b.angle - a.angle) * t,
        feather: a.feather + (b.feather - a.feather) * t,
      }
    }
  }
  return { ...DEFAULT_MASK, ...mask }
}
