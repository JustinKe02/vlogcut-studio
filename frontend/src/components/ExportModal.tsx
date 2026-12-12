import './ExportModal.css'
import React, { useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Clapperboard,
  Download,
  ExternalLink,
  Film,
  FolderOpen,
  Layers,
  Loader2,
  Package,
  X,
} from 'lucide-react'
import { api } from '../api/client'
import { confirmedRevision, useEditorStore } from '../store/editorStore'
import {
  isTauriDesktop,
  launchJianyingApp,
  pickNativeFiles,
  resolveApiUrl,
  revealInExplorer,
} from '../utils/nativeBridge'
import { ExportPackagePanel } from './ExportPackage/ExportPackagePanel'
import { LoudnessReport } from './SoundTools'
import { mapSubtitlesToTimeline } from '../utils/timeline'

function clampExportFps(raw?: number): 24 | 30 | 60 {
  if (!raw) return 60
  if (raw <= 25) return 24
  if (raw <= 40) return 30
  return 60
}

function fileSize(bytes: number) {
  return bytes >= 1e9 ? (bytes/1e9).toFixed(2)+' GB' : Math.max(.01, bytes/1e6).toFixed(2)+' MB'
}

function FileReport({ data }: { data: unknown }) {
  if (!data || typeof data !== 'object') return null
  const v = data as Record<string, string | number | null>
  return <span className="block text-teal-200 text-[11px] break-words">
    已读取成片　{[v.resolution, v.fps && v.fps+' fps', v.video, v.pixel_format, v.audio, v.duration+' 秒',
      fileSize(Number(v.size_bytes))].filter(Boolean).join(' · ')}
  </span>
}

