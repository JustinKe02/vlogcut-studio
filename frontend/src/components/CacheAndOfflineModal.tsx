import React, { useEffect, useState } from 'react'
import {
  CheckCircle2,
  Cpu,
  Download,
  HardDrive,
  Lock,
  RefreshCw,
  ShieldCheck,
  WifiOff,
  X,
  Zap,
} from 'lucide-react'
import { api } from '../api/client'
import { ProjectCachePanel } from './ProjectCachePanel'
import { useEditorStore } from '../store/editorStore'
import type { CacheStats, OfflineModelsStatus, VramStatus } from '../types'

export const CacheAndOfflineModal: React.FC = () => {
  const cacheModalOpen = useEditorStore((s) => s.cacheModalOpen)
  const setCacheModalOpen = useEditorStore((s) => s.setCacheModalOpen)
  const showToast = useEditorStore((s) => s.showToast)
  const tasks = useEditorStore((s) => s.tasks)
  const pushTaskUpdate = useEditorStore((s) => s.pushTaskUpdate)
  const project = useEditorStore((s) => s.project)

  const [cache, setCache] = useState<CacheStats | null>(null)
  const [offline, setOffline] = useState<OfflineModelsStatus | null>(null)
  const [vram, setVram] = useState<VramStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyModel, setBusyModel] = useState<string | null>(null)

  const refresh = async () => {
    setLoading(true)
    try {
      const [c, o, v] = await Promise.all([
        api.getCacheStats(),
        api.getOfflineModelsStatus(),
        api.getVramStatus().catch(() => null),
      ])
      setCache(c)
      setOffline(o)
      setVram(v)
    } catch (e) {
      showToast(`读取状态失败: ${String(e)}`, 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (cacheModalOpen) {
      refresh()
    }
  }, [cacheModalOpen])

  // Refresh model list automatically when an ai_model download task finishes
  const activeModelTasks = tasks.filter((t) => t.kind === 'ai_model')
  const latestModelTaskStatus = activeModelTasks[0]?.status
  useEffect(() => {
    if (cacheModalOpen && latestModelTaskStatus === 'done') {
      refresh()
    }
  }, [cacheModalOpen, latestModelTaskStatus])

  if (!cacheModalOpen) return null


  const handleToggleStrictOffline = async () => {
    const next = !(offline?.strict_offline ?? false)
    try {
      const res = await api.setStrictOfflineMode(next)
      setOffline(res.status)
      showToast(
        res.strict_offline
          ? '已开启严格零联网模式 (HF_HUB_OFFLINE=1) — 禁止任何后台模型下载请求'
          : '已关闭严格离线锁 — 可按需下载离线 AI 模型权重',
        'info',
      )
    } catch (e) {
      showToast(`切换离线模式失败: ${String(e)}`, 'error')
    }
  }

  const handleDownloadModel = async (key: string, name: string) => {
    if (offline?.strict_offline) {
      showToast('请先关闭上方「严格零联网锁」后再下载模型权重', 'info')
      return
    }
    setBusyModel(key)
    try {
      const task = await api.downloadOfflineModel(key)
      pushTaskUpdate(task)
      showToast(`已开始下载模型：${name}（完成后永久离线可用）`, 'info')
    } catch (e) {
      showToast(`启动模型下载失败: ${String(e)}`, 'error')
    } finally {
      setBusyModel(null)
    }
  }

  const handleDeleteModel = async (key: string, name: string) => {
    if (!window.confirm(`确定删除本地模型缓存「${name}」以释放磁盘空间吗？之后可随时重新下载。`)) {
      return
    }
    setBusyModel(key)
    try {
      const res = await api.deleteOfflineModel(key)
      setOffline(res.status)
      const c = await api.getCacheStats()
      setCache(c)
      showToast(`已清理模型缓存：${name}`, 'success')
    } catch (e) {
      showToast(`删除模型失败: ${String(e)}`, 'error')
    } finally {
      setBusyModel(null)
    }
  }

  const handleUnloadVram = async () => {
    try {
      const res = await api.unloadVram()
      setVram(res.vram)
      showToast(
        res.unloaded.length ? `已释放 GPU 显存（卸载 ${res.unloaded.join(', ')}）` : '当前 GPU 显存已处于空闲状态',
        'success',
      )
    } catch (e) {
      showToast(`释放显存失败: ${String(e)}`, 'error')
    }
  }

  const modelItems = offline?.models || []

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="w-full max-w-2xl max-h-[88vh] bg-[#181A1F] border border-[#2D313B] rounded-xl shadow-2xl overflow-hidden flex flex-col">
        <div className="px-4 py-3 border-b border-[#262930] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <HardDrive className="w-4 h-4 text-[#00D4DA]" />
            <span className="font-semibold text-sm text-white">离线 AI 模型中心 · GPU 显存与缓存管理</span>
          </div>
          <div className="flex items-center gap-1.5">
            <button onClick={refresh} className="p-1 rounded hover:bg-[#262A33] text-zinc-400 hover:text-white" title="刷新状态">
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button onClick={() => setCacheModalOpen(false)} className="p-1 rounded hover:bg-[#262A33] text-zinc-400 hover:text-white">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-4 space-y-3.5 text-xs overflow-y-auto flex-1">
          {/* Privacy Lock & GPU VRAM Bar */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            <div className="bg-[#121318] border border-emerald-500/35 rounded-lg p-3 flex items-center justify-between gap-2">
              <div className="space-y-0.5 min-w-0">
                <div className="font-semibold text-emerald-300 flex items-center gap-1.5 text-[11px]">
                  <WifiOff className="w-3.5 h-3.5 shrink-0" />
                  <span>严格零联网模式</span>
                </div>
                <div className="text-[10px] text-zinc-400">
                  {offline?.strict_offline
                    ? '已锁定离线 (HF_HUB_OFFLINE=1)，仅使用本地权重'
                    : '所有视频/音频/字幕 100% 本地推理，零云端上传'}
                </div>
              </div>
              <button
                onClick={handleToggleStrictOffline}
                className={`px-2.5 py-1 rounded text-[10px] font-semibold border shrink-0 flex items-center gap-1 transition ${
                  offline?.strict_offline
                    ? 'bg-emerald-500/25 border-emerald-400 text-emerald-200'
                    : 'bg-[#1D2028] border-[#323745] text-zinc-300 hover:text-white'
                }`}
              >
                <Lock className="w-3 h-3" />
                <span>{offline?.strict_offline ? '已锁定' : '开启锁定'}</span>
              </button>
            </div>

            <div className="bg-[#121318] border border-[#2A2E38] rounded-lg p-3 flex items-center justify-between gap-2">
              <div className="space-y-0.5 min-w-0">
                <div className="font-semibold text-zinc-100 flex items-center gap-1.5 text-[11px]">
                  <Cpu className="w-3.5 h-3.5 text-[#00D4DA] shrink-0" />
                  <span>GPU 显存状态</span>
                </div>
                <div className="text-[10px] text-zinc-400 font-mono">
                  {vram && vram.total_mb > 0
                    ? `已用 ${vram.allocated_mb.toFixed(0)} / ${vram.total_mb.toFixed(0)} MB${vram.active_slot ? ` (${vram.active_slot})` : ' (空闲)'}`
                    : 'CPU / 未检测到 CUDA 占用'}
                </div>
              </div>
              <button
                onClick={handleUnloadVram}
                className="px-2.5 py-1 rounded bg-[#22252F] hover:bg-[#2C3140] border border-[#343A4A] text-zinc-200 text-[10px] shrink-0 flex items-center gap-1"
                title="立刻卸载常驻显存的 AI 模型，腾出完整 GPU 显存给 NVENC 导出"
              >
                <Zap className="w-3 h-3 text-amber-300" />
                <span>释放显存</span>
              </button>
            </div>
          </div>

          {/* Active Model Download Progress */}
          {activeModelTasks.filter((t) => t.status === 'running' || t.status === 'queued').map((t) => (
            <div key={t.id} className="bg-cyan-950/30 border border-cyan-500/40 rounded-lg p-2.5 space-y-1">
              <div className="flex justify-between text-[11px] text-cyan-200">
                <span className="truncate font-medium">{t.title}</span>
                <span className="font-mono shrink-0">{Math.round(t.progress)}%</span>
              </div>
              <div className="h-1.5 bg-[#0F1319] rounded overflow-hidden">
                <div className="h-full bg-[#00D4DA] transition-all" style={{ width: `${Math.min(100, t.progress)}%` }} />
              </div>
              <div className="text-[10px] text-zinc-400 truncate">{t.message}</div>
            </div>
          ))}

          {/* Full 11-Model Local Offline AI Hub */}
          <div className="bg-[#121318] border border-[#2A2E38] rounded-lg p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-zinc-100 text-xs">
                本地离线模型权重管理 ({modelItems.filter((m) => m.ready).length}/{modelItems.length} 已就绪)
              </span>
              <span className="text-[10px] text-zinc-500">预下载后断网也能全功能使用</span>
            </div>
            <div className="divide-y divide-[#1E212B] max-h-56 overflow-y-auto pr-1">
              {modelItems.map((m) => {
                const isBusy = busyModel === m.key
                const canDelete = m.ready && m.deletable !== false && m.key !== 'windows_tts'
                return (
                  <div key={m.key} className="py-1.5 flex items-center justify-between gap-2 text-[11px]">
                    <div className="flex items-center gap-2 min-w-0">
                      <CheckCircle2 className={`w-3.5 h-3.5 shrink-0 ${m.ready ? 'text-emerald-400' : 'text-zinc-600'}`} />
                      <span className="px-1.5 py-0.5 rounded bg-[#1E222D] text-[9px] text-zinc-400 shrink-0">
                        {m.category}
                      </span>
                      <span className="text-zinc-200 truncate">{m.name}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-mono text-[10px] text-zinc-400">
                        {m.ready
                          ? m.size_mb > 0
                            ? `${m.size_mb.toFixed(0)} MB`
                            : '系统内置'
                          : `约 ${m.est_mb} MB`}
                      </span>
                      {m.ready ? (
                        canDelete ? (
                          <button
                            disabled={isBusy}
                            onClick={() => handleDeleteModel(m.key, m.name)}
                            className="px-1.5 py-0.5 rounded bg-red-500/15 hover:bg-red-500/25 border border-red-500/35 text-red-300 text-[10px]"
                            title="删除本地缓存权重"
                          >
                            删除
                          </button>
                        ) : (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px]">
                            就绪
                          </span>
                        )
                      ) : (
                        <button
                          disabled={isBusy || Boolean(offline?.strict_offline)}
                          onClick={() => handleDownloadModel(m.key, m.name)}
                          className="px-2 py-0.5 rounded bg-[#00D4DA]/15 hover:bg-[#00D4DA]/25 border border-[#00D4DA]/45 text-[#00D4DA] disabled:opacity-40 text-[10px] flex items-center gap-1"
                        >
                          <Download className="w-2.5 h-2.5" />
                          <span>下载</span>
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          {cache && <ProjectCachePanel key={project?.id || 'none'} cache={cache} onChange={setCache} />}
        </div>
      </div>
    </div>
  )
}
