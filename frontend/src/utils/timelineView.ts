import type { ProjectState } from '../types'
import { getTimelineDuration } from './timeline'

export const MAX_ZOOM = 200
// A small positive floor keeps pointer-to-time conversions well-defined.
export const MIN_ZOOM = 1 / 3600

export function fitZoom(duration: number, width: number) {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.max(1, width - 80) / duration))
}

export function timelineExtent(project: ProjectState) {
  // Adjustment layers can extend beyond playable media. Keep their ends visible, too.
  return (project.adjustment_clips || []).reduce((end, c) => Math.max(end, c.timeline_start + c.duration),
    getTimelineDuration(project.clips, project))
}

export function rulerInterval(zoom: number) {
  const seconds = 76 / zoom
  return [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600].find(n => n >= seconds)
    ?? Math.ceil(seconds / 3600) * 3600
}

// Removing a lane renumbers all higher lanes of the same kind. A lock protects
// even an empty lane, which cannot be detected by comparing clips alone.
export function removalBlocked(track: string, locks: Record<string, boolean>) {
  const blocked = Object.keys(locks).find(name => locks[name] && name[0] === track[0] &&
    Number(name.slice(1)) >= Number(track.slice(1)))
  if (!blocked) return null
  return blocked === track ? blocked + ' 已锁定，请先解锁' : '移除后会改变 ' + blocked + ' 的轨道编号，请先解锁该轨道'
}

export function shiftTrackKeys<T>(source: Record<string, T> | undefined, track: string, numeric = false) {
  const output: Record<string, T> = {}
  for (const [key, value] of Object.entries(source || {})) {
    const plain = numeric && /^\d+$/.test(key)
    const rank = plain ? Number(key) + 1 : key[0] === track[0] ? Number(key.slice(1)) : NaN
    const removed = Number(track.slice(1))
    if (rank === removed) continue
    const newKey = rank > removed ? plain ? String(rank - 2) : track[0] + (rank - 1) : key
    output[newKey] = value
  }
  return output
}
