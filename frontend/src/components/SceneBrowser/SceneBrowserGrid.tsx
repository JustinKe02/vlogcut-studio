import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckSquare,
  Clock,
  Copy,
  Film,
  HelpCircle,
  Image as ImageIcon,
  Layers,
  Loader2,
  Merge,
  Mic,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  Scissors,
  Sparkles,
  Square,
  Star,
  Trash2,
  Volume2,
  X,
} from 'lucide-react'
import { useEditorStore } from '../../store/editorStore'
import { useInspectionStore } from '../../store/inspectionStore'
import type { SceneSegment, SegmentSearchHit } from '../../types'
import { resolveApiUrl } from '../../utils/nativeBridge'
import {
  CAMERA_MOTION_LABELS,
  formatSec,
  getEffectiveRange,
  getIssueBadge,
  getScoreTierClass,
  getSegmentPlaybackUrl,
  getSegmentThumbUrl,
  ROLE_LABELS,
  SHOT_SCALE_LABELS,
  STATUS_META,
} from '../MediaInspection/inspectionHelpers'

interface DisplayItem {
  segment: SceneSegment
  searchHit?: SegmentSearchHit
}

const SCORE_DIMS: Array<{ key: 'quality' | 'content' | 'visual' | 'audio' | 'editing_fit'; label: string; color: string }> = [
  { key: 'quality', label: '技术质量', color: 'bg-cyan-400' },
  { key: 'content', label: '内容价值', color: 'bg-emerald-400' },
  { key: 'visual', label: '视觉表现', color: 'bg-violet-400' },
  { key: 'audio', label: '声音价值', color: 'bg-amber-400' },
  { key: 'editing_fit', label: '剪辑适配', color: 'bg-sky-400' },
]

