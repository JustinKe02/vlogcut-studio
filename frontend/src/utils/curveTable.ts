import type { ColorSettings, SelectiveChannel, ToneCurvePoint } from '../types'

export const CURVE_WIDTH = 1024
export const SELECTIVE_CHANNELS: Record<SelectiveChannel, string> = {
  hue_sat: '色相 → 饱和度', hue_hue: '色相 → 色相', hue_lum: '色相 → 亮度',
  lum_sat: '亮度 → 饱和度', sat_sat: '饱和度 → 饱和度',
}

export function curveSampler(points: ToneCurvePoint[] | undefined, circular: boolean, tone = false) {
  if (!points?.length || (tone && (points.length < 2 || points.every(p => Math.abs(p.x-p.y) < .005)))) {
    return (x: number) => tone ? x : .5
  }
  const sorted = [...points].sort((a,b) => a.x - b.x)
  const knots: ToneCurvePoint[] = []
  for (const p of sorted) {
    const x = circular && p.x === 1 ? 0 : p.x
    if (!knots.some(k => Math.abs(k.x-x) <= (tone ? .0001 : 0))) knots.push({x, y:p.y})
  }
  knots.sort((a,b) => a.x-b.x)
  if (circular) {
    const first = knots[0], last = knots[knots.length-1]
    knots.unshift({x:last.x-1,y:last.y})
    knots.push({x:first.x+1,y:first.y})
  }
  return (x: number) => {
    if (x <= knots[0].x) return knots[0].y
    for (let i=1; i<knots.length; i++) {
      const a = knots[i-1], b = knots[i]
      if (x <= b.x) return a.y + (b.y-a.y) * (x-a.x) / (b.x-a.x)
    }
    return knots[knots.length-1].y
  }
}

export function curveFields(c: ColorSettings) {
  return [c.tone_curve, c.tone_curve_r, c.tone_curve_g, c.tone_curve_b,
    c.selective_curves?.hue_hue, c.selective_curves?.hue_sat, c.selective_curves?.hue_lum,
    c.selective_curves?.lum_sat, c.selective_curves?.sat_sat]
}

// One 12 KB texture for all curves. Identity for color transfers, exact byte
// 128 for neutral adjustments, linear interpolation between adjacent texels.
export function buildCurveTable(fields: ReturnType<typeof curveFields>) {
  const table = new Uint8Array(CURVE_WIDTH * 4 * 3)
  for (let channel=0; channel<fields.length; channel++) {
    const sample = curveSampler(fields[channel], channel >= 4 && channel < 7, channel < 4)
    const offset = Math.floor(channel/4)*4*CURVE_WIDTH + channel%4
    for (let i=0; i<CURVE_WIDTH; i++) {
      const y = sample(i/(CURVE_WIDTH-1))
      table[offset+i*4] = Math.round(channel < 4 ? y*255 : 128 + (y*2-1)*127)
    }
  }
  return table
}
