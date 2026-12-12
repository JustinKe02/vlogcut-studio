import type { BgmClip } from '../types'

const ms = (n:number) => Math.round(n*1000)/1000
const bounds = (b:BgmClip) => {
  const from = b.source_start || 0
  const to = b.source_end > from ? b.source_end : b.duration
  const speed = b.speed || 1
  return { from, to, speed, period:(to-from)/speed }
}

export function beatSourceTime(b:BgmClip, playhead:number, end:number) {
  const { from, to, speed, period } = bounds(b)
  const local = playhead - b.timeline_start
  if (period <= 0 || local < 0 || local >= (b.loop ? Math.max(period,end-b.timeline_start) : period)) return null
  return Math.min(to,ms(from + ((local+1e-8)%period)*speed))
}

export function toggleBeat(b:BgmClip, playhead:number, end:number) {
  const at = beatSourceTime(b,playhead,end)
  if (at == null) return null
  const points = (b.beat_markers || []).slice()
  let nearest = -1
  for (let i=0;i<points.length;i++) {
    const d = Math.abs(at - points[i])
    if (d <= .06*(b.speed||1) && (nearest === -1 || d < Math.abs(at-points[nearest]))) nearest = i
  }
  if (nearest >= 0) points.splice(nearest,1)
  else points.push(at)
  return points.sort((a,b)=>a-b)
}

/** BPM refers to the heard tempo after speed adjustment. Retain markers outside the cut. */
export function beatGrid(b:BgmClip, bpm:number, playhead:number, end:number) {
  const {from,to,speed} = bounds(b)
  if (bpm < 30 || bpm > 300 || !Number.isFinite(bpm) || to <= from) return null
  const anchor = beatSourceTime(b,playhead,end) ?? from
  const step = 60*speed/bpm
  if ((to-from)/step > 30000) return null
  const points = (b.beat_markers || []).filter(v=>v < from || v > to)
  const first = Math.ceil((from-anchor-1e-7)/step)
  for (let k=first;anchor+k*step < to-1e-7;k++) points.push(ms(anchor+k*step))
  return points.sort((a,b)=>a-b)
}

/** One projection for snapping, beat cuts and the loop indicator. Deduplicate seams. */
export function timelineBeats(b:BgmClip, end:number, maxPoints=50000) {
  const {from,to,speed,period} = bounds(b)
  if (b.disabled || !b.beat_markers?.length || period < .001 || !Number.isFinite(period)) return []
  const offsets = b.beat_markers.filter(t=>t >= from && t <= to)
    .map(t=>(t-from)/speed).sort((a,b)=>a-b)
  if (!offsets.length) return []
  const result:number[] = []
  const length = b.loop ? Math.max(end-b.timeline_start,period) : period
  for (let n=0;n*period < length-1e-7;n++) {
    for (const offset of offsets) {
      const local = n*period+offset
      if (local > length+1e-7) break
      const t = ms(b.timeline_start+local)
      if (result[result.length-1] !== t) result.push(t)
      if (result.length>=maxPoints) return result
    }
  }
  return result
}
