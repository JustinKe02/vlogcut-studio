import React, { useEffect, useState } from 'react'
import { CheckCircle2, HardDrive, RefreshCw, ShieldCheck, Trash2, WifiOff, X } from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import type { CacheStats, OfflineModelsStatus } from '../types'

export const CacheAndOfflineModal: React.FC = () => {
  const { cacheModalOpen, setCacheModalOpen, showToast } = useEditorStore()
  const [cache, setCache] = useState<CacheStats | null>(null)
  const [offline, setOffline] = useState<OfflineModelsStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [cleaning, setCleaning] = useState(false)

  const refresh = async () => {
    setLoading(true)
    try {
      const [c, o] = await Promise.all([api.getCacheStats(), api.getOfflineModelsStatus()])
      setCache(c)
      setOffline(o)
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

  if (!cacheModalOpen) return null

  const handleClean = async (targets: Array<'proxies' | 'thumbs' | 'exports'>) => {
    setCleaning(true)
    try {
      const res = await api.cleanCache(targets)
      setCache(res.cache)
      showToast(`已清理 F 盘缓存，释放 ${res.freed_mb.toFixed(1)} MB（原素材与草稿均完整保留）`, 'success')
    } catch (e) {
      showToast(`清理缓存失败: ${String(e)}`, 'error')
    } finally {
      setCleaning(false)
    }
  }

  const offlineRows = offline
    ? [
        { label: '本机 Windows 离线文本配音（瑶瑶/康康/慧慧）', ok: offline.windows_tts_ready, note: '即开即用 · 0 上传' },
        { label: '本地神经拟真语音 (Sherpa-ONNX MeloTTS)', ok: offline.melo_tts_cached, note: offline.melo_tts_cached ? '已缓存至 F 盘' : '首次使用自动下载至 F 盘' },
        { label: '本地语音转文字 (Faster-Whisper CUDA)', ok: offline.whisper_cached, note: offline.whisper_cached ? '已缓存至 F 盘' : '首次识别自动下载至 F 盘' },
        { label: '本地无绿幕人像抠像 (RVM CUDA TorchScript)', ok: offline.rvm_matting_cached, note: offline.rvm_matting_cached ? '已缓存至 F 盘' : '首次抠像自动下载至 F 盘' },
        { label: '本地离线双语翻译 中→英 (opus-mt-zh-en)', ok: offline.translate_zh_en_cached, note: offline.translate_zh_en_cached ? '已缓存至 F 盘' : '首次翻译自动下载至 F 盘' },
      ]
    : []

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="w-full max-w-xl bg-[#181A1F] border border-[#2D313B] rounded-xl shadow-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-[#262930] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <HardDrive className="w-4 h-4 text-[#00D4DA]" />
            <span className="font-semibold text-sm text-white">离线能力状态 & F 盘缓存管理</span>
          </div>
          <div className="flex items-center gap-1.5">
            <button onClick={refresh} className="p-1 rounded hover:bg-[#262A33] text-zinc-400 hover:text-white" title="刷新">
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button onClick={() => setCacheModalOpen(false)} className="p-1 rounded hover:bg-[#262A33] text-zinc-400 hover:text-white">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-4 space-y-4 text-xs">
          {/* Privacy & Offline Readiness */}
          <div className="bg-[#121318] border border-emerald-500/35 rounded-lg p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-emerald-300 flex items-center gap-1.5">
                <WifiOff className="w-3.5 h-3.5" />
                纯本地离线隐私保障（已彻底移除所有云端配音与在线翻译）
              </span>
            </div>
            <div className="space-y-1.5">
              {offlineRows.map((row) => (
                <div key={row.label} className="flex items-center justify-between text-[11px]">
                  <span className="text-zinc-200 flex items-center gap-1.5">
                    <CheckCircle2 className={`w-3.5 h-3.5 ${row.ok ? 'text-emerald-400' : 'text-zinc-600'}`} />
                    {row.label}
                  </span>
                  <span className={row.ok ? 'text-emerald-400 font-medium' : 'text-amber-300/90'}>{row.note}</span>
                </div>
              ))}
            </div>
          </div>

          {/* F-Drive Cache Usage */}
          {cache && (
            <div className="bg-[#121318] border border-[#2A2E38] rounded-lg p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-zinc-100 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-[#00D4DA]" />
                  F 盘缓存占用明细（总计 {cache.total_mb.toFixed(1)} MB）
                </span>
              </div>
              <div className="grid grid-cols-5 gap-1.5 text-center">
                {[
                  { label: '流畅代理', val: cache.proxies_mb },
                  { label: '缩略图', val: cache.thumbs_mb },
                  { label: '音轨/波形', val: cache.audio_mb },
                  { label: '导出成品', val: cache.exports_mb },
                  { label: '本地模型', val: cache.models_mb },
                ].map((c) => (
                  <div key={c.label} className="bg-[#1A1C24] border border-[#282C38] rounded p-2">
                    <div className="text-[10px] text-zinc-400">{c.label}</div>
                    <div className="font-mono text-xs text-zinc-100 font-semibold mt-0.5">{c.val} MB</div>
                  </div>
                ))}
              </div>
              <div className="text-[10px] text-zinc-500 font-mono truncate">
                模型目录：{cache.models_dir}
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  onClick={() => handleClean(['proxies', 'thumbs'])}
                  disabled={cleaning}
                  className="px-2.5 py-1.5 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-200 text-[11px] flex items-center gap-1"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>清理代理与缩略图缓存</span>
                </button>
                <button
                  onClick={() => handleClean(['exports'])}
                  disabled={cleaning}
                  className="px-2.5 py-1.5 rounded bg-[#22252F] hover:bg-[#2B303D] border border-[#343948] text-zinc-200 text-[11px]"
                >
                  清理历史导出文件
                </button>
              </div>
              <div className="text-[10px] text-zinc-500">
                * 清理缓存绝对不会删除你的原始视频素材、工程草稿 (`project.json`) 或已下载的本地 AI 模型。
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
