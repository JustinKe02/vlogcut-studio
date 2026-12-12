import type { EffectClip, EffectRegion, EffectType, OverlayTrackKeyframe } from '../types'

export const hasRegion = (type: EffectType) => type === 'mosaic' || type === 'region_blur' || type === 'spotlight'
export const initialRegion = (): EffectRegion => ({pos_x:.5, pos_y:.5, width:.28, height:.32, keyframes:[]})
export const clamp = (v: number, lo: number, hi: number) => Math.max(lo,Math.min(hi,v))
const ordered = (region: EffectRegion) => [...region.keyframes].sort((a,b) => a.time-b.time)
const middle = (a: number, b: number, u: number) => a + (b-a)*u

export function positionAt(r: EffectRegion, local: number): OverlayTrackKeyframe {
  const keys = ordered(r)
  const i = keys.findIndex(k => k.time >= local)
  if (i < 1) {
    const point = keys[i < 0 ? keys.length - 1 : 0] ?? r
    return {time:local,pos_x:point.pos_x,pos_y:point.pos_y}
  }
  const left = keys[i-1], right = keys[i]
  const t = (local-left.time) / Math.max(1e-6, right.time-left.time)
  return {time:local,pos_x:middle(left.pos_x,right.pos_x,t),pos_y:middle(left.pos_y,right.pos_y,t)}
}

export function regionAt(effect: EffectClip, timelineTime: number) {
  const r = effect.region ?? initialRegion()
  const p = positionAt(r, timelineTime-effect.timeline_start)
  return { ...r, pos_x:clamp(p.pos_x,r.width/2,1-r.width/2), pos_y:clamp(p.pos_y,r.height/2,1-r.height/2) }
}

export function setPosition(r: EffectRegion, at: number, x: number, y: number, fps: number, insert = false) {
  const pos_x = clamp(x,r.width/2,1-r.width/2), pos_y = clamp(y,r.height/2,1-r.height/2)
  if (!r.keyframes.length && !insert) return {...r, pos_x, pos_y}
  const keys = r.keyframes.filter(k => Math.abs(k.time-at) > .501 / fps)
  if (keys.length >= 48) return null
  keys.push({time:at,pos_x,pos_y})
  return {...r,keyframes:keys.sort((a,b) => a.time-b.time)}
}

// Preserve the path across splits and edge trims. Interpolate boundary keys
// only when a cut passes through a moving segment, preserving constant ends.
export function sliceRegion(r: EffectRegion | null | undefined, from: number, to: number) {
  if (!r?.keyframes.length) return r
  const keys = ordered(r)
  const first = keys[0].time, last = keys[keys.length-1].time
  const retained = keys.filter(k => k.time >= from && k.time <= to)
  if (from > first && from < last && retained[0]?.time !== from) retained.unshift(positionAt(r,from))
  if (to > first && to < last && retained[retained.length-1]?.time !== to) retained.push(positionAt(r,to))
  if (!retained.length) retained.push(positionAt(r,from))
  return { ...r, keyframes:retained.map(k => ({...k, time:Math.max(0,k.time-from)})) }
}
