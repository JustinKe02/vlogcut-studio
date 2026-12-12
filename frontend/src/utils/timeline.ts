import type {
  AdjustmentClip,
  AudioEqPreset,
  AudioKeyframe,
  BgmClip,
  BlendMode,
  ClipAnimation,
  ClipAnimInType,
  ClipAnimOutType,
  EffectType,
  ProjectState,
  SpeedCurvePoint,
  SpeedCurvePreset,
  SubtitleSegment,
  SubtitleStyle,
  TimelineClip,
  TransitionType,
  VoiceoverClip,
} from '../types'

export const TRANSITION_OPTIONS: Array<{ value: TransitionType; label: string }> = [
  { value: 'none', label: '无转场' },
  { value: 'fade', label: '叠化淡入' },
  { value: 'fadeblack', label: '闪黑过渡' },
  { value: 'fadewhite', label: '闪白过渡' },
  { value: 'dissolve', label: '细腻溶解' },
  { value: 'wipeleft', label: '向左擦除' },
  { value: 'wiperight', label: '向右擦除' },
  { value: 'wipeup', label: '向上擦除' },
  { value: 'wipedown', label: '向下擦除' },
  { value: 'wipetl', label: '向左上擦除' },
  { value: 'wipetr', label: '向右上擦除' },
  { value: 'wipebl', label: '向左下擦除' },
  { value: 'wipebr', label: '向右下擦除' },
  { value: 'slideright', label: '向右推拉' },
  { value: 'slideleft', label: '向左推拉' },
  { value: 'slideup', label: '向上推拉' },
  { value: 'slidedown', label: '向下推拉' },
  { value: 'smoothleft', label: '丝滑左切' },
  { value: 'smoothright', label: '丝滑右切' },
  { value: 'smoothup', label: '丝滑上切' },
  { value: 'smoothdown', label: '丝滑下切' },
  { value: 'circleopen', label: '圆形揭开' },
  { value: 'circleclose', label: '圆形收拢' },
  { value: 'vertopen', label: '左右拉开' },
  { value: 'vertclose', label: '左右合拢' },
  { value: 'horzopen', label: '上下拉开' },
  { value: 'horzclose', label: '上下合拢' },
  { value: 'zoomin', label: '拉近变焦' },
  { value: 'pixelize', label: '像素马赛克' },
]

export const EFFECT_CATALOG: Array<{
  type: EffectType
  name: string
  category: string
  desc: string
  defaultIntensity: number
}> = [
  { type: 'mosaic', name: '局部马赛克', category: '局部', desc: '框选区域，添加位置关键帧', defaultIntensity: 0.65 },
  { type: 'region_blur', name: '局部模糊', category: '局部', desc: '只虚化框内画面，可跟随移动', defaultIntensity: 0.65 },
  { type: 'spotlight', name: '区域聚光', category: '局部', desc: '压暗四周，突出主体', defaultIntensity: 0.55 },
  { type: 'mono', name: '黑白影像', category: '色彩', desc: '调节彩色与黑白的混合比例', defaultIntensity: 1 },
  { type: 'sepia', name: '怀旧棕调', category: '色彩', desc: '暖色老照片质感', defaultIntensity: 0.85 },
  { type: 'glow', name: '柔光晕染', category: '镜头', desc: '以模糊高光叠加柔亮光晕', defaultIntensity: 0.48 },
  { type: 'quad', name: '四格分屏', category: '分屏', desc: '同一画面分成四格同步播放', defaultIntensity: 1 },
  { type: 'cinema_bars', name: '电影宽银幕黑边', category: '氛围', desc: '上下 2.35:1 电影遮幅黑边', defaultIntensity: 0.7 },
  { type: 'retro_vignette', name: '胶片暗角复古', category: '复古', desc: '复古暖调暗角与柔光氛围', defaultIntensity: 0.6 },
  { type: 'film_grain', name: '胶片颗粒质感', category: '复古', desc: '模拟 35mm 电影胶片颗粒', defaultIntensity: 0.45 },
  { type: 'blur', name: '柔焦虚化', category: '镜头', desc: '全画幅高斯虚化背景衬托', defaultIntensity: 0.5 },
  { type: 'shake', name: '手持动感震动', category: '卡点', desc: '高燃转场/节拍镜头晃动', defaultIntensity: 0.45 },
  { type: 'rgb_split', name: '故障 RGB 分离', category: '动感', desc: '赛博/Vlog 故障红蓝错位', defaultIntensity: 0.5 },
  { type: 'flash', name: '频闪曝光闪白', category: '卡点', desc: '节奏卡点高频闪白曝光', defaultIntensity: 0.5 },
]

