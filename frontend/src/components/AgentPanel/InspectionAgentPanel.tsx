import React, { useState } from 'react'
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  History,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react'
import { useEditorStore } from '../../store/editorStore'
import { useInspectionStore } from '../../store/inspectionStore'
import { resolveApiUrl } from '../../utils/nativeBridge'
import { formatSec, STATUS_META } from '../MediaInspection/inspectionHelpers'

const QUICK_EXAMPLES = [
  '把海边、吃饭和人物互动镜头挑出来，模糊的先放到待定',
  '把最好的三个海边镜头放到精选素材包前面',
  '把重复镜头中非推荐项标记为待定',
]

export const InspectionAgentPanel: React.FC = () => {
  const project = useEditorStore((s) => s.project)
  const projectId = project?.id || ''

  const agentIntentResult = useInspectionStore((s) => s.agentIntentResult)
  const agentLoading = useInspectionStore((s) => s.agentLoading)
  const commandLogs = useInspectionStore((s) => s.commandLogs)

  const submitAgentIntent = useInspectionStore((s) => s.submitAgentIntent)
  const confirmAgentIntent = useInspectionStore((s) => s.confirmAgentIntent)
  const clearAgentIntent = useInspectionStore((s) => s.clearAgentIntent)
  const undoLastCommand = useInspectionStore((s) => s.undoLastCommand)
  const loadInspectionData = useInspectionStore((s) => s.loadInspectionData)
  const setShowAgentDrawer = useInspectionStore((s) => s.setShowAgentDrawer)

  const [instruction, setInstruction] = useState('')
  const [undoing, setUndoing] = useState(false)

  const handleSubmit = async (text?: string) => {
    const q = (text ?? instruction).trim()
    if (!q || !projectId) return
    if (text) setInstruction(text)
    await submitAgentIntent(projectId, q)
  }

  const handleUndo = async () => {
    if (!projectId) return
    setUndoing(true)
    try {
      await undoLastCommand(projectId)
    } finally {
      setUndoing(false)
    }
  }

  const matchedSegments = agentIntentResult?.matched_segments || []
  const proposedCommands =
    agentIntentResult?.proposed_commands?.length
      ? agentIntentResult.proposed_commands
      : agentIntentResult?.proposed_command
        ? [agentIntentResult.proposed_command]
        : []
  const executedResults =
    agentIntentResult?.command_results?.length
      ? agentIntentResult.command_results
      : agentIntentResult?.command_result
        ? [agentIntentResult.command_result]
        : []

  const needsConfirm =
    Boolean(agentIntentResult) &&
    !agentIntentResult?.executed &&
    (agentIntentResult?.requires_confirmation !== false || proposedCommands.length > 0)

  return (
    <aside className="w-[370px] xl:w-[400px] shrink-0 border-l border-[#242730] bg-[#121318] flex flex-col min-h-0 z-20">
      {/* Header */}
      <div className="px-3.5 py-2.5 border-b border-[#242730] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-6 h-6 rounded-md bg-[#00D4DA]/15 border border-[#00D4DA]/40 flex items-center justify-center">
            <Bot className="w-3.5 h-3.5 text-[#00D4DA]" />
          </div>
          <div>
            <div className="text-xs font-semibold text-white">AI 初检助手</div>
            <div className="text-[10px] text-emerald-300/90 flex items-center gap-1">
              <ShieldCheck className="w-2.5 h-2.5" />
              先预览 · 确认后执行 · 全程可撤销
            </div>
          </div>
        </div>
        <button
          onClick={() => setShowAgentDrawer(false)}
          className="p-1 rounded hover:bg-[#232734] text-zinc-400 hover:text-white"
          title="收起 AI 助手"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-3.5">
        {/* Quick Example Chips */}
        <div className="space-y-1.5">
          <div className="text-[10.5px] font-medium text-zinc-400">快捷指令示例（点击直接解析）</div>
          <div className="space-y-1.5">
            {QUICK_EXAMPLES.map((ex) => (
              <button
                key={ex}
                onClick={() => void handleSubmit(ex)}
                disabled={agentLoading}
                className="w-full text-left px-2.5 py-1.5 rounded-lg bg-[#181B23] hover:bg-[#202430] border border-[#272C3A] hover:border-[#00D4DA]/45 text-[11px] text-zinc-200 leading-snug transition"
              >
                <Sparkles className="w-3 h-3 text-[#00D4DA] inline mr-1.5 -mt-0.5" />
                {ex}
              </button>
            ))}
          </div>
        </div>

        {/* Instruction Input */}
        <div className="space-y-2">
          <textarea
            rows={3}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault()
                void handleSubmit()
              }
            }}
            placeholder="输入自然语言筛选/筛选整理指令（例如：把海边高分镜头保留，模糊的放待定）..."
            className="w-full bg-[#0D0E12] border border-[#2C313E] focus:border-[#00D4DA] rounded-lg p-2.5 text-xs text-zinc-100 placeholder-zinc-500 outline-none resize-none"
          />
          <div className="flex items-center gap-2">
            <button
              onClick={() => void handleSubmit()}
              disabled={agentLoading || !instruction.trim() || !projectId}
              className="flex-1 py-2 rounded-lg bg-[#00D4DA] hover:bg-[#22E5EA] disabled:opacity-50 text-[#090B0E] font-bold text-xs flex items-center justify-center gap-1.5 transition"
            >
              {agentLoading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Send className="w-3.5 h-3.5" />
              )}
              <span>{agentLoading ? '解析候选中...' : '解析并预览影响'}</span>
            </button>
            <button
              onClick={handleUndo}
              disabled={undoing || !projectId}
              className="px-2.5 py-2 rounded-lg bg-[#1E222D] hover:bg-[#2A2F3D] border border-[#303647] disabled:opacity-50 text-zinc-200 text-xs flex items-center gap-1 transition"
              title="撤销上一次 AI / 工程命令 (UNDO)"
            >
              <RotateCcw className={`w-3.5 h-3.5 ${undoing ? 'animate-spin' : ''}`} />
              <span>撤销</span>
            </button>
          </div>
        </div>

        {/* Intent Preview & Confirmation Box */}
        {agentIntentResult && (
          <div
            className={`rounded-xl border p-3 space-y-2.5 ${
              agentIntentResult.executed
                ? 'bg-emerald-950/25 border-emerald-500/40'
                : 'bg-[#161922] border-[#00D4DA]/45'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="space-y-0.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
                  {agentIntentResult.executed ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  ) : (
                    <Sparkles className="w-4 h-4 text-[#00D4DA] shrink-0" />
                  )}
                  <span>{agentIntentResult.executed ? 'AI 指令已确认执行' : '待确认执行方案'}</span>
                </div>
                <div className="text-[11px] text-zinc-200 leading-relaxed">
                  {agentIntentResult.summary}
                </div>
              </div>
              <button
                onClick={clearAgentIntent}
                className="p-0.5 rounded hover:bg-[#242834] text-zinc-400 hover:text-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {agentIntentResult.explanation && (
              <div className="text-[10.5px] text-zinc-400 bg-black/25 rounded p-2 leading-relaxed">
                {agentIntentResult.explanation}
              </div>
            )}

            {/* Matched Candidates Count & List */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[10.5px] text-zinc-400">
                <span>
                  命中候选镜头：
                  <span className="font-mono font-bold text-[#00D4DA] ml-1">
                    {agentIntentResult.matched_count ?? matchedSegments.length}
                  </span>
                </span>
                {proposedCommands.length > 0 && (
                  <span className="font-mono text-amber-300">
                    {proposedCommands.length} 条工程命令
                  </span>
                )}
              </div>

              {matchedSegments.length > 0 && (
                <div className="max-h-48 overflow-y-auto space-y-1.5 pr-1">
                  {matchedSegments.slice(0, 20).map((m, idx) => {
                    const curStatus = m.review_status ? STATUS_META[m.review_status] : null
                    const nextStatus = m.proposed_status ? STATUS_META[m.proposed_status] : null
                    return (
                      <div
                        key={`${m.segment_id}-${idx}`}
                        className="rounded-md bg-[#11131A] border border-[#242835] p-2 flex items-center gap-2 text-[10.5px]"
                      >
                        {m.keyframe_url && (
                          <img
                            src={resolveApiUrl(m.keyframe_url)}
                            alt={m.asset_name || m.segment_id}
                            className="w-12 h-8 object-cover rounded shrink-0 border border-[#2B3040]"
                          />
                        )}
                        <div className="flex-1 min-w-0 space-y-0.5">
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-zinc-100 font-medium truncate">
                              {m.asset_name || m.segment_id}
                            </span>
                            {typeof m.score === 'number' && (
                              <span className="font-mono text-[#00D4DA] shrink-0">
                                {Math.round(m.score)}分
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-1 text-[9.5px] text-zinc-400">
                            {typeof m.source_start === 'number' && typeof m.source_end === 'number' && (
                              <span className="font-mono">
                                {formatSec(m.source_start)}-{formatSec(m.source_end)}
                              </span>
                            )}
                            {curStatus && (
                              <span className={`px-1 rounded border ${curStatus.badgeCls}`}>
                                {curStatus.shortLabel}
                              </span>
                            )}
                            {nextStatus && (
                              <>
                                <span>→</span>
                                <span className={`px-1 rounded border ${nextStatus.badgeCls}`}>
                                  {nextStatus.shortLabel}
                                </span>
                              </>
                            )}
                          </div>
                          {(m.reason || m.match_reason || (m.reasons && m.reasons.length > 0)) && (
                            <div className="text-[9.5px] text-zinc-400 truncate">
                              {m.reason || m.match_reason || m.reasons?.join(' · ')}
                            </div>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            {/* Proposed Commands Impact Preview */}
            {proposedCommands.length > 0 && !agentIntentResult.executed && (
              <div className="space-y-1">
                <div className="text-[10px] font-semibold text-zinc-400">拟执行的 ProjectCommand</div>
                {proposedCommands.map((cmd, idx) => (
                  <div
                    key={idx}
                    className="px-2 py-1.5 rounded bg-black/30 border border-[#272C3A] text-[10px] font-mono text-cyan-200 flex items-center justify-between"
                  >
                    <span>{cmd.type}</span>
                    <span className="text-zinc-400">
                      {Array.isArray(cmd.payload?.segment_ids)
                        ? `${(cmd.payload.segment_ids as unknown[]).length} 个镜头`
                        : '事务执行'}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {/* Warnings */}
            {agentIntentResult.warnings && agentIntentResult.warnings.length > 0 && (
              <div className="rounded bg-amber-500/10 border border-amber-500/35 p-2 text-[10px] text-amber-200 space-y-0.5">
                {agentIntentResult.warnings.map((w, i) => (
                  <div key={i} className="flex items-start gap-1">
                    <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Executed Results Summary */}
            {executedResults.length > 0 && (
              <div className="space-y-1">
                {executedResults.map((r, i) => (
                  <div
                    key={r.commandId || i}
                    className="rounded bg-emerald-500/10 border border-emerald-500/30 px-2 py-1.5 text-[10.5px] text-emerald-200"
                  >
                    <div className="font-medium">{r.impactSummary}</div>
                    <div className="text-[9.5px] font-mono text-emerald-300/80">
                      {r.type} · rev {r.previousRevision} → {r.newRevision} · 影响 {r.affectedIds.length} 项
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Confirm / Undo Buttons */}
            {needsConfirm ? (
              <div className="flex items-center gap-2 pt-1">
                <button
                  onClick={() => void confirmAgentIntent(projectId)}
                  disabled={agentLoading}
                  className="flex-1 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-[#090B0E] font-bold text-xs flex items-center justify-center gap-1.5 transition"
                >
                  {agentLoading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Play className="w-3.5 h-3.5 fill-current" />
                  )}
                  <span>确认执行</span>
                </button>
                <button
                  onClick={clearAgentIntent}
                  className="px-3 py-2 rounded-lg bg-[#222633] hover:bg-[#2C3142] text-xs text-zinc-300"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                onClick={handleUndo}
                disabled={undoing}
                className="w-full py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/40 text-amber-200 text-xs font-medium flex items-center justify-center gap-1.5 transition"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>撤销上一次 AI 操作 (UNDO)</span>
              </button>
            )}
          </div>
        )}

        {/* Recent Command Audit Log */}
        <div className="rounded-xl bg-[#161820] border border-[#252935] p-3 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-zinc-200 flex items-center gap-1.5">
              <History className="w-3.5 h-3.5 text-[#00D4DA]" />
              <span>工程命令审计日志 ({commandLogs.length})</span>
            </span>
            <button
              onClick={() => projectId && void loadInspectionData(projectId, { silent: true })}
              className="p-1 rounded hover:bg-[#232734] text-zinc-400 hover:text-zinc-200"
              title="刷新日志"
            >
              <RefreshCw className="w-3 h-3" />
            </button>
          </div>

          {commandLogs.length === 0 ? (
            <div className="py-4 text-center text-[11px] text-zinc-500">
              暂无命令记录。所有审核标记、入出点修改、粗剪应用和 AI 操作均会写入事务日志。
            </div>
          ) : (
            <div className="max-h-60 overflow-y-auto space-y-1.5 pr-1">
              {commandLogs.map((lg, idx) => {
                const cid = lg.commandId || lg.command_id || String(idx)
                const cmdType = lg.type || lg.command_type || 'COMMAND'
                const summary = lg.impactSummary || lg.impact_summary || lg.after_summary || cmdType
                const prevRev = lg.previousRevision ?? lg.previous_revision
                const nextRev = lg.newRevision ?? lg.new_revision
                const ts = lg.created_at || lg.timestamp || ''

                return (
                  <div
                    key={cid}
                    className={`rounded-md p-2 border text-[10.5px] space-y-0.5 ${
                      lg.undone
                        ? 'bg-[#121318] border-[#22252F] opacity-60'
                        : 'bg-[#111319] border-[#252A36]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="px-1.5 py-0.2 rounded bg-[#00D4DA]/15 text-[#00D4DA] font-mono text-[9.5px]">
                        {cmdType}
                      </span>
                      <div className="flex items-center gap-1.5 text-[9.5px] text-zinc-500 font-mono">
                        {typeof prevRev === 'number' && typeof nextRev === 'number' && (
                          <span>
                            v{prevRev}→v{nextRev}
                          </span>
                        )}
                        {lg.undone && <span className="text-amber-300">已撤销</span>}
                      </div>
                    </div>
                    <div className="text-zinc-200 leading-snug">{summary}</div>
                    {ts && <div className="text-[9px] text-zinc-500 font-mono">{ts}</div>}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </aside>
  )
}
