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
    <div className="inspection-browser flex-1 min-h-0 flex overflow-hidden">
      {/* Main Responsive Card Grid */}
      <div className="flex-1 min-w-0 overflow-y-auto p-3.5">
        {searchActive && (
          <div className="mb-3 px-3 py-2 rounded-lg bg-[#5ce5cb]/10 border border-[#5ce5cb]/35 flex items-center justify-between text-[12px]">
            <div className="flex min-w-0 break-all items-center gap-2 text-[#8ddfd0]">
              <Sparkles className="w-3.5 h-3.5 text-[#5ce5cb]" />
              <span>
                「<span className="font-semibold text-white">{searchQuery}</span>」匹配到{' '}
                <span className="font-mono font-semibold text-[#5ce5cb]">{displayItems.length}</span> 个镜头
              </span>
            </div>
            <button
              onClick={clearSearch}
              className="shrink-0 px-2 py-0.5 rounded bg-[#181B22] hover:bg-[#242834] text-[11px] text-zinc-300 flex items-center gap-1"
            >
              <X className="w-3 h-3" />
              <span>清除搜索</span>
            </button>
          </div>
        )}

        {displayItems.length === 0 ? (
          <div className="inspection-noresults">
            <Film />
            <h3>{searchActive ? '没有找到匹配的镜头' : '当前筛选下没有镜头'}</h3>
            <button className="inspect-button" onClick={() => {
              clearSearch()
              useInspectionStore.getState().applyFilter({ preset: 'all', reviewStatus: 'ALL' })
            }}>查看全部镜头</button>
          </div>
        ) : (
          <div className="inspection-grid">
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
              const tags = [
                seg.scene_type && seg.scene_type !== 'unknown' && seg.scene_type,
                seg.shot_scale && seg.shot_scale !== 'unknown' && SHOT_SCALE_LABELS[seg.shot_scale],
                ...(seg.subjects || []).slice(0, 2),
                ...(seg.actions || []).slice(0, 1),
              ].filter(Boolean)
              const roleMeta = seg.score?.suggested_role
                ? ROLE_LABELS[seg.score.suggested_role]
                : null

              return (
                <div
                  key={seg.segment_id}
                  onClick={() => selectSegment(projectId, seg.segment_id)}
                  className={`group rounded-lg overflow-hidden border flex flex-col cursor-pointer transition bg-[#171a20] ${
                    isSelected
                      ? 'border-[#5ce5cb]'
                      : isBatchChecked
                        ? 'border-[#5ce5cb]/60 bg-[#181C24]'
                        : 'border-[#30353f] hover:border-[#525a67]'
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
                      <div className="w-full h-full flex flex-col items-center justify-center text-[#8791a0]">
                        {seg.media_type === 'image' ? (
                          <ImageIcon className="w-7 h-7" />
                        ) : (
                          <Film className="w-7 h-7" />
                        )}
                        <span className="text-[11px] mt-1">暂无关键帧</span>
                      </div>
                    )}

                    {/* Top-left: Batch Checkbox + Review Status */}
                    <div className="inspection-badges absolute top-1.5 left-1.5 flex items-center gap-1">
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          toggleBatchSelect(seg.segment_id)
                        }}
                        className={`p-1 rounded bg-black/65 backdrop-blur-sm border transition ${
                          isBatchChecked
                            ? 'border-[#5ce5cb] text-[#5ce5cb]'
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
                        className={`px-1.5 py-0.5 rounded border text-[11px] font-medium backdrop-blur-sm ${statusMeta.badgeCls}`}
                      >
                        {statusMeta.shortLabel}
                      </span>
                      {seg.duplicate_group_id && (
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[11px] flex items-center gap-0.5 backdrop-blur-sm ${
                            seg.is_duplicate_recommended
                              ? 'bg-cyan-500/20 border-cyan-400/50 text-[#8ddfd0]'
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
                    <div className="inspection-badges absolute top-1.5 right-1.5 flex items-center gap-1">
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
                            ? 'border-amber-400/70 text-[#e0bf88]'
                            : 'border-white/15 text-[#9ba5b5] hover:text-[#e0bf88]'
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
                        className="p-1 rounded bg-black/65 backdrop-blur-sm border border-white/15 text-[#9ba5b5] hover:text-rose-400 hover:border-rose-400/60 transition"
                        title="从工程移除此素材（不删硬盘原片）"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {/* Bottom overlay: Range + Media indicators */}
                    <div className="inspection-strip absolute inset-x-0 bottom-0 bg-black/65 px-2 py-1.5 flex items-center justify-between text-[11px] text-zinc-200">
                      <span className="font-mono flex items-center gap-1">
                        <Clock className="w-3 h-3 text-[#5ce5cb]" />
                        {formatSec(eff.start)} - {formatSec(eff.end)}
                        {eff.isTrimmed && (
                          <span className="px-1 rounded bg-[#5ce5cb]/25 text-[#5ce5cb] text-[11px]">
                            已精简
                          </span>
                        )}
                      </span>
                      <div className="flex items-center gap-1">
                        {seg.has_speech && (
                          <span
                            className="px-1 py-0.5 rounded bg-cyan-500/25 text-[#8ddfd0] flex items-center gap-0.5"
                            title="包含人声口播"
                          >
                            <Mic className="w-2.5 h-2.5" />
                            口播
                          </span>
                        )}
                        {roleMeta && (
                          <span className={`px-1 py-0.5 rounded border text-[11px] ${roleMeta.cls}`}>
                            {roleMeta.label}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Card Body */}
                  <div className="inspection-meta p-3 flex-1 flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-1 text-[13px]">
                      <span className="font-medium text-zinc-100 truncate" title={seg.asset_name}>
                        {seg.asset_name || seg.asset_id}
                      </span>
                      <span className="text-[11px] font-mono text-[#9ba5b5] shrink-0">
                        {eff.duration.toFixed(1)}s
                      </span>
                    </div>

                    {/* AI Summary */}
                    <p
                      className="text-[12px] text-[#b7c0cd] leading-normal line-clamp-2"
                      title={seg.caption_key ? '本地多帧推测 · ' + seg.summary : seg.summary || seg.transcript_snippet}
                    >
                      {seg.caption_key && <span className="mr-1 text-[#70dcd1]">多帧推测</span>}
                      {seg.summary || seg.transcript_snippet || '点按镜头查看详情'}
                    </p>

                    {tags.length > 0 && (
                      <div className="text-[11px] text-[#9ba5b5] truncate" title={tags.join(' · ')}>
                        {tags.join(' · ')}
                      </div>
                    )}

                    {/* Quality Issues Warning Badges */}
                    {issues.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {issues.map((iss) => {
                          const badge = getIssueBadge(iss)
                          return (
                            <span
                              key={iss}
                              className={`px-1.5 py-0.5 rounded text-[11px] border flex items-center gap-0.5 ${
                                badge.severity === 'danger'
                                  ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                                  : 'bg-amber-500/15 border-amber-500/40 text-[#e0bf88]'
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
                        className="mt-auto pt-1 text-[11px] text-[#9ba5b5] truncate border-t border-[#22252F]"
                        title={reasons.join(' · ')}
                      >
                        <span className="text-[#9ba5b5]">理由：</span>
                        {reasons.slice(0, 2).join(' · ')}
                      </div>
                    )}

                    {/* Instant Action Bar */}
                    <div className="inspection-actions grid grid-cols-3 gap-1 pt-1.5 mt-auto">
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          void setSegmentStatus(projectId, seg.segment_id, 'KEEP')
                        }}
                        className={`py-1 rounded border text-[11px] flex items-center justify-center gap-0.5 transition ${
                          seg.review_status === 'KEEP'
                            ? STATUS_META.KEEP.activeBtnCls
                            : 'bg-[#1A1D24] border-[#2B303C] text-zinc-300 hover:border-emerald-400/60 hover:text-[#85d9c9]'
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
                            : 'bg-[#1A1D24] border-[#2B303C] text-zinc-300 hover:border-amber-400/60 hover:text-[#e0bf88]'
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
        <aside className="inspection-detail shrink-0 border-l border-[#30353f] bg-[#171a20] flex flex-col min-h-0">
          {/* Drawer Header */}
          <div className="px-3.5 py-2.5 border-b border-[#30353f] flex items-center justify-between gap-2 shrink-0">
            <div className="min-w-0">
              <div className="text-[12px] font-semibold text-white truncate" title={detailSeg.asset_name}>
                {detailSeg.asset_name}
              </div>
              <div className="text-[11px] text-[#9ba5b5] font-mono">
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
                className="p-1 rounded hover:bg-[#242834] text-[#9ba5b5] hover:text-white"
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
                    <div className="text-[12px] text-[#9ba5b5]">图片预览不可用</div>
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
                      <div className="flex flex-col items-center text-[#9ba5b5] text-[12px] gap-1">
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
                            className="px-2 py-1 rounded bg-[#5ce5cb] hover:bg-[#7df0da] text-[#090B0E] text-[11px] font-semibold flex items-center gap-1"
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
                            className={`px-1.5 py-1 rounded text-[11px] border flex items-center gap-0.5 ${
                              loopClip
                                ? 'bg-[#5ce5cb]/15 border-[#5ce5cb]/50 text-[#5ce5cb]'
                                : 'bg-[#1C1F28] border-[#2C313E] text-[#9ba5b5]'
                            }`}
                            title="区间循环播放"
                          >
                            <Repeat className="w-3 h-3" />
                            <span>循环</span>
                          </button>
                        </div>
                        <span className="text-[11px] font-mono text-zinc-300">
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
                        className="w-full accent-[#5ce5cb] h-1"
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
                  className={`py-1.5 rounded-md border text-[12px] transition ${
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
                className={`py-1.5 rounded-md border text-[12px] flex items-center justify-center gap-1 transition ${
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
            <div className="rounded-lg bg-[#171920] border border-[#30353f] p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold text-zinc-100">五维精彩评分</span>
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-[#9ba5b5]">
                    置信度 {Math.round((detailSeg.confidence ?? 0.5) * 100)}%
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded border text-[12px] font-mono font-bold ${getScoreTierClass(detailSeg.score?.overall ?? 0)}`}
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
                        <span className="text-[#9ba5b5]">{d.label}</span>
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
                  <div className="text-[11px] font-semibold text-[#9ba5b5]">可解释推荐理由</div>
                  <ul className="space-y-1 text-[11px] text-zinc-200">
                    {detailSeg.score.reasons.map((r, i) => (
                      <li key={i} className="flex items-start gap-1.5">
                        <span className="text-[#5ce5cb] mt-0.5">•</span>
                        <span>{r}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {/* Quality Metrics Summary */}
            <div className="rounded-lg bg-[#171920] border border-[#30353f] p-3 space-y-2">
              <div className="flex items-center justify-between text-[12px] font-semibold text-zinc-100">
                <span>技术画质与声音指标</span>
                <span className="text-[11px] font-mono text-[#9ba5b5]">
                  {detailSeg.orientation === 'portrait' ? '竖屏' : detailSeg.orientation === 'square' ? '方形' : '横屏'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 text-[11px]">
                <div className="bg-[#12141A] rounded px-2 py-1.5 border border-[#232732]">
                  <div className="text-[#9ba5b5] text-[11px]">清晰度</div>
                  <div className="font-mono text-zinc-100">{Math.round(detailSeg.quality?.blur_score ?? 0)} / 100</div>
                </div>
                <div className="bg-[#12141A] rounded px-2 py-1.5 border border-[#232732]">
                  <div className="text-[#9ba5b5] text-[11px]">曝光均衡</div>
                  <div className="font-mono text-zinc-100">{Math.round(detailSeg.quality?.exposure_score ?? 0)} / 100</div>
                </div>
                <div className="bg-[#12141A] rounded px-2 py-1.5 border border-[#232732]">
                  <div className="text-[#9ba5b5] text-[11px]">画面稳定</div>
                  <div className="font-mono text-zinc-100">{Math.round(detailSeg.quality?.stability_score ?? 0)} / 100</div>
                </div>
                <div className="bg-[#12141A] rounded px-2 py-1.5 border border-[#232732]">
                  <div className="text-[#9ba5b5] text-[11px] flex items-center gap-1">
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
              <div className="rounded-lg bg-[#171920] border border-[#30353f] p-3 space-y-1.5">
                <div className="text-[12px] font-semibold text-zinc-100 flex items-center gap-1.5">
                  <Mic className="w-3.5 h-3.5 text-[#5ce5cb]" />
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
              <div className="rounded-lg bg-[#171920] border border-[#30353f] p-3 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[12px] font-semibold text-zinc-100 flex items-center gap-1.5">
                    <Scissors className="w-3.5 h-3.5 text-[#5ce5cb]" />
                    <span>非破坏性入出点精简</span>
                  </span>
                  <span className="text-[11px] font-mono text-[#85d9c9]">
                    有效 {Math.max(0, trimEnd - trimStart).toFixed(1)}s
                  </span>
                </div>

                <div className="space-y-2 text-[11px]">
                  <div>
                    <div className="flex justify-between text-[#9ba5b5] mb-0.5">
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
                      className="w-full accent-[#5ce5cb]"
                    />
                  </div>
                  <div>
                    <div className="flex justify-between text-[#9ba5b5] mb-0.5">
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
                    className="flex-1 py-1.5 rounded bg-[#5ce5cb] hover:bg-[#7df0da] disabled:opacity-50 text-[#090B0E] font-semibold text-[12px] transition"
                  >
                    {savingTrim ? '保存中...' : '保存入出点'}
                  </button>
                </div>
              </div>
            )}

            {/* Boundary Editor: Split / Merge Next */}
            {detailSeg.media_type !== 'image' && (
              <div className="rounded-lg bg-[#171920] border border-[#30353f] p-3 space-y-2">
                <div className="text-[12px] font-semibold text-zinc-100 flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-[#e0bf88]" />
                  <span>手动修正镜头边界</span>
                </div>
                <div className="space-y-1 text-[11px]">
                  <div className="flex justify-between text-[#9ba5b5]">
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
              <div className="flex items-center justify-center py-2 text-[11px] text-[#9ba5b5] gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#5ce5cb]" />
                <span>加载帧分析与反馈记录...</span>
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  )
}