export const EMOJI_STICKER_PACK: Array<{ emoji: string; name: string }> = [
  { emoji: '✨', name: '闪耀星光' },
  { emoji: '🔥', name: '高能火焰' },
  { emoji: '❤️', name: '红心点赞' },
  { emoji: '📍', name: '地点定位' },
  { emoji: '🎬', name: '开拍场记' },
  { emoji: '📷', name: '相机打卡' },
  { emoji: '🌅', name: '绝美日落' },
  { emoji: '🌊', name: '海边浪花' },
  { emoji: '☕', name: '咖啡时光' },
  { emoji: '🍜', name: '美食探店' },
  { emoji: '🚗', name: '公路自驾' },
  { emoji: '✈️', name: '出发旅行' },
  { emoji: '🎵', name: '音乐节拍' },
  { emoji: '💡', name: '干货灵感' },
  { emoji: '⚡', name: '闪电卡点' },
  { emoji: '🎯', name: '重点标注' },
  { emoji: '😂', name: '爆笑名场面' },
  { emoji: '🥹', name: '感动瞬间' },
  { emoji: '👍', name: '强烈推荐' },
  { emoji: '⭐', name: '五星好评' },
  { emoji: '📌', name: '实用贴士' },
  { emoji: '🎉', name: '庆祝时刻' },
  { emoji: '💯', name: '满分体验' },
  { emoji: '🧭', name: '户外探索' },
]

export const BLEND_MODE_OPTIONS: Array<{ value: BlendMode; label: string }> = [
  { value: 'normal', label: '正常 Normal' },
  { value: 'screen', label: '滤色 Screen (去黑底光效)' },
  { value: 'overlay', label: '叠加 Overlay' },
  { value: 'multiply', label: '正片叠底 Multiply' },
  { value: 'lighten', label: '变亮 Lighten' },
  { value: 'darken', label: '变暗 Darken' },
]

export const AUDIO_EQ_OPTIONS: Array<{ value: AudioEqPreset; label: string }> = [
  { value: 'none', label: '原声无特效' },
  { value: 'bright', label: '人声明亮通透' },
  { value: 'bass_boost', label: '低音重低增强' },
  { value: 'telephone', label: '复古电话音' },
  { value: 'radio', label: '对讲机 / 电台' },
  { value: 'echo', label: '山谷回声 Echo' },
]

export const ANIM_IN_OPTIONS: Array<{ value: ClipAnimInType; label: string }> = [
  { value: 'none', label: '无入场动画' },
  { value: 'fade', label: '渐显淡入' },
  { value: 'zoom_in', label: '微缩放放大' },
  { value: 'slide_left', label: '右侧滑入' },
  { value: 'slide_right', label: '左侧滑入' },
  { value: 'slide_up', label: '底部上滑' },
  { value: 'slide_down', label: '顶部下滑' },
  { value: 'blur_in', label: '模糊渐清' },
]

export const ANIM_OUT_OPTIONS: Array<{ value: ClipAnimOutType; label: string }> = [
  { value: 'none', label: '无出场动画' },
  { value: 'fade', label: '渐隐淡出' },
  { value: 'zoom_out', label: '微缩放缩小' },
  { value: 'slide_left', label: '向左滑出' },
  { value: 'slide_right', label: '向右滑出' },
  { value: 'slide_up', label: '向上滑出' },
  { value: 'slide_down', label: '向下滑出' },
]

export const SPEED_CURVE_PRESETS: Record<
  Exclude<SpeedCurvePreset, 'custom'>,
  { label: string; points: SpeedCurvePoint[] }
> = {
  none: { label: '无曲线', points: [] },
  montage: {
    label: '蒙太奇',
    points: [
      { x: 0, y: 1.0 },
      { x: 0.2, y: 2.8 },
      { x: 0.45, y: 0.45 },
      { x: 0.72, y: 0.5 },
      { x: 0.88, y: 2.6 },
      { x: 1.0, y: 1.0 },
    ],
  },
  hero: {
    label: '英雄时刻',
    points: [
      { x: 0, y: 1.0 },
      { x: 0.25, y: 3.4 },
      { x: 0.42, y: 0.35 },
      { x: 0.68, y: 0.35 },
      { x: 0.84, y: 3.2 },
      { x: 1.0, y: 1.0 },
    ],
  },
  bullet: {
    label: '子弹时间',
    points: [
      { x: 0, y: 2.6 },
      { x: 0.3, y: 0.4 },
      { x: 0.7, y: 0.4 },
      { x: 1.0, y: 2.6 },
    ],
  },
  jump_cut: {
    label: '跳切',
    points: [
      { x: 0, y: 1.0 },
      { x: 0.35, y: 3.8 },
      { x: 0.5, y: 0.5 },
      { x: 0.65, y: 3.8 },
      { x: 1.0, y: 1.0 },
    ],
  },
  flash_in: {
    label: '闪进',
    points: [
      { x: 0, y: 3.6 },
      { x: 0.3, y: 1.0 },
      { x: 1.0, y: 1.0 },
    ],
  },
  flash_out: {
    label: '闪出',
    points: [
      { x: 0, y: 1.0 },
      { x: 0.7, y: 1.0 },
      { x: 1.0, y: 3.6 },
    ],
  },
}

export function clipHasSpeedCurve(clip: TimelineClip): boolean {
  return Boolean(
    clip.speed_curve_preset &&
      clip.speed_curve_preset !== 'none' &&
      clip.speed_curve &&
      clip.speed_curve.length >= 2,
  )
}

export function evaluateSpeedCurveAt(curve: SpeedCurvePoint[], u: number): number {
  if (!curve || curve.length < 2) return 1
  const pts = [...curve].sort((a, b) => a.x - b.x)
  const cu = Math.max(0, Math.min(1, u))
  if (cu <= pts[0].x) return Math.max(0.1, Math.min(6, pts[0].y))
  if (cu >= pts[pts.length - 1].x) return Math.max(0.1, Math.min(6, pts[pts.length - 1].y))
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]
    const b = pts[i + 1]
    if (cu >= a.x && cu <= b.x) {
      const span = Math.max(1e-5, b.x - a.x)
      const t = (cu - a.x) / span
      return Math.max(0.1, Math.min(6, a.y + (b.y - a.y) * t))
    }
  }
  return 1
}

