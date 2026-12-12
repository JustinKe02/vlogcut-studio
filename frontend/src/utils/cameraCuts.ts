import type { MediaAsset, ProjectState, TimelineClip } from '../types'
import { clipDuration, clipHasSpeedCurve } from './timeline'

export interface CameraAlignment {
  offset: number
  rate: number
  anchors: number
  residual_ms: number
  correlation: number
  first: number
  last: number
}

export type CameraResult = { id: string; sync: CameraAlignment; cached?: boolean } | { id: string; error: string }

function validTiming(fit: CameraAlignment) {
  return [fit.rate, fit.offset, fit.first, fit.last].every(Number.isFinite) &&
    fit.rate >= 0.997 && fit.rate <= 1.003 && Math.abs(fit.offset) <= 120 &&
    fit.first >= 0 && fit.last > fit.first
}

// A response can split a UTF-8 character or combine several cameras in one chunk.
// Check every identity and fit before enabling its cut button.
export async function* cameraResults(body: ReadableStream<Uint8Array>, ids: string[]): AsyncGenerator<CameraResult> {
  const pending = new Set(ids)
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffered = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      buffered += decoder.decode(value, { stream: !done })
      const lines = buffered.split('\n')
      buffered = done ? '' : lines.pop()!
      for (const line of lines) {
        if (!line.trim()) continue
        const row = JSON.parse(line)
        if (typeof row?.fatal === 'string') throw new Error(row.fatal)
        if (!pending.delete(row?.id)) throw new Error('机位结果重复或不属于当前选择，请重新分析')
        const fit = row.sync as CameraAlignment | undefined
        if (typeof row.error === 'string') yield { id: row.id, error: row.error }
        else if (fit && validTiming(fit) && Number.isInteger(fit.anchors) && fit.anchors >= 2 &&
          Number.isFinite(fit.residual_ms) && fit.residual_ms >= 0 && fit.residual_ms <= 15 &&
          Number.isFinite(fit.correlation) && fit.correlation >= 0.16 && fit.correlation <= 1) {
          yield { id: row.id, sync: fit, ...(row.cached === true ? { cached: true } : {}) }
        } else yield { id: row.id, error: '同步结果无效或时钟漂移过大，请检查录像' }
      }
      if (done) break
    }
    if (pending.size) throw new Error('部分机位没有返回结果，可重新分析')
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

// Map the recording clock, even when the source on V1 is trimmed or retimed.
export function alignedBounds(main: TimelineClip, alignment: CameraAlignment) {
  return {
    start: main.timeline_start + Math.max(0, alignment.first - main.source_start) / main.speed,
    end: main.timeline_start + (Math.min(main.source_end, alignment.last) - main.source_start) / main.speed,
  }
}

// Proxy previews and inserted V2 cuts must use exactly the same source clock.
function sourceTime(main: TimelineClip, sync: CameraAlignment | null, time: number) {
  const master = main.source_start + (time - main.timeline_start) * main.speed
  return sync ? sync.offset + sync.rate * master : master
}

export function cameraSample(main: TimelineClip, sync: CameraAlignment | null, time: number, duration: number) {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0 || main.speed <= 0 ||
      (sync && !validTiming(sync))) return null
  const range = sync ? alignedBounds(main, sync)
    : { start: main.timeline_start, end: main.timeline_start + clipDuration(main) }
  if (time < range.start || time >= range.end) return null
  const t = sourceTime(main, sync, time)
  // Audio fit is rounded to microseconds. Don't mask an out-of-range camera
  // by freezing the first or last frame for a whole non-overlapping interval.
  return Number.isFinite(t) && t >= -0.00001 && t < duration ? Math.max(0, t) : null
}

export function cameraOverlay(project: ProjectState, main: TimelineClip, time: number) {
  return project.clips.find(c => c.track === 'V2' && !c.disabled && c.sync_master_id === main.id &&
    c.timeline_start <= time && c.timeline_start + clipDuration(c) > time + 1e-7)
}

