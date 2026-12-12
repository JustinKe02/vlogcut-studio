import type { ProjectState, SubtitleStyle } from '../types'

type SubtitleSettings = Pick<ProjectState, 'subtitle_style' | 'subtitle_track_styles'>

/** Older projects used T1, T2… before the track key became a zero-based index. */
export function subtitleTrackStyle(project: Pick<SubtitleSettings, 'subtitle_track_styles'>, trackIndex: number) {
  const styles = project.subtitle_track_styles
  return styles?.[String(trackIndex)] ?? styles?.['T' + (trackIndex + 1)]
}

export function resolveSubtitleStyle(
  project: SubtitleSettings,
  trackIndex: number,
  override?: Partial<SubtitleStyle> | null,
): SubtitleStyle {
  return { ...project.subtitle_style, ...subtitleTrackStyle(project, trackIndex), ...override }
}
