import type { MediaAsset, TimelineClip } from '../types'
import {
  clipDuration, computeTransitionOverlap, expandCompoundClips, findActiveV1AtTime, frameTime,
  sourceOffsetToTimelineOffset, timelineOffsetToSourceInfo, type ActiveClipHit,
} from './timeline'

export function sourceMonitorDuration(asset?: MediaAsset | null): number {
  return asset?.media_type === 'image' ? 4 : asset?.duration ?? 0
}

/** Step from the actual position, even when playback stopped between two frames. */
export function stepFrame(time: number, delta: -1 | 1, fps: number, duration: number): number {
  const rate = Math.max(1, fps || 30)
  const position = time * rate
  const frame = delta < 0 ? Math.ceil(position - 1e-7) - 1 : Math.floor(position + 1e-7) + 1
  return Math.max(0, Math.min(duration, frame / rate))
}

/** Keep the transport at End. Only the visual sample moves back onto the last frame. */
export function previewSampleTime(time: number, duration: number, fps: number): number {
  if (duration > 0 && time === duration) return stepFrame(duration, -1, fps, duration)
  return Math.max(0, time)
}

/** The filmstrip is in source seconds, including when the clip uses a speed curve. */
export function filmstripTime(clip: TimelineClip, sourceTime: number, fps: number): number {
  const duration = clipDuration(clip)
  const local = sourceTime >= clip.source_end
    ? previewSampleTime(duration, duration, fps)
    : sourceOffsetToTimelineOffset(clip, sourceTime - clip.source_start)
  return clip.timeline_start + Math.max(0, Math.min(duration, local))
}

/** Keep the opposite edge fixed, even when a handle is dragged beyond it. */
export function filmstripTrim(
  clip: TimelineClip, source: number, edge: 'in' | 'out', fps: number, sourceDuration: number,
) {
  const duration = clipDuration(clip)
  const min = Math.min(duration, 1 / (fps || 30))
  const local = frameTime(sourceOffsetToTimelineOffset(clip, source - clip.source_start), fps)
  const sample = (t: number) => clip.source_start + timelineOffsetToSourceInfo(clip, t).sourceOffset
  if (edge === 'in') {
    const start = source < clip.source_start ? Math.max(0, source) : sample(Math.min(local, duration - min))
    return { start, end: clip.source_end }
  }
  const end = source >= clip.source_end ? Math.min(source, sourceDuration)
    : sample(Math.min(duration, Math.max(min, local)))
  return { start: clip.source_start, end }
}

/** A saved transition can outlive its previous clip after trimming, moving or deleting. */
export function transitionSample(clips: TimelineClip[], hit: ActiveClipHit | null) {
  const transition = hit?.clip.transition_in
  if (!hit || !transition || transition.type === 'none' || hit.clip.timeline_start <= 0 ||
      hit.clipLocalTime >= Math.max(0.1, transition.duration)) return null
  const clip = hit.clip
  const previous = expandCompoundClips(clips)
    .filter(c => !c.disabled && c.track === 'V1' && c.timeline_start < clip.timeline_start)
    .sort((a, b) => b.timeline_start - a.timeline_start)[0]
  const previousEnd = previous ? previous.timeline_start + clipDuration(previous) : 0
  const overlap = previousEnd - clip.timeline_start
  if (previous && overlap > 0) {
    const duration = Math.min(overlap, computeTransitionOverlap(previous, clip))
    if (hit.clipLocalTime >= duration) return null
    const outgoing = findActiveV1AtTime([previous], clip.timeline_start + hit.clipLocalTime)
    return { outgoing, progress: hit.clipLocalTime / duration }
  }
  // After a gap the exporter fades in from a solid frame unless an entrance fade is active.
  if (overlap >= -0.0001 || clip.animation?.in_type === 'fade' || clip.animation?.in_type === 'blur_in') return null
  const duration = Math.min(transition.duration, clipDuration(clip) * 0.45)
  return hit.clipLocalTime < duration ? { outgoing: null, progress: hit.clipLocalTime / duration } : null
}

/** Exact seeks on a cut, scrub or pause. During continuous play the decoder can run freely. */
export function syncMediaTime(media: HTMLMediaElement | null, time: number, exact: boolean) {
  if (!media || media.readyState < 1 || !Number.isFinite(time)) return
  const target = Math.max(0, Number.isFinite(media.duration) ? Math.min(media.duration, time) : time)
  if (!exact && media.seeking) return
  if (Math.abs(media.currentTime - target) <= (exact ? 0.00001 : 0.12)) return
  try {
    media.currentTime = target
  } catch {
    // A source may have been replaced between metadata dispatch and this seek.
  }
}
