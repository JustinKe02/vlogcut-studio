import React, { useState } from 'react'
import {
  Activity,
  AlertCircle,
  Check,
  Clapperboard,
  Cpu,
  Download,
  Film,
  FolderOpen,
  HardDrive,
  Keyboard,
  Loader2,
  Monitor,
  Sliders,
  Smartphone,
  Sparkles,
  Square,
  XCircle,
} from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import { useInspectionStore } from '../store/inspectionStore'
import type { AspectRatio } from '../types'
import { isTauriDesktop } from '../utils/nativeBridge'

export const TopBar: React.FC = () => {
  const project = useEditorStore((s) => s.project)
  const systemInfo = useEditorStore((s) => s.systemInfo)
  const tasks = useEditorStore((s) => s.tasks)
  const saveStatus = useEditorStore((s) => s.saveStatus)
  const audioMixerOpen = useEditorStore((s) => s.audioMixerOpen)
  const setProjectName = useEditorStore((s) => s.setProjectName)
  const setAspectRatio = useEditorStore((s) => s.setAspectRatio)
  const openExportModal = useEditorStore((s) => s.openExportModal)
  const setProjectModalOpen = useEditorStore((s) => s.setProjectModalOpen)
  const setShortcutsModalOpen = useEditorStore((s) => s.setShortcutsModalOpen)
  const setCacheModalOpen = useEditorStore((s) => s.setCacheModalOpen)
  const setAudioMixerOpen = useEditorStore((s) => s.setAudioMixerOpen)
  const pushTaskUpdate = useEditorStore((s) => s.pushTaskUpdate)
  const showToast = useEditorStore((s) => s.showToast)

  const workspaceMode = useInspectionStore((s) => s.workspaceMode)
  const setWorkspaceMode = useInspectionStore((s) => s.setWorkspaceMode)

  const [showTasks, setShowTasks] = useState(false)
  const runningTasks = tasks.filter((t) => t.status === 'running' || t.status === 'queued')
  const latestTask = runningTasks[0] || tasks[0]

  const ratios: Array<{ id: AspectRatio; label: string; shortLabel: string; icon: React.ReactNode }> = [
    { id: '16:9', label: '16:9 横屏', shortLabel: '16:9', icon: <Monitor className="w-3.5 h-3.5 shrink-0" /> },
    { id: '9:16', label: '9:16 竖屏', shortLabel: '9:16', icon: <Smartphone className="w-3.5 h-3.5 shrink-0" /> },
    { id: '4:3', label: '4:3', shortLabel: '4:3', icon: <Square className="w-3.5 h-3.5 shrink-0" /> },
  ]

  return (
    <header className="h-11 bg-[#121316] border-b border-[#262930] px-2.5 flex items-center justify-between gap-2 select-none shrink-0 z-30 overflow-visible">
      {/* Left: Brand + Project Switcher + Editable Title */}
      <div className="flex items-center gap-2 min-w-0 shrink">
        <div className="flex items-center gap-1.5 pr-2 border-r border-[#2A2D34] shrink-0">
          <div className="w-6 h-6 rounded-md bg-gradient-to-br from-[#00D4DA] to-[#0284C7] flex items-center justify-center shadow-sm shadow-cyan-500/20 shrink-0">
            <Clapperboard className="w-3.5 h-3.5 text-[#090B0E] stroke-[2.5]" />
          </div>
          <span className="font-semibold text-[13px] tracking-tight text-white whitespace-nowrap">VlogCut</span>
          <span className="hidden 2xl:inline text-[10px] px-1.5 py-0.5 rounded bg-[#1E2025] text-[#00D4DA] border border-[#00D4DA]/25 font-medium whitespace-nowrap">
            {isTauriDesktop() ? 'Rust 桌面版' : '初剪工作台'}
          </span>
        </div>

        <button
          onClick={() => setProjectModalOpen(true)}
          className="flex items-center gap-1 px-2 py-1 rounded hover:bg-[#22252C] text-zinc-300 hover:text-white transition text-xs whitespace-nowrap shrink-0"
          title="切换、复制或新建工程草稿"
        >
          <FolderOpen className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
          <span>草稿箱</span>
        </button>

        {project && (
          <input
            value={project.name}
            onChange={(e) => setProjectName(e.target.value)}
            className="bg-transparent hover:bg-[#1E2025] focus:bg-[#1E2025] border border-transparent focus:border-[#00D4DA]/50 rounded px-2 py-0.5 text-xs text-zinc-100 font-medium outline-none w-28 xl:w-36 2xl:w-44 truncate transition shrink"
            placeholder="工程名称"
          />
        )}

        {/* Workspace Mode Segmented Switcher */}
        <div className="flex items-center bg-[#1A1C21] p-0.5 rounded-lg border border-[#2A2D34] shrink-0">
          <button
            onClick={() => setWorkspaceMode('inspect')}
            className={`flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold whitespace-nowrap transition ${
              workspaceMode === 'inspect'
                ? 'bg-[#00D4DA]/20 text-[#00D4DA] shadow-sm'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
            title="AI 素材初检、镜头理解、精彩评分与精选素材包"
          >
            <Sparkles className="w-3.5 h-3.5 shrink-0" />
            <span>素材初检</span>
          </button>
          <button
            onClick={() => setWorkspaceMode('edit')}
            className={`flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold whitespace-nowrap transition ${
              workspaceMode === 'edit'
                ? 'bg-[#2A2E38] text-white shadow-sm'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
            title="多轨道时间轴剪辑、调色与成片导出"
          >
            <Film className="w-3.5 h-3.5 shrink-0" />
            <span>时间轴剪辑</span>
          </button>
        </div>

        <div className="hidden xl:flex items-center gap-1 text-[11px] text-zinc-500 whitespace-nowrap shrink-0">
          {saveStatus === 'saving' && (
            <>
              <Loader2 className="w-3 h-3 animate-spin text-[#00D4DA] shrink-0" />
              <span>保存中</span>
            </>
          )}
          {saveStatus === 'saved' && (
            <>
              <Check className="w-3 h-3 text-emerald-400 shrink-0" />
              <span>已保存</span>
            </>
          )}
          {saveStatus === 'error' && (
            <>
              <AlertCircle className="w-3 h-3 text-red-400 shrink-0" />
              <span className="text-red-400">保存异常</span>
            </>
          )}
        </div>
      </div>

      {/* Center: Aspect Ratio Switcher */}
      {project && (
        <div className="flex items-center bg-[#1A1C21] p-0.5 rounded-lg border border-[#2A2D34] shrink-0">
          {ratios.map((r) => {
            const active = project.aspect_ratio === r.id
            return (
              <button
                key={r.id}
                onClick={() => setAspectRatio(r.id)}
                className={`flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium whitespace-nowrap transition ${
                  active
                    ? 'bg-[#2A2E38] text-[#00D4DA] shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
                title={r.label}
              >
                {r.icon}
                <span className="hidden 2xl:inline">{r.label}</span>
                <span className="2xl:hidden">{r.shortLabel}</span>
              </button>
            )
          })}
        </div>
      )}

      {/* Right: GPU Indicator + Task Progress + Audio Mixer + Model Hub + Primary Export */}
      <div className="flex items-center gap-1.5 relative shrink-0">
        {systemInfo && (
          <div
            className="hidden 2xl:flex items-center gap-1.5 px-2 py-1 rounded bg-[#1A1C21] border border-[#262930] text-[11px] text-zinc-400 whitespace-nowrap shrink-0"
            title={`GPU: ${systemInfo.gpu_name} | NVENC: ${systemInfo.nvenc_h264 ? '已启用' : 'CPU模式'}`}
          >
            <Cpu className={`w-3.5 h-3.5 shrink-0 ${systemInfo.cuda_available ? 'text-emerald-400' : 'text-amber-400'}`} />
            <span className="max-w-[130px] truncate">{systemInfo.gpu_name}</span>
          </div>
        )}

        <button
          onClick={() => setShowTasks((v) => !v)}
          className={`flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] whitespace-nowrap shrink-0 transition ${
            runningTasks.length > 0
              ? 'bg-[#00D4DA]/10 border-[#00D4DA]/40 text-[#00D4DA]'
              : 'bg-[#1A1C21] border-[#2A2D34] text-zinc-300 hover:bg-[#22252C]'
          }`}
          title={runningTasks.length > 0 ? `${latestTask.title} ${Math.round(latestTask.progress)}%` : `后台任务 (${tasks.length})`}
        >
          {runningTasks.length > 0 ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
          ) : (
            <Activity className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
          )}
          <span className="max-w-[130px] truncate">
            {runningTasks.length > 0
              ? `${latestTask.title} ${Math.round(latestTask.progress)}%`
              : `任务 (${tasks.length})`}
          </span>
        </button>

        {showTasks && (
          <div className="absolute right-0 top-10 w-80 bg-[#1A1C21] border border-[#2E323C] rounded-lg shadow-2xl p-2.5 z-50">
            <div className="flex items-center justify-between mb-2 pb-1.5 border-b border-[#2A2D34]">
              <span className="text-xs font-semibold text-zinc-200">后台 AI 与渲染任务</span>
              <button
                onClick={() => setShowTasks(false)}
                className="text-[11px] text-zinc-400 hover:text-white"
              >
                关闭
              </button>
            </div>
            {tasks.length === 0 ? (
              <div className="py-6 text-center text-xs text-zinc-500">暂无后台任务</div>
            ) : (
              <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                {tasks.slice(0, 10).map((t) => (
                  <div key={t.id} className="bg-[#131418] rounded-md p-2 border border-[#24272F]">
                    <div className="flex items-center justify-between text-[11px] mb-1">
                      <span className="font-medium text-zinc-200 truncate pr-2">{t.title}</span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {(t.status === 'running' || t.status === 'queued') && (
                          <button
                            onClick={async () => {
                              try {
                                const res = await api.cancelTask(t.id)
                                pushTaskUpdate(res)
                                showToast('已发送取消任务指令', 'info')
                              } catch (e) {
                                showToast(`取消失败: ${String(e)}`, 'error')
                              }
                            }}
                            className="text-[10px] text-rose-300 hover:text-rose-200 flex items-center gap-0.5"
                            title="取消任务（不会破坏当前草稿）"
                          >
                            <XCircle className="w-3 h-3" />
                            <span>取消</span>
                          </button>
                        )}
                        <span
                          className={
                            t.status === 'done'
                              ? 'text-emerald-400'
                              : t.status === 'error'
                                ? 'text-red-400'
                                : t.status === 'cancelled'
                                  ? 'text-amber-400'
                                  : 'text-[#00D4DA]'
                          }
                        >
                          {t.status === 'done'
                            ? '完成'
                            : t.status === 'error'
                              ? '失败'
                              : t.status === 'cancelled'
                                ? '已取消'
                                : `${Math.round(t.progress)}%`}
                        </span>
                      </div>
                    </div>
                    <div className="h-1 bg-[#252830] rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all ${
                          t.status === 'error'
                            ? 'bg-red-500'
                            : t.status === 'done'
                              ? 'bg-emerald-400'
                              : 'bg-[#00D4DA]'
                        }`}
                        style={{ width: `${Math.max(4, t.progress)}%` }}
                      />
                    </div>
                    {t.message && (
                      <div className="text-[10px] text-zinc-400 mt-1 truncate" title={t.message}>
                        {t.message}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <button
          onClick={() => setAudioMixerOpen(!audioMixerOpen)}
          className={`px-2 py-1 rounded-md border text-[11px] flex items-center gap-1 whitespace-nowrap shrink-0 transition ${
            audioMixerOpen
              ? 'bg-[#00D4DA]/15 border-[#00D4DA] text-[#00D4DA]'
              : 'bg-[#1A1C21] border-[#2A2D34] text-zinc-300 hover:text-[#00D4DA] hover:bg-[#22252C]'
          }`}
          title="打开 / 关闭多轨调音台（各轨独立音量、声像、总输出母线）"
        >
          <Sliders className="w-3.5 h-3.5 shrink-0" />
          <span className="hidden xl:inline">调音台</span>
        </button>

        <button
          onClick={() => setCacheModalOpen(true)}
          className="px-2 py-1 rounded-md bg-[#1A1C21] border border-[#2A2D34] text-zinc-300 hover:text-[#00D4DA] hover:bg-[#22252C] text-[11px] flex items-center gap-1 whitespace-nowrap shrink-0 transition"
          title="查看离线 AI 模型中心、GPU 显存与缓存管理"
        >
          <HardDrive className="w-3.5 h-3.5 shrink-0" />
          <span className="hidden xl:inline">模型/缓存</span>
        </button>

        <button
          onClick={() => setShortcutsModalOpen(true)}
          className="p-1.5 rounded-md bg-[#1A1C21] border border-[#2A2D34] text-zinc-300 hover:text-[#00D4DA] hover:bg-[#22252C] shrink-0 transition"
          title="快捷键大全 (?)"
        >
          <Keyboard className="w-3.5 h-3.5" />
        </button>

        <button
          onClick={() => openExportModal('jianying')}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-gradient-to-r from-violet-500/25 to-cyan-500/25 hover:from-violet-500/35 hover:to-cyan-500/35 border border-cyan-400/50 text-cyan-200 font-semibold text-xs whitespace-nowrap shrink-0 shadow-sm transition"
          title="将初剪工程（含图片裁剪、多轨视频、人声分离、原生字幕）一键导入剪映专业版精剪"
        >
          <Clapperboard className="w-3.5 h-3.5 text-[#00D4DA] shrink-0" />
          <span>导入剪映</span>
        </button>

        <button
          onClick={() => openExportModal('mp4')}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] font-semibold text-xs whitespace-nowrap shrink-0 shadow-sm shadow-cyan-500/20 transition"
        >
          <Download className="w-3.5 h-3.5 stroke-[2.4] shrink-0" />
          <span>导出成片</span>
        </button>
      </div>
    </header>
  )
}
