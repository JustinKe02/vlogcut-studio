import './ExportModal.css'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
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
import type { TaskInfo } from '../types'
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
import { getTimelineDuration, mapSubtitlesToTimeline } from '../utils/timeline'
import { ExportRange, durationLabel } from './ExportRange'
import { ExportFooter } from './ExportFooter'
import { DeliveryPanel } from './DeliveryPanel'
import { FORMATS, closestRate, defaultDelivery, deliverySettings, validateDelivery, videoFormat,
  type DeliverySettings, type ExportOptions } from '../utils/exportSettings'

function fileSize(bytes: number) {
  return bytes >= 1e9 ? (bytes/1e9).toFixed(2)+' GB' : Math.max(.01, bytes/1e6).toFixed(2)+' MB'
}

function FileReport({ data }: { data: unknown }) {
  if (!data || typeof data !== 'object') return null
  const v = data as Record<string, string | number | null>
  return <span className="block text-teal-200 text-[11px] break-words">
    已读取成片　{[v.resolution, v.fps && v.fps+' fps', v.video, v.encoder && (String(v.encoder).endsWith('_nvenc')?'NVENC':'CPU'), v.pixel_format, v.video_kbps && v.video_kbps+' kbps', v.audio,
      v.audio_sample_rate && v.audio_sample_rate+' Hz', v.audio_kbps && v.audio_kbps+' kbps', v.duration+' 秒',
      fileSize(Number(v.size_bytes))].filter(Boolean).join(' · ')}
  </span>
}