export function clipDuration(clip: TimelineClip): number {
  if (clip.is_compound && Array.isArray(clip.compound_children) && clip.compound_children.length > 0) {
    let total = 0
    let prev: TimelineClip | null = null
    for (const raw of clip.compound_children) {
      const ch = raw as unknown as TimelineClip
      if (!ch || ch.disabled) continue
      const d = clipDuration(ch)
      if (d <= 0) continue
      const ov = prev ? computeTransitionOverlap(prev, ch) : 0
      total += Math.max(0, d - ov)
      prev = ch
    }
    return Math.max(0.1, total)
  }
  const srcDur = Math.max(0, clip.source_end - clip.source_start)
  if (srcDur <= 0) return 0
  if (!clipHasSpeedCurve(clip)) {
    return srcDur / Math.max(clip.speed, 0.05)
  }
  const bins = 24
  const du = 1 / bins
  let total = 0
  for (let i = 0; i < bins; i++) {
    const spd = evaluateSpeedCurveAt(clip.speed_curve!, (i + 0.5) * du)
    total += (srcDur * du) / Math.max(0.1, spd)
  }
  return Math.max(0.05, total)
}

export function computeTransitionOverlap(
  prevClip: TimelineClip | null | undefined,
  nextClip: TimelineClip | null | undefined,
): number {
  if (!prevClip || !nextClip) return 0
  const tr = nextClip.transition_in
  if (!tr || !tr.type || tr.type === 'none') return 0
  const raw = Math.max(0.1, Number(tr.duration || 0.5))
  const cap = Math.min(clipDuration(prevClip), clipDuration(nextClip)) * 0.45
  return Math.round(Math.max(0, Math.min(raw, cap)) * 10000) / 10000
}

export function expandCompoundClip(clip: TimelineClip): TimelineClip[] {
  if (!clip.is_compound || !Array.isArray(clip.compound_children) || clip.compound_children.length === 0) {
    return [clip]
  }
  const out: TimelineClip[] = []
  let cursor = clip.timeline_start || 0
  let prev: TimelineClip | null = null
  for (let i = 0; i < clip.compound_children.length; i++) {
    const raw = clip.compound_children[i] as unknown as TimelineClip
    if (!raw || raw.disabled) continue
    const ch: TimelineClip = {
      ...raw,
      id: raw.id || `${clip.id}_ch_${i}`,
      track: clip.track,
      disabled: clip.disabled || raw.disabled,
      transition_in: prev ? raw.transition_in : clip.transition_in,
    }
    const ov = prev ? computeTransitionOverlap(prev, ch) : 0
    const start = Math.max(0, cursor - ov)
    out.push({ ...ch, timeline_start: Math.round(start * 10000) / 10000 })
    cursor = start + clipDuration(ch)
    prev = ch
  }
  return out.length ? out : [clip]
}

export function expandCompoundClips(clips: TimelineClip[]): TimelineClip[] {
  const out: TimelineClip[] = []
  for (const c of clips) {
    if (c.is_compound && Array.isArray(c.compound_children) && c.compound_children.length > 0) {
      out.push(...expandCompoundClip(c))
    } else {
      out.push(c)
    }
  }
  return out
}

export function sourceOffsetToTimelineOffset(clip: TimelineClip, srcOffset: number): number {
  const srcDur = Math.max(0, clip.source_end - clip.source_start)
  if (srcDur <= 0) return 0
  const off = Math.max(0, Math.min(srcDur, srcOffset))
  if (!clipHasSpeedCurve(clip)) {
    return off / Math.max(clip.speed, 0.05)
  }
  const targetU = off / srcDur
  const bins = 24
  const du = 1 / bins
  let acc = 0
  for (let i = 0; i < bins; i++) {
    const u0 = i * du
    if (targetU <= u0) break
    const frac = Math.min(1, (targetU - u0) / du)
    const spd = evaluateSpeedCurveAt(clip.speed_curve!, u0 + 0.5 * du)
    acc += (srcDur * du * frac) / Math.max(0.1, spd)
  }
  return acc
}

export function timelineOffsetToSourceInfo(
  clip: TimelineClip,
  localTime: number,
): { sourceOffset: number; instantSpeed: number; progressU: number } {
  const srcDur = Math.max(0, clip.source_end - clip.source_start)
  if (srcDur <= 0) return { sourceOffset: 0, instantSpeed: clip.speed || 1, progressU: 0 }
  if (!clipHasSpeedCurve(clip)) {
    const spd = Math.max(0.05, clip.speed || 1)
    const off = Math.max(0, Math.min(srcDur, localTime * spd))
    return { sourceOffset: off, instantSpeed: spd, progressU: off / srcDur }
  }
  const bins = 24
  const du = 1 / bins
  let acc = 0
  const tTarget = Math.max(0, localTime)
  for (let i = 0; i < bins; i++) {
    const u0 = i * du
    const spd = evaluateSpeedCurveAt(clip.speed_curve!, u0 + 0.5 * du)
    const binDur = (srcDur * du) / Math.max(0.1, spd)
    if (tTarget <= acc + binDur || i === bins - 1) {
      const frac = Math.max(0, Math.min(1, (tTarget - acc) / Math.max(1e-5, binDur)))
      const u = Math.min(1, u0 + frac * du)
      return {
        sourceOffset: u * srcDur,
        instantSpeed: evaluateSpeedCurveAt(clip.speed_curve!, u),
        progressU: u,
      }
    }
    acc += binDur
  }
  return { sourceOffset: srcDur, instantSpeed: evaluateSpeedCurveAt(clip.speed_curve!, 1), progressU: 1 }
}

