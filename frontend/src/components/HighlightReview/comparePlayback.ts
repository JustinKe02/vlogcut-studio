import type { SceneSegment } from '../../types'
import { getEffectiveRange } from '../MediaInspection/inspectionHelpers'

export function comparisonTiming(pair: SceneSegment[]) {
  const ranges = pair.map(getEffectiveRange)
  const videoIndexes = pair.flatMap((s, i) => s.media_type === 'video' ? [i] : [])
  const duration = videoIndexes.length ? Math.min(...videoIndexes.map(i => ranges[i].duration)) : 0
  return { starts: ranges.map(r => r.start), videoIndexes, duration }
}

// Compare the same relative time from each cut's in point. These takes need not
// share a recording clock, unlike cameras capturing the same event.
export function seekComparison(videos: (HTMLVideoElement | null)[], starts: number[], time: number, tolerance = 0) {
  videos.forEach((video, i) => {
    if (video && video.readyState >= 1 && Math.abs(video.currentTime - starts[i] - time) > tolerance) {
      video.currentTime = starts[i] + time
    }
  })
}
