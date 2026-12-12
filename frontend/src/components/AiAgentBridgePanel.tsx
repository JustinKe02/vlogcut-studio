import { ensureTimelineSaved } from '../store/editorStore'
import React, { useEffect, useState } from 'react'
import {
  Bot,
  Check,
  Copy,
  FileJson,
  Play,
  RefreshCw,
  RotateCcw,
  Terminal,
  Wrench,
} from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import type { AgentBridgeInfo } from '../types'

const QUICK_SCRIPTS: Array<{ label: string; desc: string; payload: string }> = [
  {
    label: '照片全部裁 16:9 + 运镜',
    desc: '将时间轴上所有图片裁为 16:9 满屏，展示 3.5s 并加缓慢推进',
    payload: JSON.stringify(
      [
        { action: 'crop_clip', params: { all_images: true, ratio: '16:9' } },
        { action: 'set_image_duration', params: { all_images: true, duration: 3.5 } },
        { action: 'apply_ken_burns', params: { all_images: true, preset: 'zoom_in' } },
      ],
      null,
      2,
    ),
  },
  {
    label: '按拍摄时间重排主轨',
    desc: '自动按拍摄时间整理 V1 主轨顺序',
    payload: JSON.stringify([{ action: 'sort_clips_by_time', params: {} }], null, 2),
  },
  {
    label: '一键导出导入剪映',
    desc: '导出草稿到本机剪映草稿目录并注册到首页',
    payload: JSON.stringify(
      [
        {
          action: 'export_jianying',
          params: { log_mode: 'raw_log', include_subtitles: true, register_in_jianying: true },
        },
      ],
      null,
      2,
    ),
  },
]