export function recomputeV1(clips: TimelineClip[], magnetEnabled = true): TimelineClip[] {
  if (magnetEnabled) {
    let cursor = 0
    let prevActive: TimelineClip | null = null
    return clips.map((c) => {
      if (c.track !== 'V1') return c
      if (c.disabled) {
        return { ...c, timeline_start: Math.round(cursor * 10000) / 10000 }
      }
      const ov = prevActive ? computeTransitionOverlap(prevActive, c) : 0
      const start = Math.max(0, cursor - ov)
      const updated: TimelineClip = { ...c, timeline_start: Math.round(start * 10000) / 10000 }
      cursor = start + clipDuration(c)
      prevActive = updated
      return updated
    })
  }
  // Non-magnetic V1: preserve intentional gaps while avoiding overlaps (apply xfade only on adjacent clips)
  const v1Indices = clips
    .map((c, idx) => ({ c, idx }))
    .filter(({ c }) => c.track === 'V1')
    .sort((a, b) => a.c.timeline_start - b.c.timeline_start)
  const startByIdx = new Map<number, number>()
  let cursor = 0
  let prevActive: TimelineClip | null = null
  for (const { c, idx } of v1Indices) {
    let s = Math.max(0, c.timeline_start || 0)
    if (!c.disabled) {
      const ov = prevActive && s <= cursor + 0.002 ? computeTransitionOverlap(prevActive, c) : 0
      const minAllowed = Math.max(0, cursor - ov)
      if (s < minAllowed) s = minAllowed
      else if (ov > 0 && s <= cursor + 0.002) s = minAllowed
      startByIdx.set(idx, Math.round(s * 10000) / 10000)
      cursor = s + clipDuration(c)
      prevActive = { ...c, timeline_start: s }
    } else {
      startByIdx.set(idx, Math.round(s * 10000) / 10000)
    }
  }
  return clips.map((c, idx) => (startByIdx.has(idx) ? { ...c, timeline_start: startByIdx.get(idx)! } : c))
}

export function frameTime(time: number, fps: number): number {
  const rate = Math.max(1, fps || 30)
  return Math.max(0, Math.round(time * rate) / rate)
}

export function audioDuration(item: BgmClip | VoiceoverClip): number {
  const start = item.source_start ?? 0
  const end = (item.source_end ?? 0) > start ? item.source_end! : item.duration
  return Math.max(0, end - start) / Math.max(0.2, item.speed ?? 1)
}

export function getTimelineDuration(clips: TimelineClip[], project?: ProjectState | null): number {
  let maxEnd = 0
  for (const c of clips) {
    if (!c.disabled) {
      const end = (c.timeline_start || 0) + clipDuration(c)
      if (end > maxEnd) maxEnd = end
    }
  }
  if (project) {
    for (const b of project.bgm_clips || []) {
      if (b.disabled) continue
      const end = (b.timeline_start || 0) + audioDuration(b)
      if (end > maxEnd) maxEnd = end
    }
    for (const v of project.voiceover_clips || []) {
      if (v.disabled) continue
      const end = (v.timeline_start || 0) + audioDuration(v)
      if (end > maxEnd) maxEnd = end
    }
    for (const ov of project.text_overlays || []) {
      const end = (ov.timeline_start || 0) + (ov.duration || 0)
      if (end > maxEnd) maxEnd = end
    }
    for (const fx of project.effect_clips || []) {
      if (fx.disabled) continue
      const end = (fx.timeline_start || 0) + (fx.duration || 0)
      if (end > maxEnd) maxEnd = end
    }
    for (const st of project.sticker_clips || []) {
      if (st.disabled) continue
      const end = (st.timeline_start || 0) + (st.duration || 0)
      if (end > maxEnd) maxEnd = end
    }
    for (const sub of project.subtitles || []) {
      if (sub.deleted || sub.is_silence) continue
      if (sub.timeline_end != null && sub.timeline_end > maxEnd) maxEnd = sub.timeline_end
    }
  }
  return Math.max(0, maxEnd)
}

export interface ActiveClipHit {
  clip: TimelineClip
  clipLocalTime: number
  sourceTime: number
  instantSpeed: number
  progressU: number
}

