import React, { useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Clapperboard,
  FileText,
  FolderOpen,
  Package,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import { ExportFooter } from '../ExportFooter'
import { api } from '../../api/client'
import { useEditorStore } from '../../store/editorStore'
import { useInspectionStore } from '../../store/inspectionStore'
import type { ExportCopyMode, SelectionManifest } from '../../types'
import {
  isTauriDesktop,
  pickNativeDirectory,
} from '../../utils/nativeBridge'

function todayStamp(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

const COPY_MODE_OPTIONS: Array<{
  id: ExportCopyMode
  title: string
  badge: string
  desc: string
}> = [
  {
    id: 'stream_copy',
    title: '快速无损精简副本',
    badge: '推荐',
    desc: '按入出点无损流拷贝切片，保留画质且速度极快，适合直接拖入剪映继续精剪',
  },
  {
    id: 'standard_mp4',
    title: '剪映友好标准 MP4',
    badge: '高兼容',
    desc: '统一转码为 H.264 + AAC 标准 MP4，改善可变帧率和特殊编码素材的兼容性',
  },
  {
    id: 'reference_only',
    title: '仅生成清单与缩略图',
    badge: '省空间',
    desc: '不拷贝视频本体，只输出 selection_manifest.json、HTML 报告与缩略图索引',
  },
]

export const ExportPackagePanel: React.FC = () => {
  const project = useEditorStore((s) => s.project)
  const systemInfo = useEditorStore((s) => s.systemInfo)
  const tasks = useEditorStore((s) => s.tasks)
  const flushPendingSave = useEditorStore((s) => s.flushPendingSave)
  const pushTaskUpdate = useEditorStore((s) => s.pushTaskUpdate)
  const showToast = useEditorStore((s) => s.showToast)

  const selection = useInspectionStore((s) => s.selection)
  const refreshSelection = useInspectionStore((s) => s.refreshSelection)

  const [packageName, setPackageName] = useState('')
  const [outputDir, setOutputDir] = useState('')
  const [copyMode, setCopyMode] = useState<ExportCopyMode>('stream_copy')
  const [orderMode, setOrderMode] = useState<'custom' | 'capture_time' | 'score'>('custom')
  const [includeMaybe, setIncludeMaybe] = useState(true)
  const [includePhotos, setIncludePhotos] = useState(true)
  const [exportRetainedAudio, setExportRetainedAudio] = useState(true)
  const [alsoExportJianying, setAlsoExportJianying] = useState(false)
  const [jyDraftName, setJyDraftName] = useState('')
  const [registerInJianying, setRegisterInJianying] = useState(true)

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [syncResult, setSyncResult] = useState<{
    package_dir?: string
    manifest_path?: string
    report_html?: string
    exported_count?: number
    manifest?: SelectionManifest
    jianying_handoff?: Record<string, unknown> | null
  } | null>(null)

  useEffect(() => {
    if (!project) return
    setPackageName(`${project.name || 'Vlog'}_Selection_${todayStamp()}`)
    setJyDraftName(`${project.name || 'Vlog'}_精选初剪`)
    void refreshSelection(project.id, includeMaybe, orderMode)
  }, [project?.id])

  if (!project) return null

  const activeTask = tasks.find(t => t.kind === 'export' && t.project_id === project.id)

  const taskFiles =
    activeTask?.result && typeof activeTask.result.files === 'object' && activeTask.result.files
      ? (activeTask.result.files as Record<string, unknown>)
      : null

  const finalResult =
    syncResult ||
    (activeTask?.status === 'done' && activeTask.result
      ? {
          package_dir:
            typeof activeTask.result.package_dir === 'string'
              ? activeTask.result.package_dir
              : undefined,
          manifest_path:
            typeof activeTask.result.manifest_path === 'string'
              ? activeTask.result.manifest_path
              : typeof taskFiles?.manifest === 'string'
                ? taskFiles.manifest
                : undefined,
          report_html:
            typeof activeTask.result.report_html === 'string'
              ? activeTask.result.report_html
              : typeof taskFiles?.html === 'string'
                ? taskFiles.html
                : undefined,
          exported_count:
            typeof activeTask.result.exported_count === 'number'
              ? activeTask.result.exported_count
              : undefined,
          manifest: activeTask.result.manifest as SelectionManifest | undefined,
          jianying_handoff: (activeTask.result.jianying_handoff ?? null) as Record<
            string,
            unknown
          > | null,
        }
      : null)

  const handlePickDir = async () => {
    const dir = await pickNativeDirectory('选择精选素材包输出目录')
    if (dir) setOutputDir(dir)
  }

  const handleExport = async () => {
    setSubmitting(true)
    setSyncResult(null)
    setError('')
    try {
      if (!await flushPendingSave() || useEditorStore.getState().project?.id !== project.id ||
          useEditorStore.getState().saveStatus !== 'saved')
        throw new Error('当前工程尚未保存或已切换，请确认后再导出')
      const res = await api.exportSelectionPackage(
        project.id,
        {
          output_dir: outputDir.trim() || null,
          package_name: packageName.trim() || null,
          include_maybe: includeMaybe,
          include_photos: includePhotos,
          export_retained_audio: exportRetainedAudio,
          copy_mode: copyMode,
          order_mode: orderMode,
          also_export_jianying_draft: alsoExportJianying,
          jianying_draft_name: alsoExportJianying ? jyDraftName.trim() || null : null,
          jianying_draft_root_dir: alsoExportJianying
            ? systemInfo?.jianying_draft_dir || null
            : null,
          register_in_jianying: alsoExportJianying ? registerInJianying : false,
        },
        false,
      )

      if (res && typeof res.id === 'string' && res.status) {
        pushTaskUpdate(res)
        if (res.status === 'done') {
          showToast('精选素材包已导出完成', 'success')
        } else {
          showToast('已启动精选素材包导出任务', 'info')
        }
      } else {
        setSyncResult({
          package_dir: res.package_dir || res.manifest?.package_dir,
          manifest_path: res.manifest_path || res.files?.manifest,
          report_html: res.report_html || res.files?.html,
          exported_count: res.exported_count ?? res.manifest?.entries?.length,
          manifest: res.manifest,
          jianying_handoff: res.jianying_handoff ?? res.manifest?.jianying_handoff ?? null,
        })
        showToast('精选素材包已导出完成', 'success')
      }
    } catch (e) {
      setError(`导出精选素材包失败，${String(e)}`)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
    <div className="vc-export-body space-y-3.5">
      {/* Selection count overview */}
      <div className="rounded-lg bg-[#121316] border border-[#262A35] px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-2 text-zinc-300">
          <Package className="w-4 h-4 text-[var(--vc-mint)]" />
          <span>
            当前保留 <span className="font-mono font-bold text-emerald-300">{selection?.keep_count ?? 0}</span> ·
            待定 <span className="font-mono font-bold text-amber-300">{selection?.maybe_count ?? 0}</span> ·
            排除 <span className="font-mono text-zinc-400">{selection?.reject_count ?? 0}</span>
          </span>
        </div>
        <span className="text-emerald-300/90 flex items-center gap-1">
          <ShieldCheck className="w-3.5 h-3.5" />
          原始素材永不覆盖
        </span>
      </div>

      {/* Package Name & Output Dir */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div>
          <label htmlFor="vc-package-name" className="block text-[11px] text-zinc-400 mb-1">素材包文件夹名称</label>
          <input
            id="vc-package-name"
            value={packageName}
            onChange={(e) => setPackageName(e.target.value)}
            placeholder="Vlog_Selection_2026-12-06"
            className="w-full bg-[#121316] border border-[#2D313B] focus:border-[var(--vc-mint)] rounded-md px-2.5 py-1.5 text-xs text-zinc-100 outline-none"
          />
        </div>
        <div>
          <label className="block text-[11px] text-zinc-400 mb-1">编号排序方式</label>
          <div className="grid grid-cols-3 gap-1">
            {(
              [
                { id: 'custom', label: '自定义' },
                { id: 'capture_time', label: '拍摄时间' },
                { id: 'score', label: '精彩评分' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                aria-pressed={orderMode === opt.id}
                onClick={() => setOrderMode(opt.id)}
                className={`py-1.5 rounded text-[11px] border transition ${
                  orderMode === opt.id
                    ? 'bg-[var(--vc-tint)] border-[var(--vc-mint)] text-[var(--vc-mint)] font-semibold'
                    : 'bg-[#121316] border-[#2A2D35] text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div>
        <label htmlFor="vc-package-dir" className="block text-[11px] text-zinc-400 mb-1">
          输出根目录（留空保存在工程的 exports 文件夹）
        </label>
        <div className="flex gap-1.5">
          <input
            id="vc-package-dir"
            aria-label="素材包输出根目录"
            value={outputDir}
            onChange={(e) => setOutputDir(e.target.value)}
            placeholder={
              systemInfo?.projects_dir
                ? `${systemInfo.projects_dir}\\${project.id}\\exports`
                : '默认工程导出目录'
            }
            className="flex-1 bg-[#121316] border border-[#2D313B] focus:border-[var(--vc-mint)] rounded-md px-2.5 py-1.5 text-[11px] font-mono text-zinc-200 outline-none"
          />
          {isTauriDesktop() && (
            <button
              onClick={handlePickDir}
              className="px-2.5 py-1.5 rounded-md bg-[#23262F] hover:bg-[#2E323D] border border-[#323642] text-zinc-200 text-xs flex items-center gap-1 shrink-0"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              <span>选择目录</span>
            </button>
          )}
        </div>
      </div>

      {/* Copy Mode Selector */}
      <div className="space-y-1.5">
        <label className="block text-[11px] text-zinc-400">素材导出模式</label>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {COPY_MODE_OPTIONS.map((m) => (
            <button
              key={m.id}
              aria-pressed={copyMode === m.id}
              onClick={() => setCopyMode(m.id)}
              className={`p-2.5 rounded-lg border text-left transition ${
                copyMode === m.id
                  ? 'bg-[var(--vc-tint)] border-[var(--vc-mint)]'
                  : 'bg-[#121316] border-[#2A2D35] hover:border-[#3A4050]'
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-xs font-semibold text-zinc-100">{m.title}</span>
                <span className="text-[11px] px-1 py-0.5 rounded bg-[#1E2330] text-[var(--vc-mint)]">
                  {m.badge}
                </span>
              </div>
              <div className="text-[11px] text-zinc-400 mt-1 leading-relaxed">{m.desc}</div>
            </button>
          ))}
        </div>
      </div>

      {/* Content Inclusion Toggles */}
      <div className="rounded-lg bg-[#121316] border border-[#262930] p-2.5 space-y-2 text-xs text-zinc-300">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={includeMaybe}
              onChange={(e) => setIncludeMaybe(e.target.checked)}
              className="accent-amber-400"
            />
            <span>包含「待定」视频</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={includePhotos}
              onChange={(e) => setIncludePhotos(e.target.checked)}
              className="accent-[var(--vc-mint)]"
            />
            <span>包含精选照片</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={exportRetainedAudio}
              onChange={(e) => setExportRetainedAudio(e.target.checked)}
              className="accent-[var(--vc-mint)]"
            />
            <span>导出保留原声音频</span>
          </label>
        </div>

        <div className="pt-2 border-t border-[#232630] space-y-2">
          <label className="flex items-center gap-2 text-cyan-200 cursor-pointer">
            <input
              type="checkbox"
              checked={alsoExportJianying}
              onChange={(e) => setAlsoExportJianying(e.target.checked)}
              className="accent-[var(--vc-mint)]"
            />
            <Clapperboard className="w-3.5 h-3.5 text-[var(--vc-mint)] shrink-0" />
            <span>附带导出可选剪映草稿（独立容错，失败不影响素材包）</span>
          </label>
          {alsoExportJianying && (
            <div className="pl-5 grid grid-cols-1 sm:grid-cols-2 gap-2 items-center">
              <input
                aria-label="附带剪映草稿名称"
                value={jyDraftName}
                onChange={(e) => setJyDraftName(e.target.value)}
                placeholder="剪映草稿名称"
                className="bg-[#181B22] border border-[#2D3240] rounded px-2 py-1 text-[11px] text-zinc-100 outline-none focus:border-[var(--vc-mint)]"
              />
              <label className="flex items-center gap-1.5 text-[11px] text-emerald-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={registerInJianying}
                  onChange={(e) => setRegisterInJianying(e.target.checked)}
                  className="accent-emerald-400"
                />
                <span>自动注册到剪映草稿首页</span>
              </label>
            </div>
          )}
        </div>
      </div>

      {/* Output Directory Structure Hint */}
      <div className="rounded-lg bg-[#101216] border border-[#222630] px-3 py-2 text-[11px] text-zinc-400 flex items-start gap-2">
        <FileText className="w-3.5 h-3.5 text-zinc-500 shrink-0 mt-0.5" />
        <div className="leading-relaxed">
          导出目录结构：
          <span className="font-mono text-zinc-300">
            01_精选视频/ · 02_待定视频/ · 03_精选照片/ · 04_保留音频/ · 05_缩略图/ ·
            selection_manifest.json · selection_report.html · README.txt
          </span>
        </div>
      </div>

      {/* Export Result Summary */}
      {finalResult && (
        <div data-export-result tabIndex={-1} className="rounded-lg bg-emerald-950/30 border border-emerald-500/40 p-3 space-y-2 text-[11px]">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 font-semibold text-emerald-300 text-xs">
              <CheckCircle2 className="w-4 h-4" />
              精选素材包已就绪（可直接导入剪映精剪）
            </span>
            {(finalResult.manifest || typeof finalResult.exported_count === 'number') && (
              <span className="font-mono text-emerald-200">
                共 {finalResult.manifest?.entries?.length ?? finalResult.exported_count ?? 0} 条镜头
              </span>
            )}
          </div>
          {finalResult.package_dir && (
            <div className="font-mono break-all text-zinc-200 bg-black/30 rounded px-2 py-1">
              {finalResult.package_dir}
            </div>
          )}
          {finalResult.jianying_handoff && (
            <div
              className={`rounded px-2 py-1 text-[11px] flex items-start gap-1.5 ${
                finalResult.jianying_handoff.ok === false
                  ? 'bg-amber-500/15 border border-amber-500/35 text-amber-200'
                  : 'bg-cyan-500/15 border border-cyan-500/35 text-cyan-200'
              }`}
            >
              {finalResult.jianying_handoff.ok === false ? (
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              ) : (
                <Sparkles className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              )}
              <span>
                剪映草稿交接：
                {String(
                  finalResult.jianying_handoff.message ||
                    finalResult.jianying_handoff.draft_path ||
                    finalResult.jianying_handoff.draft_dir ||
                    finalResult.jianying_handoff.error ||
                    '已完成',
                )}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
    <ExportFooter
      task={syncResult ? undefined : activeTask}
      completed={Boolean(syncResult)}
      path={finalResult?.package_dir}
      summary={COPY_MODE_OPTIONS.find(o => o.id === copyMode)!.title}
      action="导出精选素材包"
      submitting={submitting}
      error={error}
      onSubmit={handleExport}
    />
    </>
  )
}