export const SceneBrowserGrid: React.FC = () => {
  const project = useEditorStore((s) => s.project)
  const assets = project?.assets || []
  const projectId = project?.id || ''

  const allSegments = useInspectionStore((s) => s.allSegments)
  const segments = useInspectionStore((s) => s.segments)
  const searchActive = useInspectionStore((s) => s.searchActive)
  const searchHits = useInspectionStore((s) => s.searchHits)
  const searchQuery = useInspectionStore((s) => s.searchQuery)
  const selectedSegmentId = useInspectionStore((s) => s.selectedSegmentId)
  const selectedSegmentDetail = useInspectionStore((s) => s.selectedSegmentDetail)
  const detailLoading = useInspectionStore((s) => s.detailLoading)
  const selectedBatchIds = useInspectionStore((s) => s.selectedBatchIds)

  const selectSegment = useInspectionStore((s) => s.selectSegment)
  const toggleBatchSelect = useInspectionStore((s) => s.toggleBatchSelect)
  const setSegmentStatus = useInspectionStore((s) => s.setSegmentStatus)
  const toggleFavorite = useInspectionStore((s) => s.toggleFavorite)
  const trimSegment = useInspectionStore((s) => s.trimSegment)
  const adjustBoundary = useInspectionStore((s) => s.adjustBoundary)
  const clearSearch = useInspectionStore((s) => s.clearSearch)
  const removeAssetsFromProject = useInspectionStore((s) => s.removeAssetsFromProject)

  const handleRemoveAsset = (assetId: string, assetName: string) => {
    if (!projectId) return
    const ok = window.confirm(
      `确定将素材「${assetName || assetId}」从当前工程移除吗？\n\n将一并移除该素材的初检镜头和时间轴片段，绝不会删除电脑硬盘中的原始文件。`,
    )
    if (ok) {
      void removeAssetsFromProject(projectId, [assetId])
    }
  }

  // Map search hits to full SceneSegments when search is active
  const displayItems: DisplayItem[] = useMemo(() => {
    if (searchActive) {
      const segMap = new Map(allSegments.map((s) => [s.segment_id, s]))
      const list: DisplayItem[] = []
      for (const hit of searchHits) {
        const seg = hit.segment || segMap.get(hit.segment_id)
        if (seg) {
          list.push({ segment: seg, searchHit: hit })
        }
      }
      return list
    }
    return segments.map((segment) => ({ segment }))
  }, [searchActive, searchHits, allSegments, segments])

  const detailSeg = selectedSegmentDetail?.segment || null

  // Detail drawer playback & trim/boundary state
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [loopClip, setLoopClip] = useState(true)
  const [curTime, setCurTime] = useState(0)

  const [trimStart, setTrimStart] = useState(0)
  const [trimEnd, setTrimEnd] = useState(0)
  const [splitTime, setSplitTime] = useState(0)
  const [savingTrim, setSavingTrim] = useState(false)
  const [adjustingBoundary, setAdjustingBoundary] = useState(false)

  useEffect(() => {
    if (!detailSeg) return
    const eff = getEffectiveRange(detailSeg)
    setTrimStart(Number(eff.start.toFixed(2)))
    setTrimEnd(Number(eff.end.toFixed(2)))
    const mid = (detailSeg.source_start + detailSeg.source_end) / 2
    setSplitTime(Number(mid.toFixed(2)))
    setCurTime(eff.start)
    setIsPlaying(false)
    if (videoRef.current) {
      try {
        videoRef.current.pause()
        videoRef.current.currentTime = eff.start
      } catch {
        // ignore seek before metadata load
      }
    }
  }, [detailSeg?.segment_id, detailSeg?.trim_start, detailSeg?.trim_end, detailSeg?.source_start, detailSeg?.source_end])

  // Enforce bounded playback within [trimStart, trimEnd]
  useEffect(() => {
    const v = videoRef.current
    if (!v || !detailSeg || detailSeg.media_type === 'image') return

    const onTimeUpdate = () => {
      const t = v.currentTime
      setCurTime(t)
      if (t >= trimEnd - 0.03) {
        if (loopClip) {
          v.currentTime = trimStart
          if (!v.paused) {
            void v.play().catch(() => {})
          }
        } else {
          v.pause()
          v.currentTime = trimStart
          setIsPlaying(false)
        }
      } else if (t < trimStart - 0.15) {
        v.currentTime = trimStart
      }
    }

    const onLoadedMetadata = () => {
      try {
        v.currentTime = trimStart
        setCurTime(trimStart)
      } catch {
        // ignore
      }
    }

    v.addEventListener('timeupdate', onTimeUpdate)
    v.addEventListener('loadedmetadata', onLoadedMetadata)
    return () => {
      v.removeEventListener('timeupdate', onTimeUpdate)
      v.removeEventListener('loadedmetadata', onLoadedMetadata)
    }
  }, [detailSeg?.segment_id, detailSeg?.media_type, trimStart, trimEnd, loopClip])

  const handleTogglePlay = () => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) {
      if (v.currentTime < trimStart || v.currentTime >= trimEnd - 0.05) {
        v.currentTime = trimStart
      }
      void v.play().then(() => setIsPlaying(true)).catch(() => setIsPlaying(false))
    } else {
      v.pause()
      setIsPlaying(false)
    }
  }

  const handleSeekInRange = (t: number) => {
    const clamped = Math.max(trimStart, Math.min(trimEnd, t))
    setCurTime(clamped)
    if (videoRef.current) {
      videoRef.current.currentTime = clamped
    }
  }

  const handleSaveTrim = async () => {
    if (!detailSeg || !projectId) return
    setSavingTrim(true)
    try {
      const isFull =
        Math.abs(trimStart - detailSeg.source_start) < 0.05 &&
        Math.abs(trimEnd - detailSeg.source_end) < 0.05
      await trimSegment(
        projectId,
        detailSeg.segment_id,
        isFull ? null : Number(trimStart.toFixed(2)),
        isFull ? null : Number(trimEnd.toFixed(2)),
      )
    } finally {
      setSavingTrim(false)
    }
  }

  const handleSplit = async () => {
    if (!detailSeg || !projectId) return
    setAdjustingBoundary(true)
    try {
      await adjustBoundary(projectId, detailSeg.segment_id, {
        action: 'split',
        split_time: Number(splitTime.toFixed(2)),
      })
    } finally {
      setAdjustingBoundary(false)
    }
  }

  const handleMergeNext = async () => {
    if (!detailSeg || !projectId) return
    setAdjustingBoundary(true)
    try {
      await adjustBoundary(projectId, detailSeg.segment_id, {
        action: 'merge_next',
      })
    } finally {
      setAdjustingBoundary(false)
    }
  }

  const playbackInfo = detailSeg ? getSegmentPlaybackUrl(detailSeg, assets) : null
  const segSpan = detailSeg ? Math.max(0.1, detailSeg.source_end - detailSeg.source_start) : 1

  return (
    <div className="flex-1 min-h-0 flex overflow-hidden">
      {/* Main Responsive Card Grid */}
      <div className="flex-1 min-w-0 overflow-y-auto p-3.5">
        {searchActive && (
          <div className="mb-3 px-3 py-2 rounded-lg bg-[#00D4DA]/10 border border-[#00D4DA]/35 flex items-center justify-between text-xs">
            <div className="flex items-center gap-2 text-cyan-200">
              <Sparkles className="w-3.5 h-3.5 text-[#00D4DA]" />
              <span>
                自然语言检索「<span className="font-semibold text-white">{searchQuery}</span>」共命中{' '}
                <span className="font-mono font-semibold text-[#00D4DA]">{displayItems.length}</span> 个镜头
              </span>
            </div>
            <button
              onClick={clearSearch}
              className="px-2 py-0.5 rounded bg-[#181B22] hover:bg-[#242834] text-[11px] text-zinc-300 flex items-center gap-1"
            >
              <X className="w-3 h-3" />
              <span>清除搜索</span>
            </button>
          </div>
        )}

        {displayItems.length === 0 ? (
          <div className="h-64 flex flex-col items-center justify-center text-center text-zinc-500 space-y-2">
            <Film className="w-9 h-9 text-zinc-600" />
            <div className="text-sm font-medium text-zinc-300">
              {searchActive ? '没有匹配该描述的镜头' : '当前筛选条件下暂无镜头'}
            </div>
            <div className="text-xs text-zinc-500 max-w-sm">
              {searchActive
                ? '可以尝试更通用的场景/主体关键词（如“人物”“室内”“吃饭”“日落”），或清除搜索查看全部镜头。'
                : '请调整左侧筛选条件，或点击上方「开始 AI 素材初检」生成镜头级索引。'}
            </div>
          </div>
        ) : (
          <div
            className={`grid gap-3 ${
              detailSeg
                ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-2 xl:grid-cols-3'
                : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5'
            }`}
          >
            {displayItems.map(({ segment: seg, searchHit }) => {
              const isSelected = selectedSegmentId === seg.segment_id
              const isBatchChecked = selectedBatchIds.includes(seg.segment_id)
              const thumbUrl = getSegmentThumbUrl(seg, assets)
              const eff = getEffectiveRange(seg)
              const statusMeta = STATUS_META[seg.review_status]
              const scoreVal = Math.round(seg.score?.overall ?? 0)
              const issues = seg.quality?.issues || []
              const reasons = (searchHit?.matched_reasons?.length
                ? searchHit.matched_reasons
                : searchHit?.reason
                  ? [searchHit.reason]
                  : seg.score?.reasons) || []
              const roleMeta = seg.score?.suggested_role
                ? ROLE_LABELS[seg.score.suggested_role]
                : null

              return (
                <div
                  key={seg.segment_id}
                  onClick={() => selectSegment(projectId, seg.segment_id)}
                  className={`group rounded-xl overflow-hidden border flex flex-col cursor-pointer transition bg-[#15171C] ${
                    isSelected
                      ? 'border-[#00D4DA] ring-1 ring-[#00D4DA]/45 shadow-lg shadow-cyan-500/10'
                      : isBatchChecked
                        ? 'border-cyan-400/60 bg-[#181C24]'
                        : 'border-[#252832] hover:border-[#3A4050]'
                  }`}
                >
                  {/* Thumbnail Header */}
                  <div className="relative aspect-video bg-[#0C0D10] overflow-hidden shrink-0">
                    {thumbUrl ? (
                      <img
                        src={thumbUrl}
                        alt={seg.asset_name}
                        loading="lazy"
                        className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-300"
                      />
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center text-zinc-600">
                        {seg.media_type === 'image' ? (
                          <ImageIcon className="w-7 h-7" />
                        ) : (
                          <Film className="w-7 h-7" />
                        )}
                        <span className="text-[10px] mt-1">暂无关键帧</span>
                      </div>
                    )}

                    {/* Top-left: Batch Checkbox + Review Status */}
                    <div className="absolute top-1.5 left-1.5 flex items-center gap-1">
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          toggleBatchSelect(seg.segment_id)
                        }}
                        className={`p-1 rounded bg-black/65 backdrop-blur-sm border transition ${
                          isBatchChecked
                            ? 'border-[#00D4DA] text-[#00D4DA]'
                            : 'border-white/15 text-zinc-300 hover:text-white'
                        }`}
                        title="勾选以批量操作"
                      >
                        {isBatchChecked ? (
                          <CheckSquare className="w-3.5 h-3.5" />
                        ) : (
                          <Square className="w-3.5 h-3.5" />
                        )}
                      </button>
                      <span
                        className={`px-1.5 py-0.5 rounded border text-[10px] font-medium backdrop-blur-sm ${statusMeta.badgeCls}`}
                      >
                        {statusMeta.shortLabel}
                      </span>
                      {seg.duplicate_group_id && (
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[10px] flex items-center gap-0.5 backdrop-blur-sm ${
                            seg.is_duplicate_recommended
                              ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-200'
                              : 'bg-amber-500/20 border-amber-400/45 text-amber-200'
                          }`}
                          title={seg.is_duplicate_recommended ? '重复镜头组中的推荐保留项' : '检测到相似重复镜头'}
                        >
                          <Copy className="w-2.5 h-2.5" />
                          <span>{seg.is_duplicate_recommended ? '推荐' : '重复'}</span>
                        </span>
                      )}
                    </div>

                    {/* Top-right: Score Pill + Favorite */}
                    <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
                      <span
                        className={`px-1.5 py-0.5 rounded border text-[11px] font-mono font-bold backdrop-blur-sm ${getScoreTierClass(scoreVal)}`}
                        title={`综合评分 ${scoreVal} / 100 · 置信度 ${Math.round((seg.confidence ?? 0.5) * 100)}%`}
                      >
                        {scoreVal}
                      </span>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          void toggleFavorite(projectId, seg.segment_id)
                        }}
                        className={`p-1 rounded bg-black/65 backdrop-blur-sm border transition ${
                          seg.is_favorite
                            ? 'border-amber-400/70 text-amber-300'
                            : 'border-white/15 text-zinc-400 hover:text-amber-300'
                        }`}
                        title="收藏 (F)"
                      >
                        <Star className={`w-3.5 h-3.5 ${seg.is_favorite ? 'fill-amber-300' : ''}`} />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          handleRemoveAsset(seg.asset_id, seg.asset_name)
                        }}
                        className="p-1 rounded bg-black/65 backdrop-blur-sm border border-white/15 text-zinc-400 hover:text-rose-400 hover:border-rose-400/60 transition"
                        title="从工程移除此素材（不删硬盘原片）"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {/* Bottom overlay: Range + Media indicators */}
                    <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-2 py-1.5 flex items-center justify-between text-[10px] text-zinc-200">
                      <span className="font-mono flex items-center gap-1">
                        <Clock className="w-3 h-3 text-[#00D4DA]" />
                        {formatSec(eff.start)} - {formatSec(eff.end)}
                        {eff.isTrimmed && (
                          <span className="px-1 rounded bg-[#00D4DA]/25 text-[#00D4DA] text-[9px]">
                            已精简
                          </span>
                        )}
                      </span>
                      <div className="flex items-center gap-1">
                        {seg.has_speech && (
                          <span
                            className="px-1 py-0.5 rounded bg-cyan-500/25 text-cyan-200 flex items-center gap-0.5"
                            title="包含人声口播"
                          >
                            <Mic className="w-2.5 h-2.5" />
                            口播
                          </span>
                        )}
                        {roleMeta && (
                          <span className={`px-1 py-0.5 rounded border text-[9px] ${roleMeta.cls}`}>
                            {roleMeta.label}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Card Body */}
                  <div className="p-2.5 flex-1 flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-1 text-[11px]">
                      <span className="font-medium text-zinc-100 truncate" title={seg.asset_name}>
                        {seg.asset_name || seg.asset_id}
                      </span>
                      <span className="text-[10px] font-mono text-zinc-500 shrink-0">
                        {eff.duration.toFixed(1)}s
                      </span>
                    </div>

                    {/* AI Summary */}
                    <p
                      className="text-[11px] text-zinc-300 leading-snug line-clamp-2 min-h-[2.1em]"
                      title={seg.summary || seg.transcript_snippet}
                    >
                      {seg.summary || seg.transcript_snippet || '本地已完成基础特征分析，点击查看详情与预览'}
                    </p>

                    {/* Tags: Scene / Subjects / Actions / Shot scale */}
                    <div className="flex flex-wrap gap-1">
                      {seg.scene_type && seg.scene_type !== 'unknown' && (
                        <span className="px-1.5 py-0.5 rounded bg-[#1E222D] border border-[#2D3242] text-[10px] text-cyan-200">
                          {seg.scene_type}
                        </span>
                      )}
                      {seg.shot_scale && seg.shot_scale !== 'unknown' && (
                        <span className="px-1.5 py-0.5 rounded bg-[#1C1F27] border border-[#2B2F3B] text-[10px] text-zinc-300">
                          {SHOT_SCALE_LABELS[seg.shot_scale]}
                        </span>
                      )}
                      {(seg.subjects || []).slice(0, 2).map((sub) => (
                        <span
                          key={`sub-${sub}`}
                          className="px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/25 text-[10px] text-emerald-300"
                        >
                          {sub}
                        </span>
                      ))}
                      {(seg.actions || []).slice(0, 1).map((act) => (
                        <span
                          key={`act-${act}`}
                          className="px-1.5 py-0.5 rounded bg-violet-500/10 border border-violet-500/25 text-[10px] text-violet-300"
                        >
                          {act}
                        </span>
                      ))}
                    </div>

                    {/* Quality Issues Warning Badges */}
                    {issues.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {issues.map((iss) => {
                          const badge = getIssueBadge(iss)
                          return (
                            <span
                              key={iss}
                              className={`px-1.5 py-0.5 rounded text-[10px] border flex items-center gap-0.5 ${
                                badge.severity === 'danger'
                                  ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                                  : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                              }`}
                            >
                              <AlertTriangle className="w-2.5 h-2.5" />
                              <span>{badge.label}</span>
                            </span>
                          )
                        })}
                      </div>
                    )}

                    {/* Explainable Reasons Footer */}
                    {reasons.length > 0 && (
                      <div
                        className="mt-auto pt-1 text-[10px] text-zinc-400 truncate border-t border-[#22252F]"
                        title={reasons.join(' · ')}
                      >
                        <span className="text-zinc-500">理由：</span>
                        {reasons.slice(0, 2).join(' · ')}
                      </div>
                    )}

                    {/* Instant Action Bar */}
                    <div className="grid grid-cols-3 gap-1 pt-1.5">
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          void setSegmentStatus(projectId, seg.segment_id, 'KEEP')
                        }}
                        className={`py-1 rounded border text-[11px] flex items-center justify-center gap-0.5 transition ${
                          seg.review_status === 'KEEP'
                            ? STATUS_META.KEEP.activeBtnCls
                            : 'bg-[#1A1D24] border-[#2B303C] text-zinc-300 hover:border-emerald-400/60 hover:text-emerald-300'
                        }`}
                        title="保留此镜头 (快捷键 1 / K)"
                      >
                        <Check className="w-3 h-3" />
                        <span>保留</span>
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          void setSegmentStatus(projectId, seg.segment_id, 'MAYBE')
                        }}
                        className={`py-1 rounded border text-[11px] flex items-center justify-center gap-0.5 transition ${
                          seg.review_status === 'MAYBE'
                            ? STATUS_META.MAYBE.activeBtnCls
                            : 'bg-[#1A1D24] border-[#2B303C] text-zinc-300 hover:border-amber-400/60 hover:text-amber-300'
                        }`}
                        title="标记为待定 (快捷键 2 / M)"
                      >
                        <HelpCircle className="w-3 h-3" />
                        <span>待定</span>
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          void setSegmentStatus(projectId, seg.segment_id, 'REJECT')
                        }}
                        className={`py-1 rounded border text-[11px] flex items-center justify-center gap-0.5 transition ${
                          seg.review_status === 'REJECT'
                            ? STATUS_META.REJECT.activeBtnCls
                            : 'bg-[#1A1D24] border-[#2B303C] text-zinc-300 hover:border-rose-400/60 hover:text-rose-300'
                        }`}
                        title="排除此镜头，原片不删除 (快捷键 3 / X)"
                      >
                        <X className="w-3 h-3" />
                        <span>排除</span>
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Right Detail Drawer when a segment is selected */}
      {detailSeg && (
        <aside className="w-[380px] xl:w-[410px] shrink-0 border-l border-[#242730] bg-[#121318] flex flex-col min-h-0">
          {/* Drawer Header */}
          <div className="px-3.5 py-2.5 border-b border-[#242730] flex items-center justify-between gap-2 shrink-0">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-white truncate" title={detailSeg.asset_name}>
                {detailSeg.asset_name}
              </div>
              <div className="text-[10px] text-zinc-400 font-mono">
                源区间 {formatSec(detailSeg.source_start)} - {formatSec(detailSeg.source_end)} ·{' '}
                {CAMERA_MOTION_LABELS[detailSeg.camera_motion] || '未知运镜'}
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                onClick={() => handleRemoveAsset(detailSeg.asset_id, detailSeg.asset_name)}
                className="px-2 py-1 rounded bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-300 text-[11px] flex items-center gap-1 transition"
                title="从当前工程移除此素材（不会删除硬盘原片）"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>移除素材</span>
              </button>
              <button
                onClick={() => selectSegment(projectId, null)}
                className="p-1 rounded hover:bg-[#242834] text-zinc-400 hover:text-white"
                title="关闭镜头详情"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Drawer Body */}
          <div className="flex-1 overflow-y-auto p-3.5 space-y-3.5">
            {/* Bounded Video / Image Short Preview Player */}
            <div className="rounded-lg overflow-hidden border border-[#282C38] bg-black">
              {playbackInfo?.mediaType === 'image' ? (
                <div className="relative aspect-video bg-black flex items-center justify-center">
                  {playbackInfo.url ? (
                    <img
                      src={playbackInfo.url}
                      alt={detailSeg.asset_name}
                      className="max-w-full max-h-full object-contain"
                    />
                  ) : (
                    <div className="text-xs text-zinc-500">图片预览不可用</div>
                  )}
                </div>
              ) : (
                <>
                  <div className="relative aspect-video bg-black flex items-center justify-center">
                    {playbackInfo?.url ? (
                      <video
                        ref={videoRef}
                        src={playbackInfo.url}
                        className="w-full h-full object-contain"
                        playsInline
                        onClick={handleTogglePlay}
                        onPlay={() => setIsPlaying(true)}
                        onPause={() => setIsPlaying(false)}
                      />
                    ) : (
                      <div className="flex flex-col items-center text-zinc-500 text-xs gap-1">
                        <Film className="w-6 h-6" />
                        <span>等待代理视频生成后可播放短预览</span>
                      </div>
                    )}
                  </div>
                  {playbackInfo?.url && (
                    <div className="px-2.5 py-2 bg-[#16181F] border-t border-[#242834] space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <button
                            onClick={handleTogglePlay}
                            className="px-2 py-1 rounded bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] text-[11px] font-semibold flex items-center gap-1"
                          >
                            {isPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                            <span>{isPlaying ? '暂停' : '试看片段'}</span>
                          </button>
                          <button
                            onClick={() => handleSeekInRange(trimStart)}
                            className="p-1 rounded bg-[#222633] hover:bg-[#2C3142] text-zinc-300"
                            title="回到入点"
                          >
                            <RotateCcw className="w-3 h-3" />
                          </button>
                          <button
                            onClick={() => setLoopClip((v) => !v)}
                            className={`px-1.5 py-1 rounded text-[10px] border flex items-center gap-0.5 ${
                              loopClip
                                ? 'bg-[#00D4DA]/15 border-[#00D4DA]/50 text-[#00D4DA]'
                                : 'bg-[#1C1F28] border-[#2C313E] text-zinc-400'
                            }`}
                            title="区间循环播放"
                          >
                            <Repeat className="w-3 h-3" />
                            <span>循环</span>
                          </button>
                        </div>
                        <span className="text-[10px] font-mono text-zinc-300">
                          {formatSec(curTime)} / {formatSec(trimEnd)}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={trimStart}
                        max={Math.max(trimStart + 0.1, trimEnd)}
                        step={0.05}
                        value={Math.max(trimStart, Math.min(trimEnd, curTime))}
                        onChange={(e) => handleSeekInRange(parseFloat(e.target.value))}
                        className="w-full accent-[#00D4DA] h-1"
                      />
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Keyframe Strip */}
            {detailSeg.keyframe_urls && detailSeg.keyframe_urls.length > 1 && (
              <div className="flex gap-1.5 overflow-x-auto pb-1">
                {detailSeg.keyframe_urls.slice(0, 6).map((kf, idx) => (
                  <img
                    key={idx}
                    src={resolveApiUrl(kf)}
                    alt={`关键帧 ${idx + 1}`}
                    className="h-12 w-20 object-cover rounded border border-[#2A2E3A] shrink-0"
                  />
                ))}
              </div>
            )}

            {/* Quick Review Actions */}
            <div className="grid grid-cols-4 gap-1.5">
              {(['KEEP', 'MAYBE', 'REJECT'] as const).map((st) => (
                <button
                  key={st}
                  onClick={() => void setSegmentStatus(projectId, detailSeg.segment_id, st)}
                  className={`py-1.5 rounded-md border text-xs transition ${
                    detailSeg.review_status === st
                      ? STATUS_META[st].activeBtnCls
                      : 'bg-[#191B22] border-[#2A2E3A] text-zinc-300 hover:border-zinc-500'
                  }`}
                >
                  {STATUS_META[st].label}
                </button>
              ))}
              <button
                onClick={() => void toggleFavorite(projectId, detailSeg.segment_id)}
                className={`py-1.5 rounded-md border text-xs flex items-center justify-center gap-1 transition ${
                  detailSeg.is_favorite
                    ? 'bg-amber-500/20 border-amber-400 text-amber-200 font-semibold'
                    : 'bg-[#191B22] border-[#2A2E3A] text-zinc-300 hover:border-amber-400/50'
                }`}
              >
                <Star className={`w-3.5 h-3.5 ${detailSeg.is_favorite ? 'fill-amber-300' : ''}`} />
                <span>收藏</span>
              </button>
            </div>

            {/* 5-Dim Score Breakdown & Explainable Reasons */}
            <div className="rounded-lg bg-[#171920] border border-[#262A35] p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-100">五维精彩评分</span>
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] text-zinc-400">
                    置信度 {Math.round((detailSeg.confidence ?? 0.5) * 100)}%
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded border text-xs font-mono font-bold ${getScoreTierClass(detailSeg.score?.overall ?? 0)}`}
                  >
                    {Math.round(detailSeg.score?.overall ?? 0)} 分
                  </span>
                </div>
              </div>

              <div className="space-y-1.5">
                {SCORE_DIMS.map((d) => {
                  const val = Math.round(detailSeg.score?.[d.key] ?? 0)
                  return (
                    <div key={d.key} className="space-y-0.5">
                      <div className="flex justify-between text-[11px]">
                        <span className="text-zinc-400">{d.label}</span>
                        <span className="font-mono text-zinc-200">{val}</span>
                      </div>
                      <div className="h-1.5 bg-[#232732] rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full ${d.color}`}
                          style={{ width: `${Math.min(100, Math.max(0, val))}%` }}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>

              {detailSeg.score?.reasons && detailSeg.score.reasons.length > 0 && (
                <div className="pt-2 border-t border-[#242834] space-y-1">
                  <div className="text-[10px] font-semibold text-zinc-400">可解释推荐理由</div>
                  <ul className="space-y-1 text-[11px] text-zinc-200">
                    {detailSeg.score.reasons.map((r, i) => (
                      <li key={i} className="flex items-start gap-1.5">
                        <span className="text-[#00D4DA] mt-0.5">•</span>
                        <span>{r}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {/* Quality Metrics Summary */}
            <div className="rounded-lg bg-[#171920] border border-[#262A35] p-3 space-y-2">
              <div className="flex items-center justify-between text-xs font-semibold text-zinc-100">
                <span>技术画质与声音指标</span>
                <span className="text-[10px] font-mono text-zinc-500">
                  {detailSeg.orientation === 'portrait' ? '竖屏' : detailSeg.orientation === 'square' ? '方形' : '横屏'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 text-[11px]">
                <div className="bg-[#12141A] rounded px-2 py-1.5 border border-[#232732]">
                  <div className="text-zinc-500 text-[10px]">清晰度</div>
                  <div className="font-mono text-zinc-100">{Math.round(detailSeg.quality?.blur_score ?? 0)} / 100</div>
                </div>
                <div className="bg-[#12141A] rounded px-2 py-1.5 border border-[#232732]">
                  <div className="text-zinc-500 text-[10px]">曝光均衡</div>
                  <div className="font-mono text-zinc-100">{Math.round(detailSeg.quality?.exposure_score ?? 0)} / 100</div>
                </div>
                <div className="bg-[#12141A] rounded px-2 py-1.5 border border-[#232732]">
                  <div className="text-zinc-500 text-[10px]">画面稳定</div>
                  <div className="font-mono text-zinc-100">{Math.round(detailSeg.quality?.stability_score ?? 0)} / 100</div>
                </div>
                <div className="bg-[#12141A] rounded px-2 py-1.5 border border-[#232732]">
                  <div className="text-zinc-500 text-[10px] flex items-center gap-1">
                    <Volume2 className="w-3 h-3" />
                    音频信噪比
                  </div>
                  <div className="font-mono text-zinc-100">
                    {(detailSeg.quality?.audio_snr_db ?? 0).toFixed(1)} dB
                  </div>
                </div>
              </div>
            </div>

            {/* Transcript Snippet if present */}
            {(detailSeg.transcript_snippet ||
              (selectedSegmentDetail?.transcripts && selectedSegmentDetail.transcripts.length > 0)) && (
              <div className="rounded-lg bg-[#171920] border border-[#262A35] p-3 space-y-1.5">
                <div className="text-xs font-semibold text-zinc-100 flex items-center gap-1.5">
                  <Mic className="w-3.5 h-3.5 text-[#00D4DA]" />
                  <span>关联口播转录</span>
                </div>
                <div className="text-[11px] text-zinc-300 leading-relaxed bg-[#12141A] p-2 rounded border border-[#232732]">
                  {selectedSegmentDetail?.transcripts?.length
                    ? selectedSegmentDetail.transcripts.map((t) => t.text).join(' ')
                    : detailSeg.transcript_snippet}
                </div>
              </div>
            )}

            {/* Non-Destructive In/Out Trim Sliders (Videos) */}
            {detailSeg.media_type !== 'image' && (
              <div className="rounded-lg bg-[#171920] border border-[#262A35] p-3 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-zinc-100 flex items-center gap-1.5">
                    <Scissors className="w-3.5 h-3.5 text-[#00D4DA]" />
                    <span>非破坏性入出点精简</span>
                  </span>
                  <span className="text-[10px] font-mono text-emerald-300">
                    有效 {Math.max(0, trimEnd - trimStart).toFixed(1)}s
                  </span>
                </div>

                <div className="space-y-2 text-[11px]">
                  <div>
                    <div className="flex justify-between text-zinc-400 mb-0.5">
                      <span>入点 (In)</span>
                      <span className="font-mono text-zinc-200">{formatSec(trimStart)}</span>
                    </div>
                    <input
                      type="range"
                      min={detailSeg.source_start}
                      max={Math.max(detailSeg.source_start, trimEnd - 0.2)}
                      step={0.05}
                      value={trimStart}
                      onChange={(e) => {
                        const val = parseFloat(e.target.value)
                        setTrimStart(val)
                        if (videoRef.current) videoRef.current.currentTime = val
                      }}
                      className="w-full accent-[#00D4DA]"
                    />
                  </div>
                  <div>
                    <div className="flex justify-between text-zinc-400 mb-0.5">
                      <span>出点 (Out)</span>
                      <span className="font-mono text-zinc-200">{formatSec(trimEnd)}</span>
                    </div>
                    <input
                      type="range"
                      min={Math.min(detailSeg.source_end, trimStart + 0.2)}
                      max={detailSeg.source_end}
                      step={0.05}
                      value={trimEnd}
                      onChange={(e) => {
                        const val = parseFloat(e.target.value)
                        setTrimEnd(val)
                        if (videoRef.current) videoRef.current.currentTime = Math.max(trimStart, val - 0.2)
                      }}
                      className="w-full accent-emerald-400"
                    />
                  </div>
                </div>

                <div className="flex items-center gap-1.5 pt-1">
                  <button
                    onClick={() => {
                      setTrimStart(Number(detailSeg.source_start.toFixed(2)))
                      setTrimEnd(Number(detailSeg.source_end.toFixed(2)))
                    }}
                    className="px-2.5 py-1.5 rounded bg-[#212530] hover:bg-[#2B303E] text-[11px] text-zinc-300"
                  >
                    重置整段
                  </button>
                  <button
                    onClick={handleSaveTrim}
                    disabled={savingTrim}
                    className="flex-1 py-1.5 rounded bg-[#00D4DA] hover:bg-[#22E5EA] disabled:opacity-50 text-[#090B0E] font-semibold text-xs transition"
                  >
                    {savingTrim ? '保存中...' : '保存入出点'}
                  </button>
                </div>
              </div>
            )}

            {/* Boundary Editor: Split / Merge Next */}
            {detailSeg.media_type !== 'image' && (
              <div className="rounded-lg bg-[#171920] border border-[#262A35] p-3 space-y-2">
                <div className="text-xs font-semibold text-zinc-100 flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-amber-300" />
                  <span>手动修正镜头边界</span>
                </div>
                <div className="space-y-1 text-[11px]">
                  <div className="flex justify-between text-zinc-400">
                    <span>拆分时间点</span>
                    <span className="font-mono text-amber-200">{formatSec(splitTime)}</span>
                  </div>
                  <input
                    type="range"
                    min={detailSeg.source_start + Math.min(0.2, segSpan * 0.2)}
                    max={detailSeg.source_end - Math.min(0.2, segSpan * 0.2)}
                    step={0.05}
                    value={splitTime}
                    onChange={(e) => setSplitTime(parseFloat(e.target.value))}
                    className="w-full accent-amber-400"
                  />
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    onClick={handleSplit}
                    disabled={adjustingBoundary || segSpan < 0.5}
                    className="py-1.5 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 disabled:opacity-50 text-amber-200 text-[11px] font-medium flex items-center justify-center gap-1"
                  >
                    <Scissors className="w-3 h-3" />
                    <span>拆分镜头</span>
                  </button>
                  <button
                    onClick={handleMergeNext}
                    disabled={adjustingBoundary}
                    className="py-1.5 rounded bg-[#212530] hover:bg-[#2B303E] border border-[#323848] disabled:opacity-50 text-zinc-200 text-[11px] font-medium flex items-center justify-center gap-1"
                  >
                    <Merge className="w-3 h-3" />
                    <span>合并下一镜头</span>
                  </button>
                </div>
              </div>
            )}

            {detailLoading && (
              <div className="flex items-center justify-center py-2 text-[11px] text-zinc-500 gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#00D4DA]" />
                <span>加载帧分析与反馈记录...</span>
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  )
}