export function findActiveV1AtTime(clips: TimelineClip[], t: number): ActiveClipHit | null {
  const active = expandCompoundClips(clips)
    .filter((c) => c.track === 'V1' && !c.disabled)
    .sort((a, b) => a.timeline_start - b.timeline_start)
  if (!active.length) return null
  const clamped = Math.max(0, t)
  // Prefer later overlapping clip during xfade transition midpoint, otherwise normal range match
  let match: ActiveClipHit | null = null
  for (let i = 0; i < active.length; i++) {
    const c = active[i]
    const dur = clipDuration(c)
    const end = c.timeline_start + dur
    // Saved starts are rounded to 100 microseconds. Use the same precision at
    // both edges so frame 2/30 belongs to the clip stored at 0.0667.
    if (Math.round(clamped * 10000) >= Math.round(c.timeline_start * 10000) &&
        Math.round(clamped * 10000) < Math.round(end * 10000)) {
      const local = Math.max(0, Math.min(dur, clamped - c.timeline_start))
      const info = timelineOffsetToSourceInfo(c, local)
      const src = Math.min(c.source_end, c.source_start + info.sourceOffset)
      match = {
        clip: c,
        clipLocalTime: local,
        sourceTime: src,
        instantSpeed: info.instantSpeed,
        progressU: info.progressU,
      }
    }
  }
  return match
}

export function evaluateAudioVolume(
  baseVol: number,
  keyframes: AudioKeyframe[] | undefined,
  localTime: number,
): number {
  if (!keyframes || keyframes.length === 0) return Math.max(0, Math.min(2, baseVol))
  const sorted = [...keyframes].sort((a, b) => a.time - b.time)
  if (localTime <= sorted[0].time) return Math.max(0, Math.min(2, sorted[0].volume))
  if (localTime >= sorted[sorted.length - 1].time) return Math.max(0, Math.min(2, sorted[sorted.length - 1].volume))
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]
    const b = sorted[i + 1]
    if (localTime >= a.time && localTime <= b.time) {
      const frac = (localTime - a.time) / Math.max(0.0001, b.time - a.time)
      return Math.max(0, Math.min(2, a.volume + (b.volume - a.volume) * frac))
    }
  }
  return Math.max(0, Math.min(2, baseVol))
}

export function evaluateClipAnimation(
  anim: ClipAnimation | undefined,
  localTime: number,
  duration: number,
): { opacity: number; scale: number; txPct: number; tyPct: number; blurPx: number } {
  let opacity = 1
  let scale = 1
  let txPct = 0
  let tyPct = 0
  let blurPx = 0
  if (!anim || duration <= 0.05) return { opacity, scale, txPct, tyPct, blurPx }

  // In animation
  if (anim.in_type && anim.in_type !== 'none') {
    const d = Math.max(0.08, Math.min(anim.in_duration || 0.5, duration * 0.48))
    if (localTime < d) {
      const u = Math.max(0, Math.min(1, localTime / d))
      const ease = 1 - Math.pow(1 - u, 3)
      if (anim.in_type === 'fade') opacity *= ease
      else if (anim.in_type === 'zoom_in') scale *= 0.82 + 0.18 * ease
      else if (anim.in_type === 'slide_left') txPct += (1 - ease) * 65
      else if (anim.in_type === 'slide_right') txPct -= (1 - ease) * 65
      else if (anim.in_type === 'slide_up') tyPct += (1 - ease) * 65
      else if (anim.in_type === 'slide_down') tyPct -= (1 - ease) * 65
      else if (anim.in_type === 'blur_in') {
        opacity *= ease
        blurPx += (1 - ease) * 14
      }
    }
  }

  // Out animation
  if (anim.out_type && anim.out_type !== 'none') {
    const d = Math.max(0.08, Math.min(anim.out_duration || 0.5, duration * 0.48))
    const rem = duration - localTime
    if (rem < d) {
      const u = Math.max(0, Math.min(1, rem / d))
      const ease = 1 - Math.pow(1 - u, 3)
      if (anim.out_type === 'fade') opacity *= ease
      else if (anim.out_type === 'zoom_out') scale *= 0.82 + 0.18 * ease
      else if (anim.out_type === 'slide_left') txPct -= (1 - ease) * 65
      else if (anim.out_type === 'slide_right') txPct += (1 - ease) * 65
      else if (anim.out_type === 'slide_up') tyPct -= (1 - ease) * 65
      else if (anim.out_type === 'slide_down') tyPct += (1 - ease) * 65
    }
  }
  return { opacity, scale, txPct, tyPct, blurPx }
}

export function videoTrackRank(track: string): number {
  const m = /^V(\d+)$/.exec(track || '')
  return m ? parseInt(m[1], 10) : 1
}

export function getVideoTrackCount(project: ProjectState): number {
  let maxTrack = Math.max(2, project.video_track_count ?? 2)
  for (const c of project.clips) {
    const r = videoTrackRank(c.track)
    if (r > maxTrack) maxTrack = r
  }
  return Math.min(8, maxTrack)
}

export function getAudioTrackCount(project: ProjectState): number {
  let maxTrack = Math.max(1, project.audio_track_count ?? 2)
  for (const b of project.bgm_clips || []) {
    const ti = (b.track_index ?? 0) + 1
    if (ti > maxTrack) maxTrack = ti
  }
  for (const v of project.voiceover_clips || []) {
    const ti = (v.track_index ?? 1) + 1
    if (ti > maxTrack) maxTrack = ti
  }
  return Math.min(8, maxTrack)
}

