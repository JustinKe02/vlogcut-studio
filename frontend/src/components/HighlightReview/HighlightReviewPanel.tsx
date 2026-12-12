import React, { useMemo, useState } from 'react'
import {
  AlertTriangle,
  Award,
  Check,
  Copy,
  Eye,
  Film,
  HelpCircle,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sliders,
  Sparkles,
  Star,
  X,
} from 'lucide-react'
import { useEditorStore } from '../../store/editorStore'
import { TakeComparison } from './TakeComparison'
import {
  useInspectionStore,
  VLOG_MODE_DEFAULT_WEIGHTS,
  VLOG_MODE_LABELS,
} from '../../store/inspectionStore'
import type { ScoreWeights } from '../../types'
import {
  formatSec,
  getEffectiveRange,
  getIssueBadge,
  getScoreTierClass,
  getSegmentThumbUrl,
  ROLE_LABELS,
  STATUS_META,
} from '../MediaInspection/inspectionHelpers'

const WEIGHT_FIELDS: Array<{
  key: keyof ScoreWeights
  label: string
  desc: string
  barCls: string
}> = [
  { key: 'quality', label: '技术质量', desc: '清晰·曝光·稳定·噪声', barCls: 'bg-cyan-400' },
  { key: 'content', label: '内容价值', desc: '场景·动作·事件·互动', barCls: 'bg-emerald-400' },
  { key: 'visual', label: '视觉表现', desc: '构图·景别·画面变化', barCls: 'bg-violet-400' },
  { key: 'audio', label: '声音价值', desc: '人声·环境声·音乐', barCls: 'bg-amber-400' },
  { key: 'editing_fit', label: '剪辑适配', desc: '开头·主体·空镜·结尾', barCls: 'bg-sky-400' },
]

