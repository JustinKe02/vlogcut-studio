import type {
  EditPlan, GenerateEditPlanRequest, PlannedClipEntry, ProjectState, SceneSegment, TaskInfo, TimelineClip,
} from '../types'
import { computeTransitionOverlap } from './timeline'

// Review changes and deep captions can be written independently of the project revision.
export function planningBasis(project: ProjectState, revision: number | undefined, segments: SceneSegment[]) {
  return JSON.stringify([
    project.id, revision, project.active_sequence_id, project.aspect_ratio,
    segments.map(s => [
      s.segment_id, s.asset_id, s.source_start_us, s.source_end_us, s.trim_start_us, s.trim_end_us,
      s.review_status, s.is_favorite, s.selection_order, s.updated_at, s.caption_key, s.score?.overall,
    ]),
  ])
}

export function inspectionActive(tasks: TaskInfo[], id: string) {
  return tasks.some(t => t.project_id === id && t.kind === 'inspection' &&
    (t.status === 'running' || t.status === 'queued'))
}

export function requestMatchesPlan(request: GenerateEditPlanRequest, plan: EditPlan, revision?: number): boolean {
  const meta = plan.project_settings
  if (!!request.story_mode !== !!meta?.story_mode) return false
  if (!request.story_mode) return true
  return (request.target_aspect ?? 'auto') === (meta.target_aspect ?? 'auto') &&
    (meta.duration_mode === undefined || meta.duration_mode === request.duration_mode) &&
    (meta.music_id === undefined || meta.music_id === request.music_id) &&
    (meta.action_lut === undefined || meta.action_lut === request.action_lut) &&
    (meta.auto_subtitles === undefined || meta.auto_subtitles === request.auto_subtitles) &&
    (meta.project_revision === undefined || meta.project_revision === revision) &&
    (meta.story_brief === undefined || meta.story_brief === (request.story_brief || '').trim()) &&
    (request.avoid_sensitive === undefined || meta.avoid_sensitive === undefined || meta.avoid_sensitive === request.avoid_sensitive) &&
    (request.refine_moments === undefined || meta.refine_moments === undefined || meta.refine_moments === request.refine_moments)
}

export function planThumbnail(clip: PlannedClipEntry, segment?: SceneSegment): string | undefined {
  if (clip.thumbnail_url) return clip.thumbnail_url
  const urls = segment?.keyframe_urls
  if (!segment || !urls?.length) return undefined
  const middle = (clip.source_start + clip.source_end) / 2
  const fraction = (middle - segment.source_start) / Math.max(0.001, segment.source_end - segment.source_start)
  return urls[Math.max(0, Math.min(urls.length - 1, Math.floor(fraction * urls.length)))]
}

export function movePlanIndex(order: number[], index: number, delta: -1 | 1 | 'remove'): number[] {
  if (index < 0 || index >= order.length || order.length < 2) return order
  const next = [...order]
  if (delta === 'remove') next.splice(index, 1)
  else {
    const target = index + delta
    if (target < 0 || target >= next.length) return order
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
  }
  return next
}

const round4 = (n: number) => Math.round(n * 10000) / 10000

/** Rebuild from original entries, never from a previous rounded draft. Transitions
 * stay at their edit points, so moving the opener doesn't lose a dissolve. */
export function arrangePlan(original: EditPlan, order: number[]): EditPlan {
  if (!order.length || new Set(order).size !== order.length ||
      order.some(i => !Number.isInteger(i) || !original.clips[i]) ||
      original.clips.some(c => c.track !== 'V1')) return original
  if (order.length === original.clips.length && order.every((v, i) => v === i)) return original

  let cursor = 0
  let previous: TimelineClip | undefined
  const clips = order.map((index, position): PlannedClipEntry => {
    const source = original.clips[index]
    const seam = original.clips[position]
    const type = position ? seam.transition_in : 'none'
    const duration = type === 'none' ? 0 : Math.max(0.1, Math.min(2, seam.transition_duration || 0.5))
    // Planned clips always play at 1x without a speed curve or compound children.
    const timing = {
      source_start: 0, source_end: round4(source.source_end - source.source_start),
      speed: 1, transition_in: { type, duration },
    } as TimelineClip
    const overlap = computeTransitionOverlap(previous, timing)
    // The backend only accepts transitions of at least 100 ms. A very short
    // neighbouring shot can reduce the usable overlap below that threshold.
    const transition = overlap < 0.1 ? 0 : overlap
    const start = round4(Math.max(0, cursor - transition))
    cursor = round4(start + timing.source_end)
    previous = timing
    const body = source.role === 'opener' || source.role === 'ending' ? 'body' : source.role
    return {
      ...source, order: position, timeline_start: start, timeline_end: cursor,
      role: !position ? 'opener' : position === order.length - 1 ? 'ending' : body,
      transition_in: transition ? type : 'none', transition_duration: transition,
    }
  })
  return {
    ...original, clips, estimated_duration_sec: cursor,
    selected_segments: clips.map(c => c.segment_id),
    subtitle_references: [...new Set(clips.flatMap(c => c.subtitle_ids))],
    project_settings: { ...original.project_settings, v1_clip_count: clips.length },
    explanation: '已手动调整为 ' + clips.length + ' 个镜头，含转场约 ' + cursor.toFixed(1) + ' 秒。',
  }
}