export function findActiveVideoOverlaysAtTime(clips: TimelineClip[], t: number): ActiveClipHit[] {
  const overlays = expandCompoundClips(clips)
    .filter((c) => c.track !== 'V1' && !c.disabled)
    .sort((a, b) => videoTrackRank(a.track) - videoTrackRank(b.track) || a.timeline_start - b.timeline_start)
  const clamped = Math.max(0, t)
  // Group per track so touching clips on the same track never double-render at the exact seam
  const byTrack = new Map<string, ActiveClipHit>()
  for (let i = 0; i < overlays.length; i++) {
    const c = overlays[i]
    const dur = clipDuration(c)
    const end = c.timeline_start + dur
    // Saved starts are rounded to 100 microseconds. Use the same precision at
    // both edges so frame 2/30 belongs to the clip stored at 0.0667.
    if (Math.round(clamped * 10000) >= Math.round(c.timeline_start * 10000) &&
        Math.round(clamped * 10000) < Math.round(end * 10000)) {
      const local = Math.max(0, Math.min(dur, clamped - c.timeline_start))
      const info = timelineOffsetToSourceInfo(c, local)
      const src = Math.min(c.source_end, c.source_start + info.sourceOffset)
      byTrack.set(c.track, {
        clip: c,
        clipLocalTime: local,
        sourceTime: src,
        instantSpeed: info.instantSpeed,
        progressU: info.progressU,
      })
    }
  }
  return Array.from(byTrack.values()).sort(
    (a, b) => videoTrackRank(a.clip.track) - videoTrackRank(b.clip.track),
  )
}

export function findActiveAdjustmentAtTime(project: ProjectState, t: number): AdjustmentClip | null {
  const list = project.adjustment_clips || []
  for (let i = list.length - 1; i >= 0; i--) {
    const a = list[i]
    if (!a.disabled && t >= a.timeline_start && t < a.timeline_start + a.duration) {
      return a
    }
  }
  return null
}

export function computeSnapTime(
  rawTime: number,
  snapPoints: number[],
  pxPerSec: number,
  thresholdPx = 9,
): { time: number; snappedTo: number | null } {
  const threshSec = thresholdPx / Math.max(8, pxPerSec)
  let bestDist = threshSec
  let bestPt: number | null = null
  for (const pt of snapPoints) {
    const d = Math.abs(rawTime - pt)
    if (d <= bestDist) {
      bestDist = d
      bestPt = pt
    }
  }
  if (bestPt !== null) {
    return { time: bestPt, snappedTo: bestPt }
  }
  return { time: Math.round(Math.max(0, rawTime) * 1000) / 1000, snappedTo: null }
}

export function findActiveV2AtTime(clips: TimelineClip[], t: number): ActiveClipHit | null {
  const hits = findActiveVideoOverlaysAtTime(clips, t)
  return hits.length ? hits[hits.length - 1] : null
}

export function sourceTimeToTimeline(
  clips: TimelineClip[],
  assetId: string,
  sourceTime: number,
): number | null {
  for (const c of clips) {
    if (c.track !== 'V1' || c.disabled || c.asset_id !== assetId) continue
    if (sourceTime >= c.source_start - 0.05 && sourceTime <= c.source_end + 0.05) {
      const clamped = Math.max(c.source_start, Math.min(c.source_end, sourceTime))
      return c.timeline_start + sourceOffsetToTimelineOffset(c, clamped - c.source_start)
    }
  }
  return null
}

export interface TimelineMappedWord {
  word: string
  start: number
  end: number
}

export interface MappedSubtitle {
  id: string
  asset_id: string
  text: string
  secondary_text?: string
  start: number
  end: number
  clip_id: string
  track_index: number
  is_standalone: boolean
  words?: TimelineMappedWord[]
  style_override?: Partial<SubtitleStyle> | null
}

export function evaluateClipTransform(clip: TimelineClip, clipLocalTime: number) {
  const base = {
    scale: clip.transform.scale ?? 1,
    pos_x: clip.transform.pos_x ?? 0,
    pos_y: clip.transform.pos_y ?? 0,
    rotation: clip.transform.rotation ?? 0,
    opacity: clip.transform.opacity ?? 1,
    flip_horizontal: Boolean(clip.transform.flip_horizontal),
  }
  const kfs = clip.keyframes
  if (!kfs || kfs.length === 0) return base
  const sorted = [...kfs].sort((a, b) => a.time - b.time)
  if (clipLocalTime <= sorted[0].time) {
    return { ...base, ...sorted[0] }
  }
  if (clipLocalTime >= sorted[sorted.length - 1].time) {
    return { ...base, ...sorted[sorted.length - 1] }
  }
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]
    const b = sorted[i + 1]
    if (clipLocalTime >= a.time && clipLocalTime <= b.time) {
      const span = Math.max(0.0001, b.time - a.time)
      const rawT = (clipLocalTime - a.time) / span
      const easing = a.easing || 'ease_in_out'
      let t = rawT
      if (easing === 'linear') {
        t = rawT
      } else if (easing === 'ease_in') {
        t = rawT * rawT
      } else if (easing === 'ease_out') {
        t = 1 - (1 - rawT) * (1 - rawT)
      } else {
        t = rawT < 0.5 ? 2 * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 2) / 2
      }
      return {
        ...base,
        scale: a.scale + (b.scale - a.scale) * t,
        pos_x: a.pos_x + (b.pos_x - a.pos_x) * t,
        pos_y: a.pos_y + (b.pos_y - a.pos_y) * t,
        rotation: a.rotation + (b.rotation - a.rotation) * t,
        opacity: a.opacity + (b.opacity - a.opacity) * t,
      }
    }
  }
  return base
}

