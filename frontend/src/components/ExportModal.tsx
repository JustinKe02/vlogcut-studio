import React, { useEffect, useState } from 'react'
import { CheckCircle2, Clapperboard, Download, ExternalLink, Film, FolderOpen, Loader2, X } from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import { isTauriDesktop, launchJianyingApp, resolveApiUrl, revealInExplorer } from '../utils/nativeBridge'

export const ExportModal: React.FC = () => {
  const {
    project,
    systemInfo,
    tasks,
    timelineIn,
    timelineOut,
    exportModalOpen,
    setExportModalOpen,
    pushTaskUpdate,
    showToast,
  } = useEditorStore()

  const [tab, setTab] = useState<'jianying' | 'mp4'>('mp4')

  // Jianying Draft export options
  const [draftName, setDraftName] = useState('')
  const [draftDir, setDraftDir] = useState('')
  const [logMode, setLogMode] = useState<'raw_log' | 'lut_baked'>('raw_log')
  const [jySubs, setJySubs] = useState(true)

  // Direct export options (MP4 / MP3 / WAV / GIF + I/O Range!)
  const [mp4Name, setMp4Name] = useState('')
  const [exportFormat, setExportFormat] = useState<'mp4' | 'mp3' | 'wav' | 'gif'>('mp4')
  const [exportIoOnly, setExportIoOnly] = useState(false)
  const [resolution, setResolution] = useState<'1080p' | '4k' | '720p'>('1080p')
  const [fps, setFps] = useState<24 | 30 | 60>(60)
  const [quality, setQuality] = useState<'high' | 'medium' | 'low'>('high')
  const [bitDepth, setBitDepth] = useState<8 | 10>(8)
  const [burnSubtitles, setBurnSubtitles] = useState(true)
  const [exportSrt, setExportSrt] = useState(true)
  const [useHwAccel, setUseHwAccel] = useState(true)

  const [activeTaskId, setActiveTaskId] = useState<string | null>(null)

  useEffect(() => {
    if (exportModalOpen && project) {
      setDraftName(project.name)
      setMp4Name(project.name)
      if (systemInfo?.jianying_draft_dir && !draftDir) {
        setDraftDir(systemInfo.jianying_draft_dir)
      }
      setActiveTaskId(null)
    }
  }, [exportModalOpen, project, systemInfo, draftDir])

  if (!exportModalOpen || !project) return null

  const activeTask = activeTaskId ? tasks.find((t) => t.id === activeTaskId) ?? null : null

  const handleExportJianying = async () => {
    try {
      const task = await api.exportJianying(project.id, {
        draft_name: draftName || project.name,
        draft_root_dir: draftDir || undefined,
        log_mode: logMode,
        include_subtitles: jySubs,
        export_srt_copy: true,
      })
      pushTaskUpdate(task)
      setActiveTaskId(task.id)
    } catch (e) {
      showToast(`导出剪映草稿失败: ${String(e)}`, 'error')
    }
  }

  const hasIoRange = timelineIn !== null && timelineOut !== null && timelineOut > timelineIn + 0.05

  const handleExportMp4 = async () => {
    try {
      const task = await api.exportMp4(project.id, {
        filename: mp4Name || project.name,
        resolution,
        fps,
        quality,
        bit_depth: bitDepth,
        burn_subtitles: burnSubtitles,
        export_srt: exportSrt,
        use_hw_accel: useHwAccel,
        export_format: exportFormat,
        range_start: exportIoOnly && hasIoRange ? timelineIn : null,
        range_end: exportIoOnly && hasIoRange ? timelineOut : null,
      })
      pushTaskUpdate(task)
      setActiveTaskId(task.id)
    } catch (e) {
      showToast(`导出 ${exportFormat.toUpperCase()} 失败: ${String(e)}`, 'error')
    }
  }

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="w-full max-w-xl bg-[#181A1F] border border-[#2D313B] rounded-xl shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-4 py-3 border-b border-[#262930] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Download className="w-4 h-4 text-[#00D4DA]" />
            <span className="font-semibold text-sm text-white">导出工程</span>
            <span className="text-[11px] px-1.5 py-0.5 rounded bg-[#23262F] text-zinc-400">
              {project.aspect_ratio}
            </span>
          </div>
          <button
            onClick={() => setExportModalOpen(false)}
            className="p-1 rounded hover:bg-[#262A33] text-zinc-400 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tab Selector (Direct Independent MP4 Export First, Jianying Optional) */}
        <div className="p-3 pb-0 flex gap-2">
          <button
            onClick={() => setTab('mp4')}
            className={`flex-1 py-2 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1.5 transition ${
              tab === 'mp4'
                ? 'bg-[#00D4DA]/15 border-[#00D4DA] text-[#00D4DA]'
                : 'bg-[#121316] border-[#262930] text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Film className="w-4 h-4" />
            <span>直接导出 MP4 成片 / SRT</span>
          </button>
          <button
            onClick={() => setTab('jianying')}
            className={`flex-1 py-2 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1.5 transition ${
              tab === 'jianying'
                ? 'bg-[#00D4DA]/15 border-[#00D4DA] text-[#00D4DA]'
                : 'bg-[#121316] border-[#262930] text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Clapperboard className="w-4 h-4" />
            <span>导出剪映草稿（辅助路径）</span>
          </button>
        </div>

        {/* Body */}
        <div className="p-4 space-y-3.5">
          {tab === 'jianying' ? (
            <>
              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">剪映草稿名称</label>
                <input
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  className="w-full bg-[#121316] border border-[#2D313B] focus:border-[#00D4DA] rounded-md px-2.5 py-1.5 text-xs text-zinc-100 outline-none"
                />
              </div>

              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">
                  剪映草稿箱根目录（已自动检测本机剪映路径）
                </label>
                <input
                  value={draftDir}
                  onChange={(e) => setDraftDir(e.target.value)}
                  className="w-full bg-[#121316] border border-[#2D313B] focus:border-[#00D4DA] rounded-md px-2.5 py-1.5 text-[11px] font-mono text-zinc-200 outline-none"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-[11px] text-zinc-400">Action 5 Pro / 手机 Log 素材处理方式</label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    onClick={() => setLogMode('raw_log')}
                    className={`p-2.5 rounded-lg border text-left transition ${
                      logMode === 'raw_log'
                        ? 'bg-[#00D4DA]/15 border-[#00D4DA]'
                        : 'bg-[#121316] border-[#2A2D35]'
                    }`}
                  >
                    <div className="text-xs font-semibold text-zinc-100">极速无损原片（推荐）</div>
                    <div className="text-[10px] text-zinc-400 mt-0.5 leading-relaxed">
                      秒导出、零重编码，直接链接 10-bit Log 原片，进剪映后可自由套 LUT 精调色
                    </div>
                  </button>
                  <button
                    onClick={() => setLogMode('lut_baked')}
                    className={`p-2.5 rounded-lg border text-left transition ${
                      logMode === 'lut_baked'
                        ? 'bg-[#00D4DA]/15 border-[#00D4DA]'
                        : 'bg-[#121316] border-[#2A2D35]'
                    }`}
                  >
                    <div className="text-xs font-semibold text-zinc-100">10-bit 色彩预还原</div>
                    <div className="text-[10px] text-zinc-400 mt-0.5 leading-relaxed">
                      仅将保留片段用 10-bit LUT 渲染成 Rec.709，进剪映画面直接正常色彩
                    </div>
                  </button>
                </div>
              </div>

              <div className="bg-[#121316] border border-[#262930] rounded-lg p-2.5 text-[11px] text-zinc-400 space-y-1">
                <div className="text-zinc-200 font-medium">导出草稿将完整保留：</div>
                <div>• 主轨切点、片段顺序与倍速 + V2 空镜轨</div>
                <div>• <span className="text-cyan-300">A1 纯人声轨</span> 与 <span className="text-amber-300">A2 背景环境音轨</span> 双轨独立导入，进剪映可随时二次微调音量</div>
                <label className="flex items-center gap-2 pt-1 text-zinc-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={jySubs}
                    onChange={(e) => setJySubs(e.target.checked)}
                    className="accent-[#00D4DA]"
                  />
                  <span>同步导入可编辑原生文字字幕轨（并附带 .srt 文件）</span>
                </label>
              </div>
            </>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">导出文件名</label>
                  <input
                    value={mp4Name}
                    onChange={(e) => setMp4Name(e.target.value)}
                    className="w-full bg-[#121316] border border-[#2D313B] focus:border-[#00D4DA] rounded-md px-2.5 py-1.5 text-xs text-zinc-100 outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">导出格式（成片/音频/动图）</label>
                  <div className="grid grid-cols-4 gap-1">
                    {(['mp4', 'mp3', 'wav', 'gif'] as const).map((fmt) => (
                      <button
                        key={fmt}
                        onClick={() => setExportFormat(fmt)}
                        className={`py-1.5 rounded text-[11px] font-mono uppercase border transition ${
                          exportFormat === fmt
                            ? 'bg-[#00D4DA]/20 border-[#00D4DA] text-[#00D4DA] font-semibold'
                            : 'bg-[#121316] border-[#2A2D35] text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        {fmt}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* I/O Range Selection Toggle */}
              <div className="flex items-center justify-between px-2.5 py-1.5 rounded-md bg-[#121316] border border-[#262930] text-[11px]">
                <span className="text-zinc-300">
                  导出范围：{hasIoRange ? `已设 I/O 选区 (${timelineIn!.toFixed(1)}s → ${timelineOut!.toFixed(1)}s)` : '整条时间线（按 I / O 键可设选区）'}
                </span>
                {hasIoRange && (
                  <label className="flex items-center gap-1.5 text-amber-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={exportIoOnly}
                      onChange={(e) => setExportIoOnly(e.target.checked)}
                      className="accent-amber-400"
                    />
                    <span>仅导出 I/O 选区</span>
                  </label>
                )}
              </div>

              {exportFormat === 'mp4' ? (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">分辨率（无水印）</label>
                  <select
                    value={resolution}
                    onChange={(e) => setResolution(e.target.value as '1080p' | '4k' | '720p')}
                    className="w-full bg-[#121316] border border-[#2D313B] rounded-md px-2 py-1.5 text-xs text-zinc-100"
                  >
                    <option value="1080p">1080P 高清（推荐）</option>
                    <option value="4k">4K 超清 (SVIP 免费解锁)</option>
                    <option value="720p">720P 极速预览版</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">帧率（支持 60fps）</label>
                  <select
                    value={fps}
                    onChange={(e) => setFps(parseInt(e.target.value, 10) as 24 | 30 | 60)}
                    className="w-full bg-[#121316] border border-[#2D313B] rounded-md px-2 py-1.5 text-xs text-zinc-100"
                  >
                    <option value={60}>60fps 丝滑高帧 (SVIP 免费)</option>
                    <option value={30}>30fps 标准 Vlog</option>
                    <option value={24}>24fps 电影感</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">色彩位深</label>
                  <select
                    value={bitDepth}
                    onChange={(e) => setBitDepth(parseInt(e.target.value, 10) as 8 | 10)}
                    className="w-full bg-[#121316] border border-[#2D313B] rounded-md px-2 py-1.5 text-xs text-zinc-100"
                  >
                    <option value={8}>8-bit H.264（全平台兼容）</option>
                    <option value={10}>10-bit HEVC（保留 Log 高动态）</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">码率画质档位</label>
                  <select
                    value={quality}
                    onChange={(e) => setQuality(e.target.value as 'high' | 'medium' | 'low')}
                    className="w-full bg-[#121316] border border-[#2D313B] rounded-md px-2 py-1.5 text-xs text-zinc-100"
                  >
                    <option value="high">高码率母版画质 (CQ 17)</option>
                    <option value="medium">标准均衡画质 (CQ 21)</option>
                    <option value="low">轻量小体积 (CQ 26)</option>
                  </select>
                </div>
              </div>
              ) : (
                <div className="bg-[#121316] border border-[#262930] rounded-lg p-2.5 text-[11px] text-zinc-300">
                  {exportFormat === 'mp3'
                    ? '🎵 纯音频 MP3 (320kbps 高音质立体声，含人声/BGM 混音、变声、音量关键帧与响度标准化)'
                    : exportFormat === 'wav'
                      ? '🎼 无损母带 WAV (48kHz 16-bit PCM 立体声，适合播客与后期母带)'
                      : '🖼️ 高清动图 GIF (15fps 640px 自适应调色板，含滤镜、字幕与贴纸)'}
                </div>
              )}

              <div className="space-y-2 text-xs text-zinc-300 pt-1">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={burnSubtitles}
                    onChange={(e) => setBurnSubtitles(e.target.checked)}
                    className="accent-[#00D4DA]"
                  />
                  <span>
                    将当前样式字幕烧录进视频画面（取消勾选可导出「无字幕干净底片」）
                  </span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={exportSrt}
                    onChange={(e) => setExportSrt(e.target.checked)}
                    className="accent-[#00D4DA]"
                  />
                  <span>同时输出外挂 .srt 字幕文件</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={useHwAccel}
                    onChange={(e) => setUseHwAccel(e.target.checked)}
                    className="accent-[#00D4DA]"
                  />
                  <span>使用 RTX 4060 NVENC 硬件加速编码</span>
                </label>
              </div>
            </>
          )}

          {/* Task Live Progress / Success Box */}
          {activeTask && (
            <div className="bg-[#121316] border border-[#2D313B] rounded-lg p-3 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="flex items-center gap-1.5 font-medium text-zinc-100">
                  {activeTask.status === 'done' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  ) : activeTask.status === 'running' || activeTask.status === 'queued' ? (
                    <Loader2 className="w-4 h-4 animate-spin text-[#00D4DA]" />
                  ) : null}
                  {activeTask.message || activeTask.title}
                </span>
                <span className="font-mono text-[#00D4DA]">{Math.round(activeTask.progress)}%</span>
              </div>
              <div className="h-1.5 bg-[#23262F] rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all ${
                    activeTask.status === 'error'
                      ? 'bg-red-500'
                      : activeTask.status === 'done'
                        ? 'bg-emerald-400'
                        : 'bg-[#00D4DA]'
                  }`}
                  style={{ width: `${Math.max(4, activeTask.progress)}%` }}
                />
              </div>

              {activeTask.status === 'done' && activeTask.result && (
                <div className="text-[11px] text-emerald-300 space-y-1.5 pt-1">
                  {typeof activeTask.result.draft_dir === 'string' && (
                    <div className="font-mono break-all text-zinc-300">
                      草稿位置: {activeTask.result.draft_dir}
                    </div>
                  )}
                  {typeof activeTask.result.mp4_path === 'string' && (
                    <div className="font-mono break-all text-zinc-300">
                      输出文件: {activeTask.result.mp4_path}
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2 pt-1">
                    {isTauriDesktop() && typeof activeTask.result.draft_dir === 'string' && (
                      <>
                        <button
                          onClick={async () => {
                            try {
                              const msg = await launchJianyingApp()
                              showToast(msg, 'success')
                            } catch (e) {
                              showToast(String(e), 'error')
                            }
                          }}
                          className="px-2.5 py-1 rounded bg-[#00D4DA] text-[#090B0E] font-semibold flex items-center gap-1 hover:bg-[#22E5EA]"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>立即打开剪映查看草稿</span>
                        </button>
                        <button
                          onClick={() => revealInExplorer(String(activeTask.result?.draft_dir || ''))}
                          className="px-2.5 py-1 rounded bg-[#232732] border border-[#363B4A] text-zinc-200 flex items-center gap-1 hover:bg-[#2D3240]"
                        >
                          <FolderOpen className="w-3 h-3" />
                          <span>打开草稿目录</span>
                        </button>
                      </>
                    )}
                    {isTauriDesktop() && typeof activeTask.result.mp4_path === 'string' && (
                      <button
                        onClick={() => revealInExplorer(String(activeTask.result?.mp4_path || ''))}
                        className="px-2.5 py-1 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 flex items-center gap-1 hover:bg-emerald-500/30"
                      >
                        <FolderOpen className="w-3 h-3" />
                        <span>在资源管理器中定位成片</span>
                      </button>
                    )}
                    {!isTauriDesktop() && typeof activeTask.result.mp4_url === 'string' && (
                      <a
                        href={resolveApiUrl(activeTask.result.mp4_url)}
                        download
                        className="inline-block px-2.5 py-1 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 hover:bg-emerald-500/30"
                      >
                        下载成片 MP4
                      </a>
                    )}
                  </div>
                </div>
              )}

              {activeTask.status === 'error' && (
                <div className="text-[11px] text-red-400 whitespace-pre-wrap max-h-28 overflow-y-auto">
                  {activeTask.error}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-3 border-t border-[#262930] bg-[#141519] flex items-center justify-end gap-2">
          {(activeTask?.status === 'running' || activeTask?.status === 'queued') && (
            <button
              onClick={async () => {
                try {
                  const res = await api.cancelTask(activeTask.id)
                  pushTaskUpdate(res)
                  showToast('已取消导出任务（工程草稿不受影响）', 'info')
                } catch (e) {
                  showToast(`取消失败: ${String(e)}`, 'error')
                }
              }}
              className="px-3 py-1.5 rounded-md bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 text-xs font-medium transition"
            >
              取消导出
            </button>
          )}
          <button
            onClick={() => setExportModalOpen(false)}
            className="px-3 py-1.5 rounded-md text-xs text-zinc-400 hover:text-white"
          >
            关闭
          </button>
          <button
            onClick={tab === 'jianying' ? handleExportJianying : handleExportMp4}
            disabled={activeTask?.status === 'running' || activeTask?.status === 'queued'}
            className="px-4 py-1.5 rounded-md bg-[#00D4DA] hover:bg-[#22E5EA] disabled:opacity-50 text-[#090B0E] font-semibold text-xs transition"
          >
            {tab === 'jianying' ? '立即生成剪映草稿' : '开始渲染导出 MP4'}
          </button>
        </div>
      </div>
    </div>
  )
}