export const AiAgentBridgePanel: React.FC = () => {
  const { project, agentLogs, refreshAgentLogs, undo, showToast } = useEditorStore()
  const [subTab, setSubTab] = useState<'connect' | 'console'>('connect')
  const [bridge, setBridge] = useState<AgentBridgeInfo | null>(null)
  const [loading, setLoading] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [cmdInput, setCmdInput] = useState(QUICK_SCRIPTS[0].payload)
  const [running, setRunning] = useState(false)
  const [showAllActions, setShowAllActions] = useState(false)

  useEffect(() => {
    setLoading(true)
    Promise.all([api.getAgentSchema(), refreshAgentLogs()])
      .then(([info]) => setBridge(info))
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [refreshAgentLogs])

  const copyText = async (key: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      showToast(`已复制「${label}」到剪贴板`, 'success')
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800)
    } catch {
      showToast('复制失败，请手动选中复制', 'error')
    }
  }

  const handleCopyContext = async () => {
    try {
      const ctx = await api.getAgentContext(project?.id)
      const txt = JSON.stringify(ctx, null, 2)
      await copyText('ctx', txt, '当前工程完整上下文 JSON')
    } catch (e) {
      showToast(`读取上下文失败: ${String(e)}`, 'error')
    }
  }

  const handleRunManualJson = async () => {
    if (!project) return
    let parsed: unknown
    try {
      parsed = JSON.parse(cmdInput)
    } catch (e) {
      showToast(`JSON 格式有误: ${String(e)}`, 'error')
      return
    }
    setRunning(true)
    try {
      let actions: Array<{ action: string; params?: Record<string, unknown> }> = []
      if (Array.isArray(parsed)) {
        actions = parsed
      } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>
        if (Array.isArray(obj.actions)) {
          actions = obj.actions as Array<{ action: string; params?: Record<string, unknown> }>
        } else if (typeof obj.action === 'string') {
          actions = [{ action: obj.action, params: (obj.params as Record<string, unknown>) || {} }]
        }
      }
      if (!actions.length) {
        showToast('请输入包含 action 或 actions 数组的有效 JSON 指令', 'error')
        return
      }
      await ensureTimelineSaved(project)
      const res = await api.executeAgentActions({
        project_id: project.id,
        actions,
        source: 'ui_console',
      })
      showToast(`已执行：${res.summary}`, 'success')
      await refreshAgentLogs()
    } catch (e) {
      showToast(`执行失败: ${String(e)}`, 'error')
    } finally {
      setRunning(false)
    }
  }

  const mcpConfigText = bridge ? JSON.stringify(bridge.mcp_config, null, 2) : ''

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* Header Status */}
      <div className="p-2.5 border-b border-[#24272E] space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <Bot className="w-4 h-4 text-[#00D4DA]" />
            <span className="text-xs font-semibold text-zinc-100">本地 AI 操控接口</span>
          </div>
          <span className="flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
            <span>MCP / CLI 就绪</span>
          </span>
        </div>

        <p className="text-[10px] text-zinc-400 leading-relaxed">
          不调远程模型 API —— 直接让本机运行的 <span className="text-zinc-200 font-medium">Gemini / GPT / Antigravity / Codex / Claude</span> 通过对话读取当前时间轴并实时操控本软件完成剪辑（全程支持 <span className="font-mono text-[#00D4DA]">Ctrl+Z</span> 撤销）。
        </p>

        {/* Sub-tab Switcher */}
        <div className="grid grid-cols-2 gap-1 bg-[#121318] p-0.5 rounded-md border border-[#262A34]">
          <button
            onClick={() => setSubTab('connect')}
            className={`py-1 rounded text-[11px] font-medium transition ${
              subTab === 'connect'
                ? 'bg-[#252A36] text-[#00D4DA]'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            接入配置 (MCP/CLI)
          </button>
          <button
            onClick={() => {
              setSubTab('console')
              refreshAgentLogs()
            }}
            className={`py-1 rounded text-[11px] font-medium transition flex items-center justify-center gap-1 ${
              subTab === 'console'
                ? 'bg-[#252A36] text-[#00D4DA]'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <span>指令台 / 日志</span>
            {agentLogs.length > 0 && (
              <span className="px-1 rounded-full bg-[#00D4DA]/20 text-[#00D4DA] text-[9px] font-mono">
                {agentLogs.length}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-2.5 space-y-3">
        {loading && !bridge ? (
          <div className="py-8 text-center text-xs text-zinc-500">正在加载接口信息...</div>
        ) : subTab === 'connect' ? (
          <>
            {/* Quick 1-Click Actions for Local GPT / Gemini */}
            <div className="space-y-1.5">
              <button
                onClick={() => bridge && copyText('mcp', mcpConfigText, 'MCP 服务器配置 JSON')}
                className="w-full py-2 px-2.5 rounded-lg bg-[#00D4DA]/15 hover:bg-[#00D4DA]/25 border border-[#00D4DA]/50 text-[#00D4DA] text-xs font-semibold flex items-center justify-between transition"
              >
                <span className="flex items-center gap-1.5">
                  <Wrench className="w-3.5 h-3.5" />
                  <span>复制 MCP 配置（推荐直连 Gemini / GPT）</span>
                </span>
                {copiedKey === 'mcp' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              </button>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  onClick={() => bridge && copyText('prompt', bridge.prompt_template, 'AI 对话控制提示词')}
                  className="py-1.5 px-2 rounded-md bg-[#1D2029] hover:bg-[#262B38] border border-[#2E3342] text-zinc-200 text-[11px] flex items-center justify-center gap-1 transition"
                >
                  {copiedKey === 'prompt' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3 text-[#00D4DA]" />}
                  <span>复制对话提示词</span>
                </button>
                <button
                  onClick={handleCopyContext}
                  className="py-1.5 px-2 rounded-md bg-[#1D2029] hover:bg-[#262B38] border border-[#2E3342] text-zinc-200 text-[11px] flex items-center justify-center gap-1 transition"
                >
                  {copiedKey === 'ctx' ? <Check className="w-3 h-3 text-emerald-400" /> : <FileJson className="w-3 h-3 text-amber-300" />}
                  <span>复制工程上下文</span>
                </button>
              </div>
            </div>

            {/* MCP Config Preview Box */}
            {bridge && (
              <div className="bg-[#121318] border border-[#262A34] rounded-lg p-2 space-y-1.5">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-zinc-300 font-semibold">方式一：标准 MCP 直连（含视觉看图）</span>
                  <span className="text-zinc-500 font-mono">mcp_config.json</span>
                </div>
                <pre className="text-[9.5px] font-mono text-cyan-200/90 bg-black/40 p-2 rounded overflow-x-auto leading-relaxed select-text">
                  {mcpConfigText}
                </pre>
                <div className="text-[10px] text-zinc-400 leading-relaxed">
                  将该配置添加到 <span className="text-zinc-200">Gemini CLI / Antigravity / Codex / Claude / Cursor</span> 的 MCP 设置后，直接对话说“把 4:3 照片裁成 16:9 并导进剪映”即可自动执行！
                </div>
              </div>
            )}

            {/* CLI & Local HTTP Info */}
            {bridge && (
              <div className="bg-[#121318] border border-[#262A34] rounded-lg p-2 space-y-1.5">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-zinc-300 font-semibold flex items-center gap-1">
                    <Terminal className="w-3 h-3 text-amber-300" />
                    方式二：终端 CLI / 本地 HTTP 控制
                  </span>
                  <button
                    onClick={() =>
                      copyText(
                        'cli',
                        `"${bridge.python_exe}" "${bridge.cli_script}" state`,
                        'CLI 查看状态命令',
                      )
                    }
                    className="text-[10px] text-[#00D4DA] hover:underline"
                  >
                    复制命令
                  </button>
                </div>
                <div className="text-[9.5px] font-mono text-zinc-300 bg-black/40 p-1.5 rounded break-all select-text space-y-1">
                  <div className="text-emerald-300">GET {bridge.endpoints.context}</div>
                  <div className="text-cyan-300">POST {bridge.endpoints.execute}</div>
                  <div className="text-amber-200">CLI: vlogcut_cli.py state | exec | batch</div>
                </div>
              </div>
            )}

            {/* Supported Actions Catalog */}
            {bridge && (
              <div className="bg-[#121318] border border-[#262A34] rounded-lg p-2 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-zinc-200">
                    开放给 AI 的剪辑工具 ({bridge.actions.length} 项)
                  </span>
                  <button
                    onClick={() => setShowAllActions((v) => !v)}
                    className="text-[10px] text-[#00D4DA] hover:underline"
                  >
                    {showAllActions ? '收起' : '展开全部'}
                  </button>
                </div>
                <div className="space-y-1">
                  {(showAllActions ? bridge.actions : bridge.actions.slice(0, 7)).map((a) => (
                    <div
                      key={a.action}
                      className="px-2 py-1 rounded bg-[#1A1C23] border border-[#252935] text-[10px]"
                    >
                      <span className="font-mono text-[#00D4DA] font-semibold">{a.action}</span>
                      <div className="text-zinc-400 mt-0.5 leading-snug">{a.desc}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            {/* Live Action Log */}
            <div className="bg-[#121318] border border-[#262A34] rounded-lg p-2 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-zinc-200">
                  AI 实时操控记录 ({agentLogs.length})
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => undo()}
                    className="px-1.5 py-0.5 rounded bg-[#222633] hover:bg-[#2C3142] text-[10px] text-zinc-200 flex items-center gap-0.5"
                    title="撤销最近一次 AI 操控 (Ctrl+Z)"
                  >
                    <RotateCcw className="w-2.5 h-2.5" />
                    <span>撤销</span>
                  </button>
                  <button
                    onClick={() => refreshAgentLogs()}
                    className="p-1 rounded hover:bg-[#222633] text-zinc-400 hover:text-zinc-200"
                    title="刷新日志"
                  >
                    <RefreshCw className="w-3 h-3" />
                  </button>
                </div>
              </div>

              {agentLogs.length === 0 ? (
                <div className="py-3 text-center text-[10px] text-zinc-500">
                  暂无外部 AI 操作记录。用本地 Gemini / GPT 调用后将在此实时显示。
                </div>
              ) : (
                <div className="max-h-36 overflow-y-auto space-y-1">
                  {agentLogs.map((lg) => (
                    <div
                      key={lg.id}
                      className="p-1.5 rounded bg-[#1A1C24] border border-[#272B38] text-[10px] space-y-0.5"
                    >
                      <div className="flex items-center justify-between text-zinc-400">
                        <span className="px-1 rounded bg-[#00D4DA]/15 text-[#00D4DA] font-mono text-[9px]">
                          {lg.source}
                        </span>
                        <span className="font-mono text-[9px]">{lg.timestamp}</span>
                      </div>
                      <div className="text-zinc-200 leading-snug">{lg.summary}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Direct JSON Instruction Runner */}
            <div className="bg-[#121318] border border-[#262A34] rounded-lg p-2 space-y-2">
              <div className="text-[11px] font-semibold text-zinc-200">
                粘贴 / 执行 AI 指令 JSON
              </div>
              <div className="flex flex-wrap gap-1">
                {QUICK_SCRIPTS.map((qs) => (
                  <button
                    key={qs.label}
                    onClick={() => setCmdInput(qs.payload)}
                    title={qs.desc}
                    className="px-1.5 py-0.5 rounded bg-[#1D202B] hover:bg-[#282D3C] border border-[#2E3342] text-[10px] text-zinc-300"
                  >
                    {qs.label}
                  </button>
                ))}
              </div>
              <textarea
                rows={7}
                value={cmdInput}
                onChange={(e) => setCmdInput(e.target.value)}
                spellCheck={false}
                className="w-full bg-[#0D0E12] border border-[#2C313E] focus:border-[#00D4DA] rounded p-2 text-[10px] font-mono text-cyan-200 outline-none resize-y"
              />
              <button
                onClick={handleRunManualJson}
                disabled={running}
                className="w-full py-1.5 rounded-md bg-[#00D4DA] hover:bg-[#22E5EA] disabled:opacity-50 text-[#090B0E] font-bold text-xs flex items-center justify-center gap-1.5 transition"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>{running ? '正在执行...' : '立即在当前软件执行指令'}</span>
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