function activeOverlay(project: ProjectState, main: TimelineClip, time: number) {
  if (project.track_hidden?.V1) throw new Error('请先显示主机位 V1 轨道')
  if (project.track_locks?.V2 || project.track_hidden?.V2) throw new Error('请先解锁并显示 V2 轨道')
  if (main.track !== 'V1' || main.disabled || main.is_compound || clipHasSpeedCurve(main) ||
      !project.clips.some(c => c.id === main.id && c.asset_id === main.asset_id && c.track === 'V1')) {
    throw new Error('请使用普通 V1 视频片段作为主机位')
  }
  if (!Number.isFinite(time) || time < main.timeline_start || time >= main.timeline_start + clipDuration(main)) {
    throw new Error('请把播放头移到主机位片段内')
  }
  const active = project.clips.filter(c => c.track === 'V2' && c.timeline_start <= time &&
    c.timeline_start + clipDuration(c) > time + 1e-7)
  const current = active[0]
  if (active.length > 1 || (current && (current.sync_master_id !== main.id || current.disabled ||
      current.is_compound || clipHasSpeedCurve(current)))) throw new Error('此处已有其他 V2 内容，请移到空白位置')
  return current
}

function finishOverlay(clips: TimelineClip[], current: TimelineClip, time: number) {
  const elapsed = time - current.timeline_start
  if (elapsed < 1e-7) return clips.filter(c => c.id !== current.id)
  if (elapsed * current.speed < 0.06) throw new Error('与上个切点过近，请稍后再切镜')
  return clips.map(c => c.id === current.id
    ? { ...c, source_end: c.source_start + elapsed * c.speed }
    : c)
}

// Returning to V1 needs only the saved cut, even after reopening a project.
export function cutBackToMaster(project: ProjectState, main: TimelineClip, time: number) {
  const current = activeOverlay(project, main, time)
  if (!current) throw new Error('播放头不在此组副机位镜头内')
  return finishOverlay(project.clips, current, time)
}

// Keep V1 and its sound intact. Only shorten a linked, active angle, and keep
// every already scheduled cut (including a return to V1) at its original time.
export function cameraCut(project: ProjectState, main: TimelineClip, secondary: MediaAsset,
                          sync: CameraAlignment, time: number, switchToB = true): TimelineClip[] {
  if (!switchToB) return cutBackToMaster(project, main, time)
  const current = activeOverlay(project, main, time)
  if (current?.asset_id === secondary.id) throw new Error('此处已有该机位画面')
  if (!validTiming(sync) || secondary.id === main.asset_id || secondary.source_missing ||
      secondary.media_type === 'image' || !Number.isFinite(secondary.duration)) throw new Error('机位不可用，请重新分析')
  const range = alignedBounds(main, sync)
  if (time < range.start || time >= range.end) throw new Error('请把播放头移到两机的重合区间内')
  const limit = current ? Math.min(range.end, current.timeline_start + clipDuration(current)) : range.end
  const end = project.clips.reduce((t, c) =>
    c.track === 'V2' && c.timeline_start > time ? Math.min(t, c.timeline_start) : t, limit)
  if (end - time < 0.1) throw new Error('可插入的区间短于 0.1 秒')
  const speed = main.speed * sync.rate
  if (speed < 0.25 || speed > 8) throw new Error('主机位速度超出可同步范围')
  const at = (t: number) => Math.max(0, Math.min(secondary.duration, sourceTime(main, sync, t)))
  if (at(end) - at(time) < 0.06) throw new Error('副机位没有足够的可见画面')
  const lut = secondary.default_lut_id ?? project.device_lut_rules[secondary.device_type] ?? null
  const cut: TimelineClip = {
    id: 'cam_' + crypto.randomUUID(), track: 'V2', asset_id: secondary.id, sync_master_id: main.id,
    timeline_start: time, source_start: at(time), source_end: at(end), speed, is_silence: false, disabled: false,
    overlay_audio_enabled: false,
    audio: { mode: 'original', vocals_volume: 0, background_volume: 0, fade_in: 0, fade_out: 0, mute_on_speedup: false },
    transform: { scale: 1, pos_x: 0, pos_y: 0, rotation: 0, flip_horizontal: false, fit_mode: 'cover' },
    color: { lut_id: lut, lut_enabled: !!lut, lut_intensity: 1, brightness: 0, contrast: 1, saturation: 1, temperature: 0 },
  }
  return [...(current ? finishOverlay(project.clips, current, time) : project.clips), cut]
}
