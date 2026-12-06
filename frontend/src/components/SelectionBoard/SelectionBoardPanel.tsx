import React, { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  Film,
  Loader2,
  Mic,
  Package,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Scissors,
  Shield,
  Sparkles,
  Star,
  Volume2,
  Wand2,
} from 'lucide-react'
import { api } from '../../api/client'
import { useEditorStore } from '../../store/editorStore'
import { useInspectionStore, VLOG_MODE_LABELS } from '../../store/inspectionStore'
import type { TalkCutCandidate, VlogMode } from '../../types'
import { resolveApiUrl } from '../../utils/nativeBridge'
import {
  formatDurationChinese,
  formatSec,
  getScoreTierClass,
  ROLE_LABELS,
  STATUS_META,
} from '../MediaInspection/inspectionHelpers'

const TALK_CUT_KIND_LABELS: Record<TalkCutCandidate['kind'], { label: string; cls: string }> = {
  silence: { label: '长停顿', cls: 'bg-sky-500/15 border-sky-400/40 text-sky-200' },
  filler: { label: '口头禅', cls: 'bg-amber-500/15 border-amber-400/40 text-amber-200' },
  retake: { label: '重说 NG', cls: 'bg-rose-500/15 border-rose-400/40 text-rose-200' },
  false_start: { label: '起句中断', cls: 'bg-violet-500/15 border-violet-400/40 text-violet-200' },
}

const AUDIO_POLICY_LABELS: Record<string, string> = {
  keep_original: '保留原声',
  vocals_focus: '人声优先',
  ambient_bed: '环境底噪铺垫',
  mute_broll: '静音空镜',
}