export const ExportModal: React.FC = () => {
  const project = useEditorStore((s) => s.project)
  const systemInfo = useEditorStore((s) => s.systemInfo)
  const tasks = useEditorStore((s) => s.tasks)
  const timelineIn = useEditorStore(s => s.exportSelection?.start ?? s.timelineIn)
  const timelineOut = useEditorStore(s => s.exportSelection?.end ?? s.timelineOut)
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
  const [delivery, setDelivery] = useState(defaultDelivery)
  const patchDelivery = (patch: Partial<DeliverySettings>) => setDelivery(s => deliverySettings(s, patch))
  const exportFormat = delivery.export_format
  const isVideo = videoFormat(exportFormat)
  const visual = isVideo || exportFormat === 'gif'
  const [exportIoOnly, setExportIoOnly] = useState(false)
  const exportSelection = useEditorStore(s => s.exportSelection)
  const [burnSubtitles, setBurnSubtitles] = useState(true)
  const [exportSrt, setExportSrt] = useState(true)
  const [batchOpen, setBatchOpen] = useState(false)
  const [excluded, setExcluded] = useState<string[]>([])
  const [batchCheck, setBatchCheck] = useState<{
    project: typeof project
    options: ExportOptions
    rows: Awaited<ReturnType<typeof api.preflightSequences>>
  } | null>(null)
  const [batchError, setBatchError] = useState('')

  const dialog = useRef<HTMLDialogElement>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [lastJob, setLastJob] = useState<{ id: string; summary: string } | null>(null)

  useLayoutEffect(() => {
    const el = dialog.current
    if (!exportModalOpen || !el) return
    const opener = document.activeElement
    el.showModal()
    return () => {
      el.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll:true })
    }
  }, [exportModalOpen, project?.id])

  useLayoutEffect(() => {
    if (exportModalOpen && project) {
      setTab(exportModalTab || 'mp4')
      setDraftName(project.name)
      setMp4Name(project.name)
      patchDelivery({ fps:closestRate(project.fps) })
      setExportIoOnly(!!exportSelection)
      setBatchOpen(false)
      setExcluded([])
      setSubmitError('')
    }
  }, [exportModalOpen, exportModalTab, project?.id, exportSelection])

  useEffect(() => {
    const dir = systemInfo?.jianying_draft_dir
    if (dir && exportModalOpen) setDraftDir(current => current || dir)
  }, [exportModalOpen, systemInfo?.jianying_draft_dir])

  const [preflight, setPreflight] = useState<{
    project: typeof project
    options: ExportOptions
    report: Awaited<ReturnType<typeof api.preflight>>
  } | null>(null)
  const [checkError, setCheckError] = useState('')
  const selection = timelineIn !== null && timelineOut !== null && timelineOut > timelineIn
    ? { start:timelineIn, end:timelineOut } : null
  const partial = Boolean(exportIoOnly && selection)
  const timelineLength = React.useMemo(() => exportModalOpen && project && tab === 'mp4'
    ? getTimelineDuration(project.clips, project) : 0, [exportModalOpen, project, tab])
  const options = React.useMemo<ExportOptions>(() => ({
    ...delivery, filename:mp4Name || project?.name, output_dir:outputDir.trim() || null,
    use_hw_accel:isVideo && delivery.use_hw_accel,
    burn_subtitles:visual && burnSubtitles, export_srt:exportSrt,
    range_start:partial ? timelineIn : null,
    range_end:partial ? timelineOut : null,
  }), [delivery, mp4Name, project?.name, outputDir, isVideo, visual, burnSubtitles, exportSrt,
    partial, timelineIn, timelineOut])
  const check = preflight?.options === options && preflight.project === project ? preflight.report : null
  // Keep a subset selected when the user collapses the list or changes encoding.
  const customBatch = batchOpen || excluded.length > 0
  const checkVersions = exportModalOpen && tab === 'mp4' && !partial && customBatch
  useEffect(() => {
    setBatchCheck(null)
    setBatchError('')
    if (!project || !checkVersions || validateDelivery(options)) return
    let current = true
    const timer = window.setTimeout(() => {
      api.preflightSequences(project, options)
        .then(rows => { if (current) setBatchCheck({project, options, rows}) })
        .catch(e => { if (current) setBatchError(String(e)) })
    }, 250)
    return () => { current = false; window.clearTimeout(timer) }
  }, [project, checkVersions, options])

  useEffect(() => {
    setPreflight(null)
    if (!exportModalOpen || !project || tab !== 'mp4') return
    let current = true
    const error = validateDelivery(options)
    setCheckError(error)
    if (error) return
    const timer = window.setTimeout(() => {
      api.preflight(project, options).then(result => { if (current) setPreflight({ project, options, report:result }) })
        .catch(e => { if (current) setCheckError(String(e)) })
    }, 250)
    return () => { current = false; window.clearTimeout(timer) }
  }, [exportModalOpen, project, tab, options])

  const subtitleCount = React.useMemo(() => exportModalOpen && project && tab === 'mp4'
    ? mapSubtitlesToTimeline(project).filter(s => s.text).length : 0, [exportModalOpen, project, tab])
  if (!exportModalOpen || !project) return null

  const saveBeforeExport = async () => {
    await flushPendingSave()
    const state = useEditorStore.getState()
    if (state.saveStatus !== 'saved' || state.project !== project) throw new Error('工程未保存或已更改，请重试')
  }

  const taskKind = tab === 'jianying' ? 'export_jianying' : 'export_mp4'
  const activeTask = tasks.find(t => t.kind === taskKind && (!t.project_id || t.project_id === project.id))
  const activeRange = partial ? selection : null
  // The preflight accounts for muted/hidden tracks and may trim an overlong out-point.
  const duration = check?.duration ?? (activeRange ? activeRange.end - activeRange.start : timelineLength)
  const fullLength = activeRange ? timelineLength : duration
  const actualSelection = activeRange && check && !check.errors.length && duration < activeRange.end - activeRange.start - 0.0005
    ? { start:activeRange.start, end:activeRange.start + duration } : selection
  const rangeLabel = partial ? (exportSelection ? '所选片段' : '仅选区') : '整条时间线'
  const action = partial ? (exportSelection ? '导出所选片段' : '导出选区') :
    isVideo ? '导出完整视频' : '导出 ' + exportFormat.toUpperCase()
  const formatInfo = [exportFormat.toUpperCase(), ...(isVideo ? [
    delivery.resolution === 'original' ? '原始尺寸' : delivery.resolution.toUpperCase(),
    delivery.fps + ' fps',
  ] : exportFormat === 'gif' ? ['15 fps'] : [delivery.audio_sample_rate/1000 + ' kHz'])].join('　')
  const canExport = !submitting && Boolean(check && !check.errors.length)
  const summary = tab === 'jianying' ? '剪映草稿 · ' + (project.active_sequence_name || '当前序列') :
    rangeLabel + ' · ' + durationLabel(duration) + ' · ' + exportFormat.toUpperCase()
  const sequences = project.sequences || []
  const rows = batchCheck?.project === project && batchCheck.options === options ? batchCheck.rows : null
  const selected = rows?.filter(row => !excluded.includes(row.id)) ?? []
  const batchIds = customBatch ? selected.map(row => row.id) : sequences.map(s => s.id)
  const batchLabel = (customBatch ? '所选 ' : '全部 ') + batchIds.length + ' 个序列'
  const canBatch = !partial && !submitting && batchIds.length > 0 &&
    (customBatch ? selected.every(row => !row.errors.length) : canExport)
  const bytes = selected.reduce((sum,row) => sum + row.estimated_bytes, 0)
  const scratch = selected.reduce((peak,row) => Math.max(peak,row.temp_bytes), 0)
  const spaceLow = selected.some(row => row.available_bytes != null && row.available_bytes < bytes + 64 * 1024**2)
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

  const submit = async (request: () => Promise<TaskInfo>, jobSummary = summary) => {
    if (submitting) return
    setSubmitting(true)
    setSubmitError('')
    try {
      await saveBeforeExport()
      const task = await request()
      setLastJob({ id:task.id, summary:jobSummary })
      pushTaskUpdate(task)
    } catch (e) {
      setSubmitError('导出失败，' + String(e))
    } finally {
      setSubmitting(false)
    }
  }

  const handleExportJianying = () => submit(() => api.exportJianying(project.id, {
    draft_name: draftName || project.name,
    draft_root_dir: draftDir || undefined,
    log_mode: logMode,
    include_subtitles: jySubs,
    export_srt_copy: true,
    register_in_jianying: registerInJianying,
  }, confirmedRevision(project)))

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

  const handleExportMp4 = () => submit(() => api.exportMp4(project.id, options, confirmedRevision(project)))
  const handleBatchExportSequences = () => {
    if (sequences.length <= 1 || !canBatch) return
    return submit(() => api.exportBatchSequences(project.id, batchIds, options, confirmedRevision(project)),
      batchLabel + ' · ' + exportFormat.toUpperCase())
  }

  const resultWarnings = Array.isArray(activeTask?.result?.warnings)
    ? (activeTask!.result!.warnings as string[])
    : []
  const batchOutputs = Array.isArray(activeTask?.result?.outputs)
    ? (activeTask!.result!.outputs as Array<{ sequence_name?: string; mp4_path?: string; mp4_url?: string }>)
    : []

  return (
    <dialog ref={dialog} aria-labelledby="export-heading" className="vc-export-dialog" data-tab={tab}
      onCancel={e => { e.preventDefault(); setExportModalOpen(false) }}>

        <div className="vc-export-heading">
          <Download size={18} />
          <h2 id="export-heading">导出</h2>
          <span className="truncate" title={project.name}>{project.name}</span>
          <span className="shrink-0">{project.aspect_ratio} · {closestRate(project.fps)} fps</span>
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
            <button key={value} aria-pressed={tab === value} disabled={submitting} onClick={() => { setSubmitError(''); setTab(value) }}>
              <Icon size={16} />{label}
            </button>
          ))}
        </div>
        {tab === 'package' ? <ExportPackagePanel key={project.id} /> : <>
        <div key={tab} className="vc-export-body space-y-3.5">
          {tab === 'jianying' ? (
            <>
              <div>
                <label htmlFor="vc-draft-name" className="block text-[11px] text-zinc-400 mb-1">剪映草稿名称</label>
                <input
                  id="vc-draft-name"
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  className="w-full bg-[#121316] border border-[#2D313B] focus:border-[#00D4DA] rounded-md px-2.5 py-1.5 text-xs text-zinc-100 outline-none"
                />
              </div>

              <div>
                <label htmlFor="vc-draft-dir" className="block text-[11px] text-zinc-400 mb-1">
                  剪映草稿箱根目录（可指定本地文件夹）
                </label>
                <input
                  id="vc-draft-dir"
                  aria-label="剪映草稿箱根目录"
                  value={draftDir}
                  onChange={(e) => setDraftDir(e.target.value)}
                  className="w-full bg-[#121316] border border-[#2D313B] focus:border-[#00D4DA] rounded-md px-2.5 py-1.5 text-[11px] font-mono text-zinc-200 outline-none"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-[11px] text-zinc-400">Log / HDR 相机素材处理方式</label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    aria-pressed={logMode === 'raw_log'}
                    onClick={() => setLogMode('raw_log')}
                    className={`p-2.5 rounded-lg border text-left transition ${
                      logMode === 'raw_log'
                        ? 'bg-[var(--vc-tint)] border-[var(--vc-mint)]'
                        : 'bg-[#121316] border-[#2A2D35]'
                    }`}
                  >
                    <div className="text-xs font-semibold text-zinc-100">极速无损原片（推荐）</div>
                    <div className="text-[10px] text-zinc-400 mt-0.5 leading-relaxed">
                      直接链接原片，可在剪映中重新调色。请保留原素材路径。
                    </div>
                  </button>
                  <button
                    aria-pressed={logMode === 'lut_baked'}
                    onClick={() => setLogMode('lut_baked')}
                    className={`p-2.5 rounded-lg border text-left transition ${
                      logMode === 'lut_baked'
                        ? 'bg-[var(--vc-tint)] border-[var(--vc-mint)]'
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
                  <span>生成封面并尝试将草稿注册到剪映首页</span>
                </label>
              </div>
              <div className="vc-preflight" aria-live="polite" tabIndex={-1} data-draft-check>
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
              <ExportRange duration={fullLength} selection={actualSelection} selected={partial}
                fromClips={Boolean(exportSelection)} description={formatInfo} onChange={setExportIoOnly} />
              <div className="vc-output-fields">
                <label>导出文件名
                  <input aria-label="导出文件名" value={mp4Name} placeholder={project.name}
                    onChange={e => setMp4Name(e.target.value)} />
                </label>
                <div>
                  <label htmlFor="vc-output-dir">输出目录 <span>留空保存在工程的 exports 文件夹</span></label>
                  <div className="flex gap-1.5">
                    <input id="vc-output-dir" aria-label="输出目录" className="flex-1"
                      value={outputDir} onChange={e => setOutputDir(e.target.value)}
                      title={outputDir || (systemInfo?.projects_dir ? `${systemInfo.projects_dir}\\${project.id}\\exports` : undefined)}
                      placeholder={systemInfo?.projects_dir ? `${systemInfo.projects_dir}\\${project.id}\\exports` : '默认工程导出目录'} />
                    {isTauriDesktop() && <button className="vc-btn" onClick={handlePickOutputDir}>
                      <FolderOpen size={15} />选择目录
                    </button>}
                  </div>
                </div>
              </div>
              <div className="vc-formats" role="group" aria-label="导出格式">
                <span>导出格式</span>
                {FORMATS.map(fmt => <button key={fmt} onClick={() => patchDelivery({export_format:fmt})}
                  aria-pressed={exportFormat === fmt}>{fmt.toUpperCase()}</button>)}
              </div>

              <DeliveryPanel value={delivery} patch={patchDelivery} gpuLabel={gpuLabel} projectFps={project.fps}
                wide={project.aspect_ratio === '2.35:1'} />

              <div className="vc-export-subs">
                {visual && (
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
                {visual && burnSubtitles && subtitleCount > 0 &&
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
              </div>
              <div className="vc-preflight" aria-live="polite" tabIndex={-1}>
                <div className="flex flex-wrap justify-between gap-x-2 text-zinc-300">
                  <strong className="flex gap-2 items-center">
                    {checkError || !!check?.errors.length ? <AlertTriangle className="text-rose-300" size={15} />
                      : check?.warnings.length ? <AlertTriangle className="text-amber-300" size={15} />
                      : check ? <CheckCircle2 className="text-[var(--vc-mint)]" size={15} />
                      : <Loader2 className="animate-spin" size={15} />}
                    当前序列预检
                  </strong>
                  {check ? <span>{check.dimensions || check.aspect} · {durationLabel(check.duration)} · 可用 {check.free_gb ?? '—'} GB</span>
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
              {sequences.length > 1 && !partial && (
                <details className="vc-export-versions" open={batchOpen} onToggle={e => setBatchOpen(e.currentTarget.open)}>
                  <summary>选择批量导出的版本
                    <span>{rows ? '已选 '+selected.length+' / '+rows.length : sequences.length+' 个序列'}</span>
                  </summary>
                  {!rows ? <p role="status">{validateDelivery(options) || batchError || '正在逐个检查版本…'}</p> : <>
                    <div className="vc-version-tools">
                      <button onClick={()=>setExcluded([])}>全选</button>
                      <button onClick={()=>setExcluded(rows.map(r=>r.id))}>清空选择</button>
                      <button onClick={()=>setExcluded(rows.filter(r=>r.errors.length).map(r=>r.id))}>仅选可导出</button>
                      <span>按列表顺序逐个导出</span>
                    </div>
                    {rows.map(row => <label key={row.id}>
                      <input type="checkbox" checked={!excluded.includes(row.id)} aria-label={'导出版本 '+row.sequence}
                        onChange={e=>setExcluded(e.target.checked ? excluded.filter(id=>id!==row.id) : [...excluded,row.id])}/>
                      <span className="truncate" title={row.sequence}>{row.sequence}</span>
                      <span>{row.aspect}　{row.dimensions}　{durationLabel(row.duration)}</span>
                      {row.errors.map(error=><small key={error} className="text-rose-300">{error}</small>)}
                      {row.warnings.map(warning=><small key={warning} className="text-amber-300">{warning}</small>)}
                    </label>)}
                    <p aria-live="polite">{selected.length
                      ? '成片合计约 '+fileSize(bytes)+(scratch ? '　工程盘临时空间最高约 '+fileSize(scratch) : '')
                      : '请至少选择一个版本'}
                      {spaceLow && <span className="text-amber-300">　输出盘可用空间偏紧</span>}
                    </p>
                  </>}
                </details>
              )}
            </>
          )}

          {activeTask?.status === 'done' && activeTask.result && (
            <div data-export-result tabIndex={-1} className="vc-export-report">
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
                  {typeof activeTask.result.draft_dir === 'string' && (
                    <button className="vc-primary" onClick={handleLaunchJianying}>
                      <ExternalLink size={14}/>立即启动剪映精剪
                    </button>
                  )}
                </div>
            </div>
          )}
        </div>
        <ExportFooter key={'actions-' + tab} task={activeTask} summary={summary}
          jobSummary={lastJob && activeTask?.id === lastJob.id ? lastJob.summary : undefined}
          action={tab === 'jianying' ? '生成剪映草稿' : action}
          onSubmit={tab === 'jianying' ? handleExportJianying : handleExportMp4}
          submitting={submitting} error={submitError}
          preflightError={tab === 'mp4' ? Boolean(checkError || check?.errors.length) : Boolean(draftError || draftReport?.errors.length)}
          path={typeof activeTask?.result?.draft_dir === 'string' ? activeTask.result.draft_dir :
            typeof activeTask?.result?.mp4_path === 'string' ? activeTask.result.mp4_path : batchOutputs[0]?.mp4_path}
          url={typeof activeTask?.result?.mp4_url === 'string' ? activeTask.result.mp4_url : undefined}
          disabled={tab === 'mp4' ? !canExport : !draftReport || draftReport.errors.length > 0}>
          {tab === 'mp4' && sequences.length > 1 && (
            <button onClick={handleBatchExportSequences} disabled={!canBatch}
              className="vc-btn vc-export-batch"
              title={partial ? '选择整条时间线后，可批量导出完整序列' : '依次渲染'+batchLabel}>
              <Layers size={15} />批量导出{batchLabel}
            </button>
          )}
        </ExportFooter>
        </>}
    </dialog>
  )
}