export const HighlightReviewPanel: React.FC = () => {
  const project = useEditorStore((s) => s.project)
  const assets = project?.assets || []
  const projectId = project?.id || ''

  const allSegments = useInspectionStore((s) => s.allSegments)
  const duplicates = useInspectionStore((s) => s.duplicates)
  const vlogMode = useInspectionStore((s) => s.vlogMode)
  const weights = useInspectionStore((s) => s.weights)
  const loading = useInspectionStore((s) => s.loading)

  const setWeights = useInspectionStore((s) => s.setWeights)
  const rescore = useInspectionStore((s) => s.rescore)
  const setSegmentStatus = useInspectionStore((s) => s.setSegmentStatus)
  const toggleFavorite = useInspectionStore((s) => s.toggleFavorite)
  const adoptDuplicateRecommendation = useInspectionStore((s) => s.adoptDuplicateRecommendation)
  const selectSegment = useInspectionStore((s) => s.selectSegment)
  const setActiveInspectTab = useInspectionStore((s) => s.setActiveInspectTab)

  const [hideRejected, setHideRejected] = useState(true)
  const [rescoring, setRescoring] = useState(false)
  const [adoptingId, setAdoptingId] = useState<string | null>(null)
  const [comparison, setComparison] = useState<string | null>(null)

  const segMap = useMemo(
    () => new Map(allSegments.map((s) => [s.segment_id, s])),
    [allSegments],
  )

  const totalWeight = useMemo(
    () =>
      Math.max(
        0.0001,
        weights.quality + weights.content + weights.visual + weights.audio + weights.editing_fit,
      ),
    [weights],
  )

  const rankedHighlights = useMemo(() => {
    const base = hideRejected
      ? allSegments.filter((s) => s.review_status !== 'REJECT')
      : allSegments
    return [...base].sort((a, b) => (b.score?.overall ?? 0) - (a.score?.overall ?? 0))
  }, [allSegments, hideRejected])

  const handleRescore = async () => {
    if (!projectId) return
    setRescoring(true)
    try {
      await rescore(projectId, vlogMode, weights)
    } finally {
      setRescoring(false)
    }
  }

  const handleOpenInBrowser = (segmentId: string) => {
    setActiveInspectTab('browser')
    void selectSegment(projectId, segmentId)
  }

  return (
    <div className="inspection-highlights flex-1 min-h-0 overflow-y-auto p-4 space-y-5">
      {/* 1. Customizable 5-Dimension Weight Sliders */}
      <section className="rounded-lg bg-[#171a20] border border-[#30353f] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sliders className="w-4 h-4 text-[#5ce5cb]" />
            <h2 className="text-[14px] font-semibold text-white">评分权重</h2>
            <span className="text-[12px] text-[#9ba5b5]">
              {VLOG_MODE_LABELS[vlogMode]}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setWeights({ ...VLOG_MODE_DEFAULT_WEIGHTS[vlogMode] })}
              className="inspect-button"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>恢复默认权重</span>
            </button>
            <button
              onClick={handleRescore}
              disabled={rescoring || loading || allSegments.length === 0}
              className="inspect-button inspect-primary"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${rescoring ? 'animate-spin' : ''}`} />
              <span>{rescoring ? '重算评分中...' : '重新评分'}</span>
            </button>
          </div>
        </div>

        <div className="inspection-weights">
          {WEIGHT_FIELDS.map((wf) => {
            const pct = Math.round((weights[wf.key] / totalWeight) * 100)
            return (
              <div
                key={wf.key}
                className="min-w-0 space-y-1.5"
              >
                <div className="flex items-center justify-between text-[12px]">
                  <span className="font-medium text-zinc-100">{wf.label}</span>
                  <span className="font-mono font-bold text-[#5ce5cb]">{pct}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={0.6}
                  step={0.01}
                  value={weights[wf.key]}
                  onChange={(e) =>
                    setWeights({ ...weights, [wf.key]: parseFloat(e.target.value) })
                  }
                  className="w-full accent-[#5ce5cb]"
                />
                <div className="text-[11px] text-[#9ba5b5]">{wf.desc}</div>
              </div>
            )
          })}
        </div>

        <div className="text-[11px] text-[#9ba5b5] flex items-center gap-2">
          <ShieldCheck className="w-3.5 h-3.5 text-[#5ce5cb] shrink-0" />
          <span>
            重新评分会保留手动标记的镜头。
          </span>
        </div>
      </section>

      {/* 2. Duplicate Groups Side-by-Side Comparison */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Copy className="w-4 h-4 text-[#e0bf88]" />
            <h2 className="text-[14px] font-semibold text-white">
              相似镜头 ({duplicates.length})
            </h2>
            <span className="text-[11px] text-[#9ba5b5]">
              逐组比较，保留更合适的镜头。
            </span>
          </div>
        </div>

        {duplicates.length === 0 ? (
          <div className="rounded-lg bg-[#14161B] border border-[#242833] p-5 text-center text-[12px] text-[#9ba5b5]">
            未发现相似镜头
          </div>
        ) : (
          <div className="space-y-3">
            {duplicates.map((group, gIdx) => {
              const members = group.segment_ids
                .map((id) => segMap.get(id))
                .filter((s): s is NonNullable<typeof s> => Boolean(s))
              const busy = adoptingId === group.duplicate_group_id

              return (
                <div
                  key={group.duplicate_group_id}
                  className="rounded-lg bg-[#171a20] border border-[#30353f] p-3.5 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[#30353f]">
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-400/40 text-amber-200 text-[12px] font-semibold">
                          重复组 #{gIdx + 1} · {group.segment_ids.length} 个镜头
                        </span>
                        <span className="text-[12px] font-mono text-zinc-200">
                          综合相似度 {Math.round(group.similarity * 100)}%
                        </span>
                        <span className="text-[11px] font-mono text-[#9ba5b5]">
                          pHash {Math.round(group.phash_similarity * 100)}% · CLIP 语义{' '}
                          {Math.round(group.embedding_similarity * 100)}%
                        </span>
                      </div>
                      {group.reason && (
                        <div className="text-[11px] text-[#9ba5b5]">
                          推荐理由：<span className="text-zinc-200">{group.reason}</span>
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5">
                      {members.length > 1 && (
                        <button className="px-2.5 py-1.5 rounded-md bg-[#5ce5cb]/15 text-[#5ce5cb] border border-[#5ce5cb]/40 text-[12px]"
                          onClick={() => setComparison(current => current === group.duplicate_group_id ? null : group.duplicate_group_id)}>
                          {comparison === group.duplicate_group_id ? '收起对比' : '双窗对比'}
                        </button>
                      )}
                      <button
                        disabled={busy}
                        onClick={async () => {
                          setAdoptingId(group.duplicate_group_id)
                          try {
                            await adoptDuplicateRecommendation(projectId, group, 'MAYBE')
                          } finally {
                            setAdoptingId(null)
                          }
                        }}
                        className="px-2.5 py-1.5 rounded-md bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 disabled:opacity-50 text-emerald-200 text-[12px] font-medium transition"
                        title="推荐项标为保留，其余标记为待定（不删原片）"
                      >
                        采纳建议（其余待定）
                      </button>
                      <button
                        disabled={busy}
                        onClick={async () => {
                          setAdoptingId(group.duplicate_group_id)
                          try {
                            await adoptDuplicateRecommendation(projectId, group, 'REJECT')
                          } finally {
                            setAdoptingId(null)
                          }
                        }}
                        className="px-2.5 py-1.5 rounded-md bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/45 disabled:opacity-50 text-amber-200 text-[12px] font-medium transition"
                        title="推荐项标为保留，其余标记为排除（不删原片）"
                      >
                        采纳建议（其余排除）
                      </button>
                    </div>
                  </div>

                  {comparison === group.duplicate_group_id && (
                    <TakeComparison assets={assets} members={members} recommended={group.recommended_keep_segment} />
                  )}
                  {/* Side-by-side comparison cards */}
                  <div className="inspection-grid">
                    {members.map((seg) => {
                      const isRec = seg.segment_id === group.recommended_keep_segment
                      const thumbUrl = getSegmentThumbUrl(seg, assets)
                      const eff = getEffectiveRange(seg)
                      const statusMeta = STATUS_META[seg.review_status]
                      return (
                        <div
                          key={seg.segment_id}
                          className={`rounded-lg overflow-hidden border bg-[#111419] flex flex-col ${
                            isRec
                              ? 'border-emerald-400/70 ring-1 ring-emerald-400/30'
                              : 'border-[#30353f]'
                          }`}
                        >
                          <div className="relative aspect-video bg-black">
                            {thumbUrl ? (
                              <img
                                src={thumbUrl}
                                alt={seg.asset_name}
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center text-[#8791a0]">
                                <Film className="w-6 h-6" />
                              </div>
                            )}
                            <div className="absolute top-1.5 left-1.5 flex items-center gap-1">
                              {isRec && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-500 text-[#090B0E] text-[11px] font-bold flex items-center gap-0.5">
                                  <Award className="w-3 h-3" />
                                  推荐保留
                                </span>
                              )}
                              <span
                                className={`px-1.5 py-0.5 rounded border text-[11px] backdrop-blur-sm ${statusMeta.badgeCls}`}
                              >
                                {statusMeta.shortLabel}
                              </span>
                            </div>
                            <span
                              className={`absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded border text-[11px] font-mono font-bold backdrop-blur-sm ${getScoreTierClass(seg.score?.overall ?? 0)}`}
                            >
                              {Math.round(seg.score?.overall ?? 0)}
                            </span>
                            <div className="absolute bottom-1 left-1.5 px-1.5 py-0.5 rounded bg-black/70 text-[11px] font-mono text-zinc-200">
                              {formatSec(eff.start)} - {formatSec(eff.end)}
                            </div>
                          </div>

                          <div className="p-2 space-y-1.5 flex-1 flex flex-col">
                            <div className="text-[11px] font-medium text-zinc-100 truncate">
                              {seg.asset_name}
                            </div>
                            <div className="text-[11px] text-[#9ba5b5] flex items-center justify-between">
                              <span>清晰 {Math.round(seg.quality?.blur_score ?? 0)}</span>
                              <span>稳定 {Math.round(seg.quality?.stability_score ?? 0)}</span>
                              <span>曝光 {Math.round(seg.quality?.exposure_score ?? 0)}</span>
                            </div>
                            {(seg.quality?.issues?.length ?? 0) > 0 && (
                              <div className="flex flex-wrap gap-1">
                                {seg.quality.issues.map((iss) => {
                                  const b = getIssueBadge(iss)
                                  return (
                                    <span
                                      key={iss}
                                      className="px-1 py-0.5 rounded bg-rose-500/15 text-rose-300 text-[11px] flex items-center gap-0.5"
                                    >
                                      <AlertTriangle className="w-2.5 h-2.5" />
                                      {b.label}
                                    </span>
                                  )
                                })}
                              </div>
                            )}
                            <div className="inspection-actions grid grid-cols-3 gap-1 mt-auto pt-1">
                              <button
                                onClick={() => void setSegmentStatus(projectId, seg.segment_id, 'KEEP')}
                                className={`py-0.5 rounded border text-[11px] ${
                                  seg.review_status === 'KEEP'
                                    ? STATUS_META.KEEP.activeBtnCls
                                    : 'bg-[#191C24] border-[#2A2E3A] text-zinc-300 hover:text-[#85d9c9]'
                                }`}
                              >
                                保留
                              </button>
                              <button
                                onClick={() => void setSegmentStatus(projectId, seg.segment_id, 'MAYBE')}
                                className={`py-0.5 rounded border text-[11px] ${
                                  seg.review_status === 'MAYBE'
                                    ? STATUS_META.MAYBE.activeBtnCls
                                    : 'bg-[#191C24] border-[#2A2E3A] text-zinc-300 hover:text-[#e0bf88]'
                                }`}
                              >
                                待定
                              </button>
                              <button
                                onClick={() => void setSegmentStatus(projectId, seg.segment_id, 'REJECT')}
                                className={`py-0.5 rounded border text-[11px] ${
                                  seg.review_status === 'REJECT'
                                    ? STATUS_META.REJECT.activeBtnCls
                                    : 'bg-[#191C24] border-[#2A2E3A] text-zinc-300 hover:text-rose-300'
                                }`}
                              >
                                排除
                              </button>
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* 3. Top Highlight Ranked Cards */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-[#5ce5cb]" />
            <h2 className="text-[14px] font-semibold text-white">
              精彩片段综合排行榜 ({rankedHighlights.length})
            </h2>
          </div>
          <label className="flex items-center gap-1.5 text-[12px] text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={hideRejected}
              onChange={(e) => setHideRejected(e.target.checked)}
              className="accent-[#5ce5cb]"
            />
            <span>隐藏已排除镜头</span>
          </label>
        </div>

        {rankedHighlights.length === 0 ? (
          <div className="rounded-lg bg-[#14161B] border border-[#242833] p-8 text-center text-[12px] text-[#9ba5b5]">
            暂无已评分镜头，请先运行 AI 素材初检。
          </div>
        ) : (
          <div className="inspection-rankings">
            {rankedHighlights.slice(0, 40).map((seg, idx) => {
              const thumbUrl = getSegmentThumbUrl(seg, assets)
              const eff = getEffectiveRange(seg)
              const roleMeta = ROLE_LABELS[seg.score?.suggested_role || 'body'] || ROLE_LABELS.body
              const statusMeta = STATUS_META[seg.review_status]
              const scoreVal = Math.round(seg.score?.overall ?? 0)

              return (
                <div
                  key={seg.segment_id}
                  className="rounded-lg bg-[#171a20] border border-[#30353f] hover:border-[#363C4E] p-3 flex gap-3 transition"
                >
                  {/* Thumbnail + Rank */}
                  <div className="w-44 shrink-0 space-y-1.5">
                    <div
                      onClick={() => handleOpenInBrowser(seg.segment_id)}
                      className="relative aspect-video rounded-lg overflow-hidden bg-black border border-[#282C38] cursor-pointer group"
                    >
                      {thumbUrl ? (
                        <img
                          src={thumbUrl}
                          alt={seg.asset_name}
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-[#8791a0]">
                          <Film className="w-6 h-6" />
                        </div>
                      )}
                      <span
                        className={`absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded text-[11px] font-mono font-bold ${
                          idx < 3
                            ? 'bg-amber-400 text-[#090B0E]'
                            : 'bg-black/75 text-zinc-200 border border-white/15'
                        }`}
                      >
                        #{idx + 1}
                      </span>
                      <span
                        className={`absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded border text-[11px] font-mono font-bold backdrop-blur-sm ${getScoreTierClass(scoreVal)}`}
                      >
                        {scoreVal}
                      </span>
                      <div className="absolute bottom-1 left-1.5 px-1.5 py-0.5 rounded bg-black/75 text-[11px] font-mono text-zinc-200">
                        {formatSec(eff.start)} - {formatSec(eff.end)}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-1">
                      <span className={`px-1.5 py-0.5 rounded border text-[11px] ${roleMeta.cls}`}>
                        建议：{roleMeta.label}
                      </span>
                      <span className={`px-1.5 py-0.5 rounded border text-[11px] ${statusMeta.badgeCls}`}>
                        {statusMeta.label}
                      </span>
                    </div>
                  </div>

                  {/* Right Details & 5-Dim Bars */}
                  <div className="flex-1 min-w-0 flex flex-col gap-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[12px] font-semibold text-white truncate">
                          {seg.asset_name}
                        </div>
                        <div className="text-[11px] text-[#9ba5b5] line-clamp-1">
                          {seg.summary || '本地特征评分完成'}
                        </div>
                      </div>
                      <button
                        onClick={() => handleOpenInBrowser(seg.segment_id)}
                        className="px-2 py-1 rounded bg-[#1F232F] hover:bg-[#2A2F3F] text-[11px] text-zinc-300 flex items-center gap-1 shrink-0"
                        title="在镜头浏览中打开详情预览"
                      >
                        <Eye className="w-3 h-3" />
                        <span>详情</span>
                      </button>
                    </div>

                    {/* Horizontal 5-Dim Bars */}
                    <div className="grid grid-cols-5 gap-1.5">
                      {WEIGHT_FIELDS.map((wf) => {
                        const v = Math.round(seg.score?.[wf.key] ?? 0)
                        return (
                          <div key={wf.key} className="space-y-0.5">
                            <div className="flex justify-between text-[11px] text-[#9ba5b5]">
                              <span>{wf.label.slice(0, 2)}</span>
                              <span className="font-mono text-zinc-200">{v}</span>
                            </div>
                            <div className="h-1.5 bg-[#232733] rounded-full overflow-hidden">
                              <div
                                className={`h-full rounded-full ${wf.barCls}`}
                                style={{ width: `${Math.min(100, Math.max(0, v))}%` }}
                              />
                            </div>
                          </div>
                        )
                      })}
                    </div>

                    {/* Explainable reasons */}
                    {seg.score?.reasons && seg.score.reasons.length > 0 && (
                      <div className="text-[11px] text-zinc-300 bg-[#111419] border border-[#232732] rounded px-2 py-1 leading-relaxed">
                        {seg.score.reasons.slice(0, 3).join(' · ')}
                      </div>
                    )}

                    {/* Action buttons */}
                    <div className="flex items-center gap-1.5 mt-auto">
                      <button
                        onClick={() => void setSegmentStatus(projectId, seg.segment_id, 'KEEP')}
                        className={`flex-1 py-1 rounded border text-[11px] flex items-center justify-center gap-1 ${
                          seg.review_status === 'KEEP'
                            ? STATUS_META.KEEP.activeBtnCls
                            : 'bg-[#1A1D25] border-[#2B303D] text-zinc-300 hover:text-[#85d9c9]'
                        }`}
                      >
                        <Check className="w-3 h-3" />
                        <span>保留</span>
                      </button>
                      <button
                        onClick={() => void setSegmentStatus(projectId, seg.segment_id, 'MAYBE')}
                        className={`flex-1 py-1 rounded border text-[11px] flex items-center justify-center gap-1 ${
                          seg.review_status === 'MAYBE'
                            ? STATUS_META.MAYBE.activeBtnCls
                            : 'bg-[#1A1D25] border-[#2B303D] text-zinc-300 hover:text-[#e0bf88]'
                        }`}
                      >
                        <HelpCircle className="w-3 h-3" />
                        <span>待定</span>
                      </button>
                      <button
                        onClick={() => void setSegmentStatus(projectId, seg.segment_id, 'REJECT')}
                        className={`flex-1 py-1 rounded border text-[11px] flex items-center justify-center gap-1 ${
                          seg.review_status === 'REJECT'
                            ? STATUS_META.REJECT.activeBtnCls
                            : 'bg-[#1A1D25] border-[#2B303D] text-zinc-300 hover:text-rose-300'
                        }`}
                      >
                        <X className="w-3 h-3" />
                        <span>排除</span>
                      </button>
                      <button
                        onClick={() => void toggleFavorite(projectId, seg.segment_id)}
                        className={`px-2 py-1 rounded border text-[11px] flex items-center justify-center ${
                          seg.is_favorite
                            ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                            : 'bg-[#1A1D25] border-[#2B303D] text-[#9ba5b5] hover:text-[#e0bf88]'
                        }`}
                        title="收藏"
                      >
                        <Star className={`w-3.5 h-3.5 ${seg.is_favorite ? 'fill-amber-300' : ''}`} />
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