export const SelectionBoardPanel: React.FC = () => {
  const project = useEditorStore((s) => s.project)
  const openExportModal = useEditorStore((s) => s.openExportModal)
  const showToast = useEditorStore((s) => s.showToast)
  const assets = project?.assets || []
  const projectId = project?.id || ''

  const selection = useInspectionStore((s) => s.selection)
  const talkCuts = useInspectionStore((s) => s.talkCuts)
  const vlogMode = useInspectionStore((s) => s.vlogMode)
  const editPlan = useInspectionStore((s) => s.editPlan)
  const planningLoading = useInspectionStore((s) => s.planningLoading)

  const refreshSelection = useInspectionStore((s) => s.refreshSelection)
  const reorderSelection = useInspectionStore((s) => s.reorderSelection)
  const setSegmentStatus = useInspectionStore((s) => s.setSegmentStatus)
  const generateRoughCutPlan = useInspectionStore((s) => s.generateRoughCutPlan)
  const applyEditPlan = useInspectionStore((s) => s.applyEditPlan)
  const undoLastCommand = useInspectionStore((s) => s.undoLastCommand)

  // Selection display controls
  const [includeMaybe, setIncludeMaybe] = useState(true)
  const [orderMode, setOrderMode] = useState<'custom' | 'capture_time' | 'score'>('custom')

  // Talking-head audition player
  const [padSec, setPadSec] = useState(0.15)
  const [localTalkCuts, setLocalTalkCuts] = useState<TalkCutCandidate[]>(talkCuts)
  const [loadingTalkCuts, setLoadingTalkCuts] = useState(false)
  const [auditioningId, setAuditioningId] = useState<string | null>(null)
  const auditionMediaRef = useRef<HTMLVideoElement | null>(null)
  const auditionRangeRef = useRef<{ start: number; end: number } | null>(null)

  // EditPlan controls
  const [planMode, setPlanMode] = useState<VlogMode>(vlogMode)
  const [targetDuration, setTargetDuration] = useState(60)
  const [transitionStyle, setTransitionStyle] = useState<'cut_only' | 'gentle_dissolve' | 'rhythmic'>(
    'gentle_dissolve',
  )
  const [planIncludeMaybe, setPlanIncludeMaybe] = useState(false)
  const [planOnlyKeep, setPlanOnlyKeep] = useState(false)
  const [sequenceName, setSequenceName] = useState('AI粗剪候选')
  const [applyingPlan, setApplyingPlan] = useState(false)

  useEffect(() => {
    setLocalTalkCuts(talkCuts)
  }, [talkCuts])

  useEffect(() => {
    setPlanMode(vlogMode)
  }, [vlogMode])

  useEffect(() => {
    if (projectId) {
      void refreshSelection(projectId, includeMaybe, orderMode)
    }
  }, [projectId, includeMaybe, orderMode, refreshSelection])

  // Cleanup audition player on unmount
  useEffect(() => {
    return () => {
      if (auditionMediaRef.current) {
        auditionMediaRef.current.pause()
      }
    }
  }, [])

  const items = selection?.items || []
  const origDur = selection?.original_total_duration ?? 0
  const keepDur = selection?.selected_keep_duration ?? 0
  const maybeDur = selection?.selected_maybe_duration ?? 0
  const reductionPct =
    origDur > 0
      ? Math.max(0, Math.min(100, Math.round((selection?.reduction_ratio ?? (origDur - keepDur) / origDur) * 100)))
      : 0

  const handleMoveItem = async (index: number, delta: -1 | 1) => {
    if (!projectId) return
    const targetIdx = index + delta
    if (targetIdx < 0 || targetIdx >= items.length) return
    const nextIds = items.map((it) => it.segment_id)
    const [moved] = nextIds.splice(index, 1)
    nextIds.splice(targetIdx, 0, moved)
    setOrderMode('custom')
    await reorderSelection(projectId, nextIds)
  }

  const handleReloadTalkCuts = async (newPad: number) => {
    setPadSec(newPad)
    if (!projectId) return
    setLoadingTalkCuts(true)
    try {
      const res = await api.listTalkCutCandidates(projectId, newPad)
      setLocalTalkCuts(res.candidates)
    } catch (e) {
      showToast(`刷新口播停顿候选失败: ${String(e)}`, 'error')
    } finally {
      setLoadingTalkCuts(false)
    }
  }

  const handleAuditionTalkCut = (cand: TalkCutCandidate) => {
    const mediaEl = auditionMediaRef.current
    if (!mediaEl) return
    if (auditioningId === cand.candidate_id) {
      mediaEl.pause()
      setAuditioningId(null)
      return
    }
    const asset = assets.find((a) => a.id === cand.asset_id)
    const mediaUrl = resolveApiUrl(asset?.audio_url || asset?.proxy_url || '')
    if (!mediaUrl) {
      showToast('该素材尚无可用代理音视频流，暂无法试听', 'error')
      return
    }
    const start = Math.max(0, cand.padded_start ?? cand.source_start)
    const end = Math.max(start + 0.15, cand.padded_end ?? cand.source_end)
    auditionRangeRef.current = { start, end }
    setAuditioningId(cand.candidate_id)

    if (mediaEl.src !== new URL(mediaUrl, window.location.origin).href) {
      mediaEl.src = mediaUrl
      mediaEl.onloadedmetadata = () => {
        mediaEl.currentTime = start
        void mediaEl.play().catch(() => setAuditioningId(null))
      }
    } else {
      mediaEl.currentTime = start
      void mediaEl.play().catch(() => setAuditioningId(null))
    }
  }

  const handleGeneratePlan = async () => {
    if (!projectId) return
    await generateRoughCutPlan(projectId, {
      vlog_mode: planMode,
      target_duration_sec: targetDuration,
      include_maybe: planIncludeMaybe,
      only_reviewed_keep: planOnlyKeep,
      sequence_name: sequenceName.trim() || 'AI粗剪候选',
      transition_style: transitionStyle,
    })
  }

  const handleApplyPlan = async () => {
    if (!projectId || !editPlan) return
    setApplyingPlan(true)
    try {
      await applyEditPlan(projectId, editPlan, true)
    } finally {
      setApplyingPlan(false)
    }
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-5">
      {/* Hidden audio/video player for TalkCutCandidate auditioning */}
      <video
        ref={auditionMediaRef}
        className="hidden"
        onTimeUpdate={(e) => {
          const range = auditionRangeRef.current
          if (range && e.currentTarget.currentTime >= range.end) {
            e.currentTarget.pause()
            setAuditioningId(null)
          }
        }}
        onEnded={() => setAuditioningId(null)}
      />

      {/* 1. Before / After Duration Reduction Stats Banner */}
      <section className="rounded-xl bg-gradient-to-r from-[#141820] via-[#151A24] to-[#121922] border border-[#00D4DA]/35 p-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-6">
            <div>
              <div className="text-[11px] text-zinc-400">原始素材总时长</div>
              <div className="text-lg font-mono font-bold text-zinc-200">
                {formatDurationChinese(origDur)}
              </div>
            </div>
            <ArrowRight className="w-5 h-5 text-[#00D4DA]" />
            <div>
              <div className="text-[11px] text-emerald-300">精选「保留」时长</div>
              <div className="text-lg font-mono font-bold text-emerald-300">
                {formatDurationChinese(keepDur)}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-amber-300">「待定」备选时长</div>
              <div className="text-base font-mono font-semibold text-amber-200">
                {formatDurationChinese(maybeDur)}
              </div>
            </div>
            <div className="pl-4 border-l border-[#2A3040]">
              <div className="text-[11px] text-zinc-400">精简压缩比例</div>
              <div className="flex items-center gap-2">
                <span className="text-lg font-mono font-bold text-[#00D4DA]">{reductionPct}%</span>
                <div className="w-24 h-2 bg-[#232836] rounded-full overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-[#00D4DA] to-emerald-400"
                    style={{ width: `${reductionPct}%` }}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="text-right text-[11px] text-zinc-400 mr-2">
              <div>
                保留 <span className="text-emerald-300 font-mono font-semibold">{selection?.keep_count ?? 0}</span> ·
                待定 <span className="text-amber-300 font-mono font-semibold">{selection?.maybe_count ?? 0}</span> ·
                排除 <span className="text-rose-300 font-mono font-semibold">{selection?.reject_count ?? 0}</span>
              </div>
              <div>
                收藏 <span className="text-amber-200 font-mono">{selection?.favorite_count ?? 0}</span> / 总计{' '}
                <span className="font-mono">{selection?.total_segments ?? 0}</span> 镜头
              </div>
            </div>
            <button
              onClick={() => openExportModal('package')}
              className="px-4 py-2 rounded-lg bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] font-semibold text-xs flex items-center gap-1.5 shadow-md shadow-cyan-500/20 transition"
            >
              <Package className="w-4 h-4" />
              <span>导出精选素材包</span>
            </button>
          </div>
        </div>
      </section>

      {/* Main 2-Column Area: Ordered Selection List + Right Tools (Talk Cuts & Auto Rough-Cut) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* Left 7 cols: Ordered Keep & Maybe Selection List */}
        <section className="xl:col-span-7 rounded-xl bg-[#15171D] border border-[#262A35] p-3.5 space-y-3 flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#252935]">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              <h3 className="text-sm font-semibold text-white">
                精选素材清单 ({items.length})
              </h3>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <label className="flex items-center gap-1.5 text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeMaybe}
                  onChange={(e) => setIncludeMaybe(e.target.checked)}
                  className="accent-amber-400"
                />
                <span>包含「待定」</span>
              </label>
              <select
                value={orderMode}
                onChange={(e) =>
                  setOrderMode(e.target.value as 'custom' | 'capture_time' | 'score')
                }
                className="bg-[#111318] border border-[#2C313E] rounded px-2 py-1 text-[11px] text-zinc-200 outline-none"
              >
                <option value="custom">按自定义顺序</option>
                <option value="capture_time">按拍摄时间</option>
                <option value="score">按精彩评分</option>
              </select>
            </div>
          </div>

          {items.length === 0 ? (
            <div className="py-12 text-center text-xs text-zinc-500 space-y-1.5">
              <Package className="w-8 h-8 mx-auto text-zinc-600" />
              <div className="text-zinc-300 font-medium">暂无已选中的「保留」或「待定」镜头</div>
              <div>请在「镜头浏览」或「精彩评分」中标记保留镜头，它们将按编号汇总于此。</div>
            </div>
          ) : (
            <div className="space-y-2 max-h-[600px] overflow-y-auto pr-1">
              {items.map((item, idx) => {
                const statusMeta = STATUS_META[item.review_status]
                const effStart = item.effective_start_us / 1_000_000
                const effEnd = item.effective_end_us / 1_000_000
                const thumbUrl = resolveApiUrl(item.keyframe_url)
                const isTrimmed =
                  item.effective_start_us !== item.source_start_us ||
                  item.effective_end_us !== item.source_end_us

                return (
                  <div
                    key={item.segment_id}
                    className="rounded-lg bg-[#111318] border border-[#242834] hover:border-[#343A4C] p-2 flex items-center gap-2.5 transition"
                  >
                    {/* Index & Reorder arrows */}
                    <div className="flex flex-col items-center gap-0.5 shrink-0 w-7">
                      <button
                        onClick={() => void handleMoveItem(idx, -1)}
                        disabled={idx === 0}
                        className="p-0.5 rounded hover:bg-[#232734] disabled:opacity-25 text-zinc-400 hover:text-white"
                        title="上移"
                      >
                        <ArrowUp className="w-3 h-3" />
                      </button>
                      <span className="text-[10px] font-mono font-bold text-[#00D4DA]">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <button
                        onClick={() => void handleMoveItem(idx, 1)}
                        disabled={idx === items.length - 1}
                        className="p-0.5 rounded hover:bg-[#232734] disabled:opacity-25 text-zinc-400 hover:text-white"
                        title="下移"
                      >
                        <ArrowDown className="w-3 h-3" />
                      </button>
                    </div>

                    {/* Thumbnail */}
                    <div className="w-24 aspect-video rounded bg-black overflow-hidden border border-[#2A2E3B] shrink-0">
                      {thumbUrl ? (
                        <img
                          src={thumbUrl}
                          alt={item.asset_name}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-zinc-600">
                          <Film className="w-4 h-4" />
                        </div>
                      )}
                    </div>

                    {/* Info */}
                    <div className="flex-1 min-w-0 space-y-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-medium text-zinc-100 truncate">
                          {item.asset_name}
                        </span>
                        {item.is_favorite && (
                          <Star className="w-3 h-3 text-amber-300 fill-amber-300 shrink-0" />
                        )}
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[9.5px] shrink-0 ${statusMeta.badgeCls}`}
                        >
                          {statusMeta.label}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-mono font-semibold shrink-0 ${getScoreTierClass(item.score)}`}
                        >
                          {Math.round(item.score)}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[10.5px] text-zinc-400 font-mono">
                        <span>
                          区间 {formatSec(effStart)} - {formatSec(effEnd)} ({item.effective_duration.toFixed(1)}s)
                        </span>
                        {isTrimmed && (
                          <span className="px-1 rounded bg-[#00D4DA]/15 text-[#00D4DA] font-sans text-[9.5px]">
                            已设入出点
                          </span>
                        )}
                        {item.preserve_audio && (
                          <span className="text-zinc-500 flex items-center gap-0.5 font-sans text-[10px]">
                            <Volume2 className="w-3 h-3" />
                            保留原声
                          </span>
                        )}
                      </div>
                      {item.summary && (
                        <div className="text-[10.5px] text-zinc-400 truncate">{item.summary}</div>
                      )}
                    </div>

                    {/* Quick status switch */}
                    <div className="flex flex-col gap-1 shrink-0">
                      {item.review_status === 'MAYBE' ? (
                        <button
                          onClick={() => void setSegmentStatus(projectId, item.segment_id, 'KEEP')}
                          className="px-2 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-200 text-[10px]"
                        >
                          转保留
                        </button>
                      ) : (
                        <button
                          onClick={() => void setSegmentStatus(projectId, item.segment_id, 'MAYBE')}
                          className="px-2 py-0.5 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-amber-200 text-[10px]"
                        >
                          转待定
                        </button>
                      )}
                      <button
                        onClick={() => void setSegmentStatus(projectId, item.segment_id, 'REJECT')}
                        className="px-2 py-0.5 rounded bg-[#1E212B] hover:bg-rose-500/20 border border-[#2E3342] hover:border-rose-400/40 text-zinc-400 hover:text-rose-200 text-[10px]"
                      >
                        移出
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {/* Right 5 cols: Auto Rough-Cut EditPlan + TalkCutCandidate Audition */}
        <div className="xl:col-span-5 space-y-4">
          {/* Auto Rough-Cut EditPlan Section */}
          <section className="rounded-xl bg-[#15171D] border border-[#262A35] p-3.5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Wand2 className="w-4 h-4 text-[#00D4DA]" />
                <h3 className="text-sm font-semibold text-white">自动粗剪方案 (EditPlan)</h3>
              </div>
              <button
                onClick={() => void undoLastCommand(projectId)}
                className="px-2 py-1 rounded bg-[#1F232F] hover:bg-[#2A2F3F] border border-[#303647] text-[11px] text-zinc-300 flex items-center gap-1"
                title="撤销上一次工程命令 (Ctrl+Z)"
              >
                <RotateCcw className="w-3 h-3" />
                <span>撤销命令</span>
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2.5 text-xs">
              <div>
                <label className="block text-[10.5px] text-zinc-400 mb-1">Vlog 叙事模式</label>
                <select
                  value={planMode}
                  onChange={(e) => setPlanMode(e.target.value as VlogMode)}
                  className="w-full bg-[#111318] border border-[#2C313E] rounded px-2 py-1.5 text-xs text-zinc-100"
                >
                  {(Object.keys(VLOG_MODE_LABELS) as VlogMode[]).map((m) => (
                    <option key={m} value={m}>
                      {VLOG_MODE_LABELS[m]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[10.5px] text-zinc-400 mb-1">转场风格</label>
                <select
                  value={transitionStyle}
                  onChange={(e) =>
                    setTransitionStyle(
                      e.target.value as 'cut_only' | 'gentle_dissolve' | 'rhythmic',
                    )
                  }
                  className="w-full bg-[#111318] border border-[#2C313E] rounded px-2 py-1.5 text-xs text-zinc-100"
                >
                  <option value="gentle_dissolve">柔和叠化（推荐）</option>
                  <option value="cut_only">纯净硬切</option>
                  <option value="rhythmic">节奏转场</option>
                </select>
              </div>
              <div>
                <label className="block text-[10.5px] text-zinc-400 mb-1">
                  目标时长：<span className="font-mono text-[#00D4DA]">{targetDuration}s</span>
                </label>
                <input
                  type="range"
                  min={15}
                  max={300}
                  step={5}
                  value={targetDuration}
                  onChange={(e) => setTargetDuration(parseInt(e.target.value, 10))}
                  className="w-full accent-[#00D4DA]"
                />
              </div>
              <div>
                <label className="block text-[10.5px] text-zinc-400 mb-1">新序列名称</label>
                <input
                  value={sequenceName}
                  onChange={(e) => setSequenceName(e.target.value)}
                  className="w-full bg-[#111318] border border-[#2C313E] rounded px-2 py-1 text-xs text-zinc-100 outline-none focus:border-[#00D4DA]"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 text-[11px] text-zinc-300">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={planIncludeMaybe}
                  onChange={(e) => setPlanIncludeMaybe(e.target.checked)}
                  className="accent-[#00D4DA]"
                />
                <span>允许纳入待定镜头</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={planOnlyKeep}
                  onChange={(e) => setPlanOnlyKeep(e.target.checked)}
                  className="accent-[#00D4DA]"
                />
                <span>仅用已标「保留」镜头</span>
              </label>
            </div>

            <button
              onClick={handleGeneratePlan}
              disabled={planningLoading || !projectId}
              className="w-full py-2 rounded-lg bg-[#00D4DA]/20 hover:bg-[#00D4DA]/30 border border-[#00D4DA]/60 disabled:opacity-50 text-[#00D4DA] font-semibold text-xs flex items-center justify-center gap-1.5 transition"
            >
              {planningLoading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              <span>{planningLoading ? '规划粗剪序列中...' : '生成粗剪方案 (EditPlan)'}</span>
            </button>

            {/* Planned EditPlan Preview */}
            {editPlan && (
              <div className="rounded-lg bg-[#101218] border border-cyan-500/35 p-3 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-cyan-200">{editPlan.sequence_name}</span>
                  <span className="font-mono text-emerald-300">
                    {editPlan.clips.length} 镜头 · 约 {editPlan.estimated_duration_sec.toFixed(1)}s
                  </span>
                </div>
                {editPlan.explanation && (
                  <p className="text-[11px] text-zinc-300 leading-relaxed">{editPlan.explanation}</p>
                )}
                {editPlan.warnings && editPlan.warnings.length > 0 && (
                  <div className="rounded bg-amber-500/10 border border-amber-500/30 p-2 text-[10.5px] text-amber-200 space-y-0.5">
                    {editPlan.warnings.map((w, i) => (
                      <div key={i} className="flex items-start gap-1">
                        <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" />
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="max-h-48 overflow-y-auto space-y-1.5 pr-1">
                  {editPlan.clips.map((c) => {
                    const roleMeta = ROLE_LABELS[c.role] || ROLE_LABELS.body
                    return (
                      <div
                        key={`${c.order}-${c.segment_id}`}
                        className="px-2 py-1.5 rounded bg-[#171A22] border border-[#252A36] text-[10.5px] space-y-0.5"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="font-mono text-zinc-500">#{c.order + 1}</span>
                            <span className={`px-1 py-0.2 rounded border text-[9px] ${roleMeta.cls}`}>
                              {roleMeta.label}
                            </span>
                            <span className="text-zinc-100 font-medium truncate">
                              {c.asset_name}
                            </span>
                          </div>
                          <span className="font-mono text-zinc-400 shrink-0">
                            {formatSec(c.timeline_start)} → {formatSec(c.timeline_end)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-[9.5px] text-zinc-400">
                          <span>
                            {AUDIO_POLICY_LABELS[c.audio_policy] || c.audio_policy} · 转场 {c.transition_in}
                          </span>
                          <span className="truncate max-w-[170px]" title={c.reason}>
                            {c.reason}
                          </span>
                        </div>
                      </div>
                    )
                  })}
                </div>

                <button
                  onClick={handleApplyPlan}
                  disabled={applyingPlan}
                  className="w-full py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-[#090B0E] font-bold text-xs flex items-center justify-center gap-1.5 transition"
                >
                  {applyingPlan ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4" />
                  )}
                  <span>应用到新时间轴并切换编辑</span>
                </button>
              </div>
            )}
          </section>

          {/* Talking-Head NG / Silence Audition Panel */}
          <section className="rounded-xl bg-[#15171D] border border-[#262A35] p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Mic className="w-4 h-4 text-amber-300" />
                <h3 className="text-sm font-semibold text-white">
                  口播停顿 / 重说试听候选 ({localTalkCuts.length})
                </h3>
              </div>
              <div className="flex items-center gap-1.5">
                <select
                  value={padSec}
                  onChange={(e) => void handleReloadTalkCuts(parseFloat(e.target.value))}
                  className="bg-[#111318] border border-[#2C313E] rounded px-1.5 py-0.5 text-[10.5px] text-zinc-200"
                  title="字头字尾换气余量"
                >
                  <option value={0.08}>换气余量 0.08s</option>
                  <option value={0.15}>换气余量 0.15s</option>
                  <option value={0.25}>换气余量 0.25s</option>
                </select>
                <button
                  onClick={() => void handleReloadTalkCuts(padSec)}
                  className="p-1 rounded bg-[#1E222D] hover:bg-[#292E3D] text-zinc-300"
                  title="重新检测口播候选"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingTalkCuts ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>

            <div className="text-[10.5px] text-zinc-400 flex items-start gap-1.5 bg-[#111318] border border-[#232732] rounded-md p-2">
              <Shield className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
              <span>
                删除前请先试听区间；系统已按 <span className="font-mono text-cyan-300">{padSec}s</span>{' '}
                保留自然换气与字头字尾，且自动跳过受环境声保护的非口播镜头。
              </span>
            </div>

            {localTalkCuts.length === 0 ? (
              <div className="py-5 text-center text-[11px] text-zinc-500">
                暂无待审核的口播长停顿或重说 NG 候选（需先完成语音转写）。
              </div>
            ) : (
              <div className="max-h-72 overflow-y-auto space-y-2 pr-1">
                {localTalkCuts.map((cand) => {
                  const kindMeta = TALK_CUT_KIND_LABELS[cand.kind] || TALK_CUT_KIND_LABELS.silence
                  const isAuditioning = auditioningId === cand.candidate_id
                  const asset = assets.find((a) => a.id === cand.asset_id)

                  return (
                    <div
                      key={cand.candidate_id}
                      className="rounded-lg bg-[#111318] border border-[#242834] p-2.5 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className={`px-1.5 py-0.5 rounded border text-[9.5px] ${kindMeta.cls}`}>
                            {kindMeta.label}
                          </span>
                          <span className="text-[11px] text-zinc-200 truncate">
                            {asset?.name || cand.asset_id}
                          </span>
                          {cand.ambient_protected && (
                            <span
                              className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-400/40 text-emerald-300 text-[9.5px] flex items-center gap-0.5"
                              title="已开启环境声保护，建议保留"
                            >
                              <Shield className="w-2.5 h-2.5" />
                              环境声保护
                            </span>
                          )}
                        </div>
                        <button
                          onClick={() => handleAuditionTalkCut(cand)}
                          className={`px-2 py-0.5 rounded text-[10.5px] font-medium flex items-center gap-1 shrink-0 transition ${
                            isAuditioning
                              ? 'bg-[#00D4DA] text-[#090B0E]'
                              : 'bg-[#202431] hover:bg-[#2B3040] text-cyan-200'
                          }`}
                        >
                          {isAuditioning ? (
                            <Pause className="w-3 h-3" />
                          ) : (
                            <Play className="w-3 h-3" />
                          )}
                          <span>{isAuditioning ? '停止试听' : '试听区间'}</span>
                        </button>
                      </div>

                      {cand.text && (
                        <div className="text-[11px] text-zinc-300 bg-[#171A22] px-2 py-1 rounded">
                          “{cand.text}”
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-zinc-400">
                        <span className="font-mono flex items-center gap-1">
                          <Scissors className="w-2.5 h-2.5 text-amber-300" />
                          建议裁切 {formatSec(cand.padded_start)} - {formatSec(cand.padded_end)}
                          <span className="text-zinc-500">
                            (原 {formatSec(cand.source_start)}-{formatSec(cand.source_end)})
                          </span>
                        </span>
                        <span>置信度 {Math.round(cand.confidence * 100)}%</span>
                      </div>
                      {cand.reason && (
                        <div className="text-[10px] text-zinc-500">{cand.reason}</div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}