export const ExportModal: React.FC = () => {
  const project = useEditorStore((s) => s.project)
  const systemInfo = useEditorStore((s) => s.systemInfo)
  const tasks = useEditorStore((s) => s.tasks)
  const timelineIn = useEditorStore((s) => s.timelineIn)
  const timelineOut = useEditorStore((s) => s.timelineOut)
  const exportModalOpen = useEditorStore((s) => s.exportModalOpen)
  const exportModalTab = useEditorStore((s) => s.exportModalTab)
  const setExportModalOpen = useEditorStore((s) => s.setExportModalOpen)
  const flushPendingSave = useEditorStore((s) => s.flushPendingSave)
  const pushTaskUpdate = useEditorStore((s) => s.pushTaskUpdate)
  const showToast = useEditorStore((s) => s.showToast)

  const [tab, setTab] = useState<'jianying' | 'mp4' | 'package'>(exportModalTab || 'mp4')

  // Jianying Draft export options
  const [draftName, setDraftName] = useState('')
  const [draftDir, setDraftDir] = useState('')
  const [logMode, setLogMode] = useState<'raw_log' | 'lut_baked'>('raw_log')
  const [jySubs, setJySubs] = useState(true)
  const [registerInJianying, setRegisterInJianying] = useState(true)
  const [draftReport, setDraftReport] = useState<Awaited<ReturnType<typeof api.checkJianying>> | null>(null)
  const [draftError, setDraftError] = useState('')
  const [retryCheck, setRetryCheck] = useState(0)
  useEffect(() => {
    setDraftReport(null)
    setDraftError('')
    if (!exportModalOpen || !project || tab !== 'jianying') return
    let current = true
    const timer = window.setTimeout(() => {
      api.checkJianying(project, logMode, jySubs)
        .then(report => { if (current) setDraftReport(report) })
        .catch(error => { if (current) setDraftError(error instanceof Error ? error.message : '检查失败') })
    }, 160)
    return () => { current = false; window.clearTimeout(timer) }
  }, [exportModalOpen, project, tab, logMode, jySubs, retryCheck])

  // Direct export options (MP4 / MP3 / WAV / GIF + I/O Range + Codec/Audio/OutputDir)
  const [mp4Name, setMp4Name] = useState('')
  const [outputDir, setOutputDir] = useState('')
  const [exportFormat, setExportFormat] = useState<'mp4' | 'mp3' | 'wav' | 'gif'>('mp4')
  const [exportIoOnly, setExportIoOnly] = useState(false)
  const [resolution, setResolution] = useState<'1080p' | '4k' | '720p'>('1080p')
  const [fps, setFps] = useState<24 | 30 | 60>(60)
  const [quality, setQuality] = useState<'high' | 'medium' | 'low'>('high')
  const [bitDepth, setBitDepth] = useState<8 | 10>(8)
  const [codec, setCodec] = useState<'auto' | 'h264' | 'hevc' | 'prores'>('auto')
  const [audioBitrate, setAudioBitrate] = useState<'128k' | '192k' | '256k' | '320k'>('256k')
  const [burnSubtitles, setBurnSubtitles] = useState(true)
  const [exportSrt, setExportSrt] = useState(true)
  const [useHwAccel, setUseHwAccel] = useState(true)

  const [activeTaskId, setActiveTaskId] = useState<string | null>(null)

  useEffect(() => {
    if (exportModalOpen && project) {
      setTab(exportModalTab || 'mp4')
      setDraftName(project.name)
      setMp4Name(project.name)
      setFps(clampExportFps(project.fps))
      if (systemInfo?.jianying_draft_dir && !draftDir) {
        setDraftDir(systemInfo.jianying_draft_dir)
      }
      setActiveTaskId(null)
    }
  }, [exportModalOpen, exportModalTab, project?.id, systemInfo?.jianying_draft_dir])

  const [check, setCheck] = useState<Awaited<ReturnType<typeof api.preflight>> | null>(null)
  const [checkError, setCheckError] = useState('')
  const hasIoRange = timelineIn !== null && timelineOut !== null && timelineOut > timelineIn
  useEffect(() => {
    if (!exportModalOpen || !project || tab !== 'mp4') return
    let current = true
    setCheck(null)
    setCheckError('')
    const timer = window.setTimeout(() => {
      api.preflight(project, {
        filename: mp4Name || project.name, output_dir: outputDir || null, export_format: exportFormat,
        resolution, fps, quality, audio_bitrate: audioBitrate, codec, bit_depth: codec === 'prores' ? 10 : bitDepth, export_srt: exportSrt, burn_subtitles: burnSubtitles,
        range_start: exportIoOnly && hasIoRange ? timelineIn : null,
        range_end: exportIoOnly && hasIoRange ? timelineOut : null,
      }).then(result => { if (current) setCheck(result) })
        .catch(e => { if (current) setCheckError(String(e)) })
    }, 250)
    return () => { current = false; window.clearTimeout(timer) }
  }, [exportModalOpen, project, tab, mp4Name, outputDir, exportFormat, codec, bitDepth,
    resolution, fps, quality, audioBitrate, exportSrt, burnSubtitles, exportIoOnly, hasIoRange, timelineIn, timelineOut])

  const subtitleCount = React.useMemo(() => exportModalOpen && project && tab === 'mp4'
    ? mapSubtitlesToTimeline(project).filter(s => s.text).length : 0, [exportModalOpen, project, tab])
  if (!exportModalOpen || !project) return null

  const saveBeforeExport = async () => {
    await flushPendingSave()
    const state = useEditorStore.getState()
    if (state.saveStatus !== 'saved' || state.project !== project) throw new Error('工程未保存或已更改，请重试')
  }

  const activeTask = activeTaskId ? tasks.find((t) => t.id === activeTaskId) ?? null : null
  const isTaskBusy = activeTask?.status === 'running' || activeTask?.status === 'queued'
  const sequences = project.sequences || []
  const gpuLabel = systemInfo?.gpu_name || 'GPU'

  const handlePickOutputDir = async () => {
    const picked = await pickNativeFiles({
      title: '选择成片导出目录',
      directory: true,
      multiple: false,
    })
    if (picked && picked[0]) {
      setOutputDir(picked[0])
    }
  }

  const handleExportJianying = async () => {
    try {
      await saveBeforeExport()
      const task = await api.exportJianying(project.id, {
        draft_name: draftName || project.name,
        draft_root_dir: draftDir || undefined,
        log_mode: logMode,
        include_subtitles: jySubs,
        export_srt_copy: true,
        register_in_jianying: registerInJianying,
      }, confirmedRevision(project))
      pushTaskUpdate(task)
      setActiveTaskId(task.id)
    } catch (e) {
      showToast(`导出剪映草稿失败: ${String(e)}`, 'error')
    }
  }

  const handleLaunchJianying = async () => {
    try {
      const res = await api.launchJianying()
      showToast(res.message || '已启动剪映专业版', 'success')
    } catch (e) {
      if (isTauriDesktop()) {
        try {
          const msg = await launchJianyingApp()
          showToast(msg, 'success')
          return
        } catch {
          // fall through
        }
      }
      showToast(`启动剪映失败: ${String(e)}`, 'error')
    }
  }

  const handleExportMp4 = async () => {
    try {
      await saveBeforeExport()
      const task = await api.exportMp4(project.id, {
        filename: mp4Name || project.name,
        output_dir: outputDir.trim() || null,
        resolution,
        fps,
        quality,
        bit_depth: codec === 'prores' ? 10 : bitDepth,
        codec,
        audio_bitrate: audioBitrate,
        burn_subtitles: exportFormat === 'mp4' || exportFormat === 'gif' ? burnSubtitles : false,
        export_srt: exportSrt,
        use_hw_accel: exportFormat === 'mp4' ? useHwAccel : false,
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

  const handleBatchExportSequences = async () => {
    if (sequences.length <= 1) return
    try {
      await saveBeforeExport()
      const task = await api.exportBatchSequences(
        project.id,
        sequences.map((s) => s.id),
        {
          filename: mp4Name || project.name,
          output_dir: outputDir.trim() || null,
          resolution,
          fps,
          quality,
          bit_depth: codec === 'prores' ? 10 : bitDepth,
          codec,
          audio_bitrate: audioBitrate,
          burn_subtitles: exportFormat === 'mp4' || exportFormat === 'gif' ? burnSubtitles : false,
          export_srt: exportSrt,
          use_hw_accel: exportFormat === 'mp4' ? useHwAccel : false,
          export_format: exportFormat,
        },
      )
      pushTaskUpdate(task)
      setActiveTaskId(task.id)
      showToast(`已启动全部 ${sequences.length} 个序列批量导出队列`, 'info')
    } catch (e) {
      showToast(`批量导出序列失败: ${String(e)}`, 'error')
    }
  }

  const resultWarnings = Array.isArray(activeTask?.result?.warnings)
    ? (activeTask!.result!.warnings as string[])
    : []
  const batchOutputs = Array.isArray(activeTask?.result?.outputs)
    ? (activeTask!.result!.outputs as Array<{ sequence_name?: string; mp4_path?: string; mp4_url?: string }>)
    : []

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="export-heading" className="vc-export-dialog" data-tab={tab}>
        <div className="vc-export-heading">
          <Download size={18} />
          <h2 id="export-heading">导出</h2>
          <span className="truncate" title={project.name}>{project.name}</span>
          <span className="shrink-0">{project.aspect_ratio} · {project.fps || 30} fps</span>
          <button className="vc-btn" aria-label="关闭导出窗口" onClick={() => setExportModalOpen(false)}>
            <X size={17} />
          </button>
        </div>
        <div className="vc-export-tabs" role="group" aria-label="导出方式">
          {([
            ['mp4', '导出成片', Film],
            ['jianying', '剪映草稿', Clapperboard],
            ['package', '精选素材包', Package],
          ] as const).map(([value, label, Icon]) => (
            <button key={value} aria-pressed={tab === value} onClick={() => setTab(value)}>
              <Icon size={16} />{label}
            </button>
          ))}
        </div>
        <div key={tab} className="vc-export-body space-y-3.5">
          {tab === 'package' ? (
            <ExportPackagePanel />
          ) : tab === 'jianying' ? (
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
                <label className="block text-[11px] text-zinc-400">Log / HDR 相机素材处理方式</label>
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
                      直接链接原片，可在剪映中重新调色。请保留原素材路径。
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
                      为启用 LUT 的普通视频预渲染色彩。已渲染的参数无法在剪映中拆开调整。
                    </div>
                  </button>
                </div>
              </div>

              <div className="bg-[#121316] border border-[#262930] rounded-lg p-2.5 text-[11px] text-zinc-400 space-y-1">
                <label className="flex items-center gap-2 pt-1 text-zinc-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={jySubs}
                    onChange={(e) => setJySubs(e.target.checked)}
                    className="accent-[#00D4DA]"
                  />
                  <span>同步导入可编辑原生文字字幕轨（并附带 .srt 文件）</span>
                </label>
                <label className="flex items-center gap-2 text-emerald-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={registerInJianying}
                    onChange={(e) => setRegisterInJianying(e.target.checked)}
                    className="accent-emerald-400"
                  />
                  <span>自动注册到剪映草稿首页并生成封面（打开剪映直接可见）</span>
                </label>
              </div>
              <div className="vc-preflight" aria-live="polite" data-draft-check>
                <div className="flex items-center justify-between gap-2">
                  <strong>剪映交接检查 · {project.active_sequence_name || '当前序列'}</strong>
                  <button className="vc-btn" onClick={() => setRetryCheck(n => n + 1)}>重新检查</button>
                </div>
                {draftError ? <div className="text-rose-300 break-words">{draftError}</div> : !draftReport ?
                  <span>正在核对轨道和原片…</span> : <>
                  <div>{draftReport.clip_count} 段画面 · {draftReport.audio_count} 段独立音频 · {draftReport.subtitle_count} 条字幕</div>
                  {draftReport.errors.map(e => <div key={e} className="text-rose-300 break-words">{e}</div>)}
                  {draftReport.warnings.map(w => <div key={w} className="text-amber-300 break-words">{w}</div>)}
                  {!draftReport.errors.length && !draftReport.warnings.length &&
                    <span className="text-teal-300">未发现已知转换限制。导入剪映后请核对切点、转场和画面。</span>}
                </>}
              </div>
            </>
          ) : (
            <>
              <div className="vc-preflight" aria-live="polite">
                <div className="flex flex-wrap justify-between gap-x-2 text-zinc-300">
                  <strong className="flex gap-2 items-center">
                    {checkError || !!check?.errors.length ? <AlertTriangle className="text-rose-300" size={15} />
                      : check?.warnings.length ? <AlertTriangle className="text-amber-300" size={15} />
                      : check ? <CheckCircle2 className="text-[var(--vc-mint)]" size={15} />
                      : <Loader2 className="animate-spin" size={15} />}
                    当前序列预检
                  </strong>
                  {check ? <span>{check.aspect} · {check.duration.toFixed(2)} 秒 · 可用 {check.free_gb ?? '—'} GB</span>
                    : <span>{checkError ? '预检失败' : '正在检查…'}</span>}
                </div>
                {check && <div className="flex flex-wrap gap-x-3">
                  <span>预计成片 {fileSize(check.estimated_bytes)}</span>
                  {check.temp_bytes > 0 && <span>工程盘临时文件约 {fileSize(check.temp_bytes)}</span>}
                  <span>轨道 {check.tracks.join(' · ') || '无'}</span>
                </div>}
                {checkError && <div className="text-rose-300 break-words">{checkError}</div>}
                {check?.errors.map(e => <div key={e} className="text-rose-300 break-words">{e}</div>)}
                {check?.warnings.map(w => <div key={w} className="text-amber-300 break-words">{w}</div>)}
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">导出文件名</label>
                  <input
                    aria-label="导出文件名"
                    value={mp4Name}
                    onChange={(e) => setMp4Name(e.target.value)}
                    className="w-full bg-[#121316] border border-[#2D313B] focus:border-[#00D4DA] rounded-md px-2.5 py-1.5 text-xs text-zinc-100 outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">导出格式</label>
                  <div className="vc-formats grid grid-cols-4 gap-1">
                    {(['mp4', 'mp3', 'wav', 'gif'] as const).map((fmt) => (
                      <button
                        key={fmt}
                        onClick={() => setExportFormat(fmt)}
                        aria-pressed={exportFormat === fmt}
                      >
                        {fmt === 'mp4' && codec === 'prores' ? 'MOV' : fmt}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Custom Output Directory */}
              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">
                  输出目录 <span className="text-[var(--vc-dim)]">· 留空保存在工程的 exports 文件夹</span>
                </label>
                <div className="flex gap-1.5">
                  <input
                    aria-label="输出目录"
                    value={outputDir}
                    onChange={(e) => setOutputDir(e.target.value)}
                    title={outputDir || (systemInfo?.projects_dir ? `${systemInfo.projects_dir}\\${project.id}\\exports` : undefined)}
                    placeholder={
                      systemInfo?.projects_dir
                        ? `${systemInfo.projects_dir}\\${project.id}\\exports`
                        : '默认工程导出目录'
                    }
                    className="flex-1 bg-[#121316] border border-[#2D313B] focus:border-[#00D4DA] rounded-md px-2.5 py-1.5 text-[11px] font-mono text-zinc-200 outline-none"
                  />
                  {isTauriDesktop() && (
                    <button
                      onClick={handlePickOutputDir}
                      className="px-2.5 py-1.5 rounded-md bg-[#23262F] hover:bg-[#2E323D] border border-[#323642] text-zinc-200 text-xs flex items-center gap-1 shrink-0"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                      <span>选择目录</span>
                    </button>
                  )}
                </div>
              </div>

              {/* I/O Range Selection Toggle */}
              <div className="flex items-center justify-between px-2.5 py-1.5 rounded-md bg-[#121316] border border-[#262930] text-[11px]">
                <span className="text-zinc-300">
                  导出范围：
                  {hasIoRange
                    ? `已设 I/O 选区 (${timelineIn!.toFixed(3)}s → ${timelineOut!.toFixed(3)}s)`
                    : '整条时间线（按 I / O 键可设选区）'}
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
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">分辨率（无水印）</label>
                    <select
                      value={resolution}
                      onChange={(e) => setResolution(e.target.value as '1080p' | '4k' | '720p')}
                      className="w-full bg-[#121316] border border-[#2D313B] rounded-md px-2 py-1.5 text-xs text-zinc-100"
                    >
                      <option value="1080p">1080P 高清（推荐）</option>
                      <option value="4k">4K 超清 (2160p)</option>
                      <option value="720p">720P 极速预览版</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">帧率</label>
                    <select
                      value={fps}
                      onChange={(e) => setFps(parseInt(e.target.value, 10) as 24 | 30 | 60)}
                      className="w-full bg-[#121316] border border-[#2D313B] rounded-md px-2 py-1.5 text-xs text-zinc-100"
                    >
                      <option value={60}>60fps 丝滑高帧</option>
                      <option value={30}>30fps 标准 Vlog</option>
                      <option value={24}>24fps 电影感</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">视频编码</label>
                    <select
                      value={codec}
                      onChange={(e) => {
                        const v = e.target.value as 'auto' | 'h264' | 'hevc' | 'prores'
                        setCodec(v)
                        if (v === 'prores') setBitDepth(10)
                      }}
                      className="w-full bg-[#121316] border border-[#2D313B] rounded-md px-2 py-1.5 text-xs text-zinc-100"
                    >
                      <option value="auto">自动（8-bit H.264 / 10-bit HEVC）</option>
                      <option value="h264">H.264 (AVC 全平台通用)</option>
                      <option value="hevc">H.265 (HEVC 高压缩/10-bit)</option>
                      <option value="prores">Apple ProRes 422 HQ (.mov 10-bit 母版)</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">色彩位深</label>
                    <select
                      value={codec === 'prores' ? 10 : bitDepth}
                      disabled={codec === 'prores'}
                      onChange={(e) => setBitDepth(parseInt(e.target.value, 10) as 8 | 10)}
                      className="w-full bg-[#121316] border border-[#2D313B] disabled:opacity-60 rounded-md px-2 py-1.5 text-xs text-zinc-100"
                    >
                      <option value={8}>8-bit Rec.709（全平台兼容）</option>
                      <option value={10}>10-bit 高色深（减少渐变断层）</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">画质与码率</label>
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

                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">音频码率 · AAC</label>
                    <select
                      value={audioBitrate}
                      onChange={(e) =>
                        setAudioBitrate(e.target.value as '128k' | '192k' | '256k' | '320k')
                      }
                      className="w-full bg-[#121316] border border-[#2D313B] rounded-md px-2 py-1.5 text-xs text-zinc-100"
                    >
                      <option value="320k">320 kbps 旗舰音质</option>
                      <option value="256k">256 kbps 高保真（推荐）</option>
                      <option value="192k">192 kbps 标准 Vlog</option>
                      <option value="128k">128 kbps 轻量体积</option>
                    </select>
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="bg-[#121316] border border-[#262930] rounded-lg p-2.5 text-[11px] text-zinc-300">
                    {exportFormat === 'mp3'
                      ? `🎵 纯音频极速导出 MP3 (${audioBitrate} 立体声，跳过视频解码，完整保留人声/BGM 混音、调音台声像、音量关键帧与响度标准化)`
                      : exportFormat === 'wav'
                        ? '🎼 无损母带极速导出 WAV (48kHz 16-bit PCM 立体声，适合播客与后期母带)'
                        : '🖼️ 高清动图 GIF (15fps 640px 自适应调色板，含全链路调色、字幕与贴纸)'}
                  </div>
                  {exportFormat === 'mp3' && (
                    <div>
                      <label className="block text-[11px] text-zinc-400 mb-1">MP3 音频码率</label>
                      <select
                        value={audioBitrate}
                        onChange={(e) =>
                          setAudioBitrate(e.target.value as '128k' | '192k' | '256k' | '320k')
                        }
                        className="w-full bg-[#121316] border border-[#2D313B] rounded-md px-2 py-1.5 text-xs text-zinc-100"
                      >
                        <option value="320k">320 kbps 极高音质</option>
                        <option value="256k">256 kbps 高音质</option>
                        <option value="192k">192 kbps 标准</option>
                        <option value="128k">128 kbps 轻量</option>
                      </select>
                    </div>
                  )}
                </div>
              )}

              <div className="space-y-2 text-xs text-zinc-300 pt-1">
                {(exportFormat === 'mp4' || exportFormat === 'gif') && (
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={burnSubtitles}
                      onChange={(e) => setBurnSubtitles(e.target.checked)}
                      className="accent-[#00D4DA]"
                    />
                    <span>
                      将字幕烧录进画面
                    </span>
                  </label>
                )}
                {(exportFormat === 'mp4' || exportFormat === 'gif') && burnSubtitles && subtitleCount > 0 &&
                (!project.subtitle_style.enabled || project.track_muted?.T || project.subtitle_style.animation === 'karaoke') && (
                  <div className="text-[11px] text-zinc-400 leading-5">
                    {!project.subtitle_style.enabled
                      ? '全局字幕已关闭，本次不会烧录。请先在字幕样式中启用。'
                      : project.track_muted?.T
                        ? '字幕轨已静音，本次不会烧录字幕。'
                        : '卡拉 OK 跟随逐词时间戳。缺少时间戳或改字后无法匹配时，按句长逐字高亮。'}
                  </div>
                )}
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={exportSrt}
                    onChange={(e) => setExportSrt(e.target.checked)}
                    className="accent-[#00D4DA]"
                  />
                  <span>同时输出外挂 .srt 字幕文件</span>
                </label>
                {exportFormat === 'mp4' && codec !== 'prores' && (
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={useHwAccel}
                      onChange={(e) => setUseHwAccel(e.target.checked)}
                      className="accent-[#00D4DA]"
                    />
                    <span>使用 {gpuLabel} NVENC 硬件加速编码</span>
                  </label>
                )}
              </div>
            </>
          )}

          {/* Task Live Progress / Success Box (MP4 / Jianying tabs) */}
          {tab !== 'package' && activeTask && (
            <div className="bg-[#121316] border border-[#2D313B] rounded-lg p-3 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="flex items-center gap-1.5 font-medium text-zinc-100">
                  {activeTask.status === 'done' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  ) : isTaskBusy ? (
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
                  {batchOutputs.length > 0 && (
                    <div className="space-y-1 pt-1">
                      <div className="text-zinc-200 font-medium">
                        已批量导出 {batchOutputs.length} 个序列
                      </div>
                      {batchOutputs.map((out, idx) => (
                        <div
                          key={idx}
                          className="flex items-center justify-between gap-2 bg-[#181B22] rounded px-2 py-1 text-[10px]"
                        >
                          <span className="truncate text-zinc-300">
                            {out.sequence_name || `序列 ${idx + 1}`} · {out.mp4_path}
                            <FileReport data={(out as { verified?: unknown }).verified} />
                          </span>
                          {isTauriDesktop() && out.mp4_path ? (
                            <button
                              onClick={() => revealInExplorer(out.mp4_path!)}
                              className="text-emerald-300 hover:underline shrink-0"
                            >
                              定位
                            </button>
                          ) : out.mp4_url ? (
                            <a
                              href={resolveApiUrl(out.mp4_url)}
                              download
                              className="text-emerald-300 hover:underline shrink-0"
                            >
                              下载
                            </a>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                  <FileReport data={activeTask.result.verified} />
                  <LoudnessReport data={activeTask.result.loudness} />
                  {batchOutputs.map((out, i) => <LoudnessReport key={i} name={out.sequence_name}
                    data={(out as { loudness?: unknown }).loudness} />)}
                  {resultWarnings.length > 0 && (
                    <div className="bg-amber-500/10 border border-amber-500/35 rounded-md p-2 text-[10px] text-amber-200 space-y-1">
                      <div className="flex items-center gap-1 font-semibold">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>导出提示 ({resultWarnings.length})</span>
                      </div>
                      <ul className="list-disc pl-4 space-y-0.5 text-amber-200/90">
                        {resultWarnings.map((w, i) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2 pt-1">
                    {typeof activeTask.result.draft_dir === 'string' && (
                      <>
                        <button
                          onClick={handleLaunchJianying}
                          className="px-2.5 py-1 rounded bg-[#00D4DA] text-[#090B0E] font-semibold flex items-center gap-1 hover:bg-[#22E5EA]"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>立即启动剪映精剪</span>
                        </button>
                        {isTauriDesktop() && (
                          <button
                            onClick={() => revealInExplorer(String(activeTask.result?.draft_dir || ''))}
                            className="px-2.5 py-1 rounded bg-[#232732] border border-[#363B4A] text-zinc-200 flex items-center gap-1 hover:bg-[#2D3240]"
                          >
                            <FolderOpen className="w-3 h-3" />
                            <span>打开草稿目录</span>
                          </button>
                        )}
                      </>
                    )}
                    {isTauriDesktop() && typeof activeTask.result.mp4_path === 'string' && (
                      <button
                        onClick={() => revealInExplorer(String(activeTask.result?.mp4_path || ''))}
                        className="px-2.5 py-1 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 flex items-center gap-1 hover:bg-emerald-500/30"
                      >
                        <FolderOpen className="w-3 h-3" />
                        <span>在资源管理器中定位文件</span>
                      </button>
                    )}
                    {!isTauriDesktop() && typeof activeTask.result.mp4_url === 'string' && (
                      <a
                        href={resolveApiUrl(activeTask.result.mp4_url)}
                        download
                        className="inline-block px-2.5 py-1 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 hover:bg-emerald-500/30"
                      >
                        下载 {exportFormat === 'mp4' && codec === 'prores' ? 'MOV' : exportFormat.toUpperCase()} 文件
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
        <div className="vc-export-footer">
          <div>
            {tab === 'mp4' && sequences.length > 1 && (
              <button
                onClick={handleBatchExportSequences}
                disabled={isTaskBusy || !check || check.errors.length > 0}
                className="px-2.5 py-1.5 rounded-md bg-violet-500/15 hover:bg-violet-500/25 border border-violet-500/40 disabled:opacity-50 text-violet-200 text-xs font-medium flex items-center gap-1.5 transition"
                title="依次渲染并导出当前工程下的全部多序列"
              >
                <Layers className="w-3.5 h-3.5" />
                <span>批量导出全部 {sequences.length} 个序列</span>
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            {isTaskBusy && activeTask && (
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
            {tab !== 'package' && (
              <button
                onClick={tab === 'jianying' ? handleExportJianying : handleExportMp4}
                disabled={isTaskBusy || (tab === 'mp4' ? !check || check.errors.length > 0 :
                  !draftReport || draftReport.errors.length > 0)}
                className="vc-primary"
              >
                {tab === 'jianying'
                  ? '生成剪映草稿'
                  : `导出 ${exportFormat === 'mp4' && codec === 'prores' ? 'MOV' : exportFormat.toUpperCase()}`}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