export function getSubtitleTrackCount(project: ProjectState): number {
  let maxTrack = Math.max(1, project.subtitle_track_count ?? 1)
  for (const s of project.subtitles) {
    if (!s.deleted && !s.is_silence && (s.track_index ?? 0) + 1 > maxTrack) {
      maxTrack = (s.track_index ?? 0) + 1
    }
  }
  return Math.min(6, maxTrack)
}

export function mapSubtitlesToTimeline(project: ProjectState): MappedSubtitle[] {
  const activeV1 = expandCompoundClips(recomputeV1(project.clips, project.magnet_enabled ?? true)).filter(
    (c) => c.track === 'V1' && !c.disabled,
  )
  const out: MappedSubtitle[] = []

  for (const sub of project.subtitles) {
    if (sub.deleted || sub.is_silence) continue
    const trackIdx = sub.track_index ?? 0
    const isStandalone = (sub.timeline_start != null && sub.timeline_end != null) || !sub.asset_id

    if (isStandalone) {
      const s = Math.max(0, sub.timeline_start ?? sub.source_start ?? 0)
      const e = sub.timeline_end ?? sub.source_end ?? s + 3
      if (e - s < 0.06) continue
      out.push({
        id: sub.id,
        asset_id: sub.asset_id || '',
        text: sub.text.trim(),
        secondary_text: sub.secondary_text?.trim() || '',
        start: s,
        end: e,
        clip_id: '',
        track_index: trackIdx,
        is_standalone: true,
        words: (sub.words ?? []).filter(w => !w.deleted).map(w => ({
          word:w.word, start:Math.min(e,Math.max(s,w.start)), end:Math.min(e,Math.max(s,w.end)),
        })),
        style_override: sub.style_override ?? null,
      })
      continue
    }

    if (!sub.text.trim()) continue

    for (const clip of activeV1) {
      if (clip.asset_id !== sub.asset_id) continue
      const ovStart = Math.max(sub.source_start, clip.source_start)
      const ovEnd = Math.min(sub.source_end, clip.source_end)
      if (ovEnd - ovStart < 0.06) continue
      const tlStart = clip.timeline_start + sourceOffsetToTimelineOffset(clip, ovStart - clip.source_start)
      const tlEnd = clip.timeline_start + sourceOffsetToTimelineOffset(clip, ovEnd - clip.source_start)
      const mappedWords: TimelineMappedWord[] = []
      if (sub.words && sub.words.length > 0) {
        for (const w of sub.words) {
          if (w.deleted || !w.word) continue
          const ws = Math.max(w.start, clip.source_start)
          const we = Math.min(w.end, clip.source_end)
          if (we <= ws) continue
          mappedWords.push({
            word: w.word,
            start: clip.timeline_start + sourceOffsetToTimelineOffset(clip, ws - clip.source_start),
            end: clip.timeline_start + sourceOffsetToTimelineOffset(clip, we - clip.source_start),
          })
        }
      }
      out.push({
        id: sub.id,
        asset_id: sub.asset_id,
        text: sub.text.trim(),
        secondary_text: sub.secondary_text?.trim() || '',
        start: tlStart,
        end: tlEnd,
        clip_id: clip.id,
        track_index: trackIdx,
        is_standalone: false,
        words: mappedWords.length ? mappedWords : undefined,
        style_override: sub.style_override ?? null,
      })
    }
  }
  out.sort((a, b) => a.start - b.start || a.track_index - b.track_index)
  return out
}

/** Approximate total time affected across all uses of this source on the main track. */
export function transcriptEditDuration(clips: TimelineClip[], sub: SubtitleSegment): number {
  if (!sub.asset_id || (!sub.deleted && sub.source_end - sub.source_start < .06)) return 0
  let duration = 0
  for (const c of clips) {
    if (c.track !== 'V1' || c.asset_id !== sub.asset_id || !!c.disabled !== !!sub.deleted) continue
    const start = Math.max(c.source_start, sub.source_start)
    const end = Math.min(c.source_end, sub.source_end)
    if (end - start < (sub.deleted ? .04 : .05)) continue
    // Restoration enables the entire disabled slice, including any padding.
    duration += sub.deleted ? clipDuration(c) :
      sourceOffsetToTimelineOffset(c, end - c.source_start) - sourceOffsetToTimelineOffset(c, start - c.source_start)
  }
  return duration
}

/** Disable overlapping parts of the active V1 clips for this source. */
export function cutSourceIntervalOnV1(
  clips: TimelineClip[],
  assetId: string,
  cutStart: number,
  cutEnd: number,
  isSilence: boolean,
  magnetEnabled = true,
): TimelineClip[] {
  if (cutEnd - cutStart < 0.06) return clips
  const result: TimelineClip[] = []
  const uid = () => `clip_${Math.random().toString(36).slice(2, 10)}`

  for (const c of clips) {
    if (c.track !== 'V1' || c.disabled || c.asset_id !== assetId) {
      result.push(c)
      continue
    }
    const ovStart = Math.max(c.source_start, cutStart)
    const ovEnd = Math.min(c.source_end, cutEnd)
    if (ovEnd - ovStart < 0.05) {
      result.push(c)
      continue
    }

    // Left kept part
    if (ovStart - c.source_start >= 0.05) {
      result.push({
        ...c,
        id: uid(),
        source_start: c.source_start,
        source_end: Math.round(ovStart * 1000) / 1000,
      })
    }
    // Cut part (kept as disabled for non-destructive restore!)
    result.push({
      ...c,
      id: uid(),
      source_start: Math.round(ovStart * 1000) / 1000,
      source_end: Math.round(ovEnd * 1000) / 1000,
      disabled: true,
      is_silence: isSilence,
    })
    // Right kept part
    if (c.source_end - ovEnd >= 0.05) {
      result.push({
        ...c,
        id: uid(),
        source_start: Math.round(ovEnd * 1000) / 1000,
        source_end: c.source_end,
      })
    }
  }

  return recomputeV1(result, magnetEnabled)
}

