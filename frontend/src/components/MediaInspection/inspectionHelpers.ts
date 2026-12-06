import type {
  CameraMotionType,
  MediaAsset,
  ReviewStatus,
  SceneSegment,
  ShotScaleType,
} from '../../types'
import { resolveApiUrl } from '../../utils/nativeBridge'

export function formatSec(sec: number | null | undefined): string {
  const s = Math.max(0, Number.isFinite(sec ?? NaN) ? Number(sec) : 0)
  const mins = Math.floor(s / 60)
  const rem = s - mins * 60
  if (mins > 0) {
    return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`
  }
  return `${rem.toFixed(1)}s`
}

export function formatDurationChinese(sec: number | null | undefined): string {
  const s = Math.max(0, Number.isFinite(sec ?? NaN) ? Number(sec) : 0)
  if (s >= 3600) {
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    return `${h}时${m}分`
  }
  if (s >= 60) {
    const m = Math.floor(s / 60)
    const rem = Math.round(s % 60)
    return `${m}分${rem}秒`
  }
  return `${s.toFixed(1)}秒`
}

export const ISSUE_LABELS: Record<string, { label: string; severity: 'warn' | 'danger' }> = {
  blur: { label: '模糊', severity: 'danger' },
  blurry: { label: '模糊', severity: 'danger' },
  overexposed: { label: '过曝', severity: 'warn' },
  underexposed: { label: '欠曝', severity: 'warn' },
  shaky: { label: '抖动', severity: 'warn' },
  shake: { label: '抖动', severity: 'warn' },
  noisy_audio: { label: '音频噪', severity: 'warn' },
  audio_clipping: { label: '爆音', severity: 'danger' },
  low_light: { label: '偏暗', severity: 'warn' },
  noisy: { label: '噪点多', severity: 'warn' },
}

export function getIssueBadge(issue: string): { label: string; severity: 'warn' | 'danger' } {
  const key = issue.toLowerCase().trim()
  return ISSUE_LABELS[key] || { label: issue, severity: 'warn' }
}

export const ROLE_LABELS: Record<string, { label: string; cls: string }> = {
  opener: {
    label: '开头',
    cls: 'bg-cyan-500/15 border-cyan-400/40 text-cyan-200',
  },
  body: {
    label: '主体',
    cls: 'bg-emerald-500/15 border-emerald-400/40 text-emerald-200',
  },
  broll: {
    label: '空镜',
    cls: 'bg-sky-500/15 border-sky-400/40 text-sky-200',
  },
  transition: {
    label: '过渡',
    cls: 'bg-violet-500/15 border-violet-400/40 text-violet-200',
  },
  ending: {
    label: '结尾',
    cls: 'bg-amber-500/15 border-amber-400/40 text-amber-200',
  },
}

export const SHOT_SCALE_LABELS: Record<ShotScaleType, string> = {
  wide: '远景',
  medium: '中景',
  close_up: '近景',
  extreme_close_up: '特写',
  unknown: '景别未知',
}

export const CAMERA_MOTION_LABELS: Record<CameraMotionType, string> = {
  static: '固定机位',
  handheld: '手持拍摄',
  pan: '摇镜平移',
  zoom_in: '推近',
  zoom_out: '拉远',
  tilt: '俯仰运镜',
  unknown: '运镜未知',
}

export const STATUS_META: Record<
  ReviewStatus,
  { label: string; shortLabel: string; badgeCls: string; activeBtnCls: string }
> = {
  KEEP: {
    label: '保留',
    shortLabel: '保留',
    badgeCls: 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200',
    activeBtnCls: 'bg-emerald-500/25 border-emerald-400 text-emerald-200 font-semibold',
  },
  MAYBE: {
    label: '待定',
    shortLabel: '待定',
    badgeCls: 'bg-amber-500/20 border-amber-400/50 text-amber-200',
    activeBtnCls: 'bg-amber-500/25 border-amber-400 text-amber-200 font-semibold',
  },
  REJECT: {
    label: '排除',
    shortLabel: '排除',
    badgeCls: 'bg-rose-500/20 border-rose-400/50 text-rose-200',
    activeBtnCls: 'bg-rose-500/25 border-rose-400 text-rose-200 font-semibold',
  },
  UNREVIEWED: {
    label: '未审核',
    shortLabel: '未审',
    badgeCls: 'bg-zinc-700/40 border-zinc-600/60 text-zinc-300',
    activeBtnCls: 'bg-zinc-700/60 border-zinc-500 text-zinc-100',
  },
}

export function getScoreTierClass(score: number): string {
  if (score >= 80) return 'bg-emerald-500/20 border-emerald-400/50 text-emerald-300'
  if (score >= 65) return 'bg-[#00D4DA]/20 border-[#00D4DA]/50 text-[#00D4DA]'
  if (score >= 50) return 'bg-amber-500/20 border-amber-400/50 text-amber-300'
  return 'bg-zinc-700/40 border-zinc-600/60 text-zinc-300'
}

export function getEffectiveRange(seg: SceneSegment): {
  start: number
  end: number
  duration: number
  isTrimmed: boolean
} {
  const start = seg.trim_start != null ? seg.trim_start : seg.source_start
  const end = seg.trim_end != null ? seg.trim_end : seg.source_end
  const safeStart = Math.max(seg.source_start, Math.min(start, seg.source_end))
  const safeEnd = Math.max(safeStart, Math.min(end, seg.source_end))
  const isTrimmed =
    (seg.trim_start != null && Math.abs(seg.trim_start - seg.source_start) > 0.05) ||
    (seg.trim_end != null && Math.abs(seg.trim_end - seg.source_end) > 0.05)
  return {
    start: safeStart,
    end: safeEnd,
    duration: Math.max(0, safeEnd - safeStart),
    isTrimmed,
  }
}

export function getSegmentThumbUrl(seg: SceneSegment, assets: MediaAsset[]): string {
  const firstKf = seg.keyframe_urls?.[0]
  if (firstKf) return resolveApiUrl(firstKf)
  const asset = assets.find((a) => a.id === seg.asset_id)
  if (asset?.thumbnail_url) return resolveApiUrl(asset.thumbnail_url)
  if (asset?.image_url) return resolveApiUrl(asset.image_url)
  return ''
}

export function getSegmentPlaybackUrl(
  seg: SceneSegment,
  assets: MediaAsset[],
): { url: string; mediaType: 'video' | 'image' } {
  const asset = assets.find((a) => a.id === seg.asset_id)
  const mediaType = seg.media_type || asset?.media_type || 'video'
  if (mediaType === 'image') {
    const raw = asset?.image_url || seg.keyframe_urls?.[0] || asset?.thumbnail_url || ''
    return { url: resolveApiUrl(raw), mediaType: 'image' }
  }
  const raw = asset?.proxy_url || ''
  return { url: resolveApiUrl(raw), mediaType: 'video' }
}