export function restoreSourceIntervalOnV1(
  clips: TimelineClip[],
  assetId: string,
  start: number,
  end: number,
  magnetEnabled = true,
): TimelineClip[] {
  const updated = clips.map((c) => {
    if (c.track !== 'V1' || !c.disabled || c.asset_id !== assetId) return c
    const ovStart = Math.max(c.source_start, start)
    const ovEnd = Math.min(c.source_end, end)
    if (ovEnd - ovStart >= 0.04) {
      return { ...c, disabled: false }
    }
    return c
  })
  return recomputeV1(updated, magnetEnabled)
}

export function formatTimecode(sec: number): string {
  const s = Math.max(0, sec)
  const mins = Math.floor(s / 60)
  const hrs = Math.floor(mins / 60)
  const remMin = mins % 60
  const remSec = Math.floor(s % 60)
  const tenths = Math.floor((s - Math.floor(s)) * 10)
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(remMin).padStart(2, '0')}:${String(remSec).padStart(2, '0')}.${tenths}`
  }
  return `${String(remMin).padStart(2, '0')}:${String(remSec).padStart(2, '0')}.${tenths}`
}

export function formatShortDur(sec: number): string {
  const s = Math.max(0, Math.round(sec))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
}

export function applySubtitlePreset(
  preset: 'classic' | 'box' | 'yellow' | 'minimal',
  prev: ProjectState['subtitle_style'],
): ProjectState['subtitle_style'] {
  if (preset === 'box') {
    return {
      ...prev,
      preset,
      color: '#FFFFFF',
      outline_color: '#000000',
      outline_width: 0,
      bg_enabled: true,
      bg_color: 'rgba(0,0,0,0.68)',
    }
  }
  if (preset === 'yellow') {
    return {
      ...prev,
      preset,
      color: '#FFE047',
      outline_color: '#111111',
      outline_width: 3,
      bg_enabled: false,
    }
  }
  if (preset === 'minimal') {
    return {
      ...prev,
      preset,
      color: '#F8FAFC',
      outline_color: '#000000',
      outline_width: 1.2,
      bg_enabled: false,
    }
  }
  return {
    ...prev,
    preset: 'classic',
    color: '#FFFFFF',
    outline_color: '#000000',
    outline_width: 2.5,
    bg_enabled: false,
  }
}

export function getActiveSpeechWindows(
  subtitles: SubtitleSegment[],
  clips: TimelineClip[],
  magnetEnabled = true,
  voiceoverClips: VoiceoverClip[] = [],
): Array<[number, number]> {
  const activeV1 = expandCompoundClips(recomputeV1(clips, magnetEnabled)).filter(
    (c) => c.track === 'V1' && !c.disabled,
  )
  const windows: Array<[number, number]> = []
  for (const sub of subtitles) {
    if (sub.deleted || sub.is_silence || !sub.text.trim()) continue
    if (sub.timeline_start != null && sub.timeline_end != null) {
      if (sub.timeline_end - sub.timeline_start >= 0.05) {
        windows.push([sub.timeline_start, sub.timeline_end])
      }
      continue
    }
    for (const clip of activeV1) {
      if (clip.asset_id !== sub.asset_id) continue
      const ovStart = Math.max(sub.source_start, clip.source_start)
      const ovEnd = Math.min(sub.source_end, clip.source_end)
      if (ovEnd - ovStart < 0.05) continue
      const tlStart = clip.timeline_start + sourceOffsetToTimelineOffset(clip, ovStart - clip.source_start)
      const tlEnd = clip.timeline_start + sourceOffsetToTimelineOffset(clip, ovEnd - clip.source_start)
      windows.push([tlStart, tlEnd])
    }
  }
  for (const vo of voiceoverClips) {
    if (vo.disabled) continue
    const dur = audioDuration(vo)
    if (dur >= 0.05) {
      windows.push([vo.timeline_start || 0, (vo.timeline_start || 0) + dur])
    }
  }
  return windows
}

/** Non-drop timecode. Omit the hour field on short projects to fit narrow monitors. */
export function formatFrameTime(sec: number, fps: number): string {
  const rate = Math.max(1, fps || 30)
  const nominal = Math.round(rate)
  const totalFrames = Math.floor(Math.max(0, sec) * rate + 1e-7)
  const seconds = Math.floor(totalFrames / nominal)
  const fields = [Math.floor(seconds / 60) % 60, seconds % 60, totalFrames % nominal]
  if (seconds >= 3600) fields.unshift(Math.floor(seconds / 3600))
  return fields.map((value) => String(value).padStart(2, '0')).join(':')
}
