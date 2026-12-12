import { aspectNumber, canvasLabels, canvasRatios } from '../utils/canvasAspect'
import React, { useEffect, useRef, useState } from 'react'
import {
  Activity, AlertCircle, Check, Clapperboard, Download, Film, FolderOpen, HardDrive,
  Keyboard, Loader2, Monitor, Sliders, Smartphone, ScanLine, Square, XCircle, ChevronDown,
} from 'lucide-react'
import { api } from '../api/client'
import { saveCurrentProject, useEditorStore } from '../store/editorStore'
import { useInspectionStore } from '../store/inspectionStore'
import type { AspectRatio } from '../types'
import { WorkspaceMenu } from './WorkspaceMenu'

export const TopBar: React.FC = () => {
  const project = useEditorStore((s) => s.project)
  const systemInfo = useEditorStore((s) => s.systemInfo)
  const tasks = useEditorStore((s) => s.tasks)
  const saveStatus = useEditorStore((s) => s.saveStatus)
  const saveError = useEditorStore((s) => s.saveError)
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
  const running = tasks.filter(t => t.status === 'running')
  const queued = tasks.filter(t => t.status === 'queued')
  const current = running[0]
  const taskHint = [
    current && current.title + ' ' + Math.round(current.progress) + '%',
    queued.length > 0 && queued.length + ' 项排队中',
  ].filter(Boolean).join(' · ')
  const visibleTasks = showTasks ? [
    ...running, ...queued,
    ...tasks.filter(t => t.status !== 'running' && t.status !== 'queued').slice(0, 10),
  ] : []

  const ratios = canvasRatios.map(id=>{
    const icon = aspectNumber(id)>1 ? Monitor : aspectNumber(id)<1 ? Smartphone : Square
    return {id,label:id+' '+canvasLabels[id],icon:React.createElement(icon,{size:14})}
  })

  const panelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!showTasks) return
    const dismiss = (e: PointerEvent) => {
      if (!panelRef.current?.contains(e.target as Node)) setShowTasks(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopImmediatePropagation(); setShowTasks(false) }
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', escape, true)
    }
  }, [showTasks])
  const saveText = {saved:'已保存', dirty:'待保存', saving:'保存中', error:'保存失败，重试'}[saveStatus]
  const gpuInfo = systemInfo ? [systemInfo.gpu_name, systemInfo.nvenc_h264 ? 'NVENC 可用' : 'CPU 编码'].join(' · ') : ''

  return (
    <header className="vc-header">
      <div className="vc-project">
        <div className="vc-brand">
          <svg width="32" height="30" viewBox="0 0 36 32" fill="none" aria-hidden="true">
            <path d="M1 4h8.8l8.1 15L26 4h9L21.4 28h-7.1z" fill="#5ce5cb"/>
            <path d="M17.9 19l4.7 6.9-1.2 2.1h-7.1l-1.1-2z" fill="#2cbca9"/>
            <path d="M14 3.6l8 4.6-8 4.6z" fill="#ebfffa"/>
          </svg>
          <span>VlogCut <b>Studio</b></span>
        </div>
        <span className="vc-vline"/>
        <button className="vc-btn draft-button" onClick={()=>setProjectModalOpen(true)} title="草稿箱 · 切换、复制或新建工程" aria-label="草稿箱">
          <FolderOpen size={16}/><span>草稿箱</span>
        </button>
        {project && <>
          <input aria-label="工程名称" className="vc-project-name" value={project.name} title={project.name + ' · 点击重命名工程'}
            onChange={e=>setProjectName(e.target.value)} placeholder="工程名称"
            onKeyDown={e=>{ if (e.key==='Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur() }} />
          <button className="vc-saved" data-state={saveStatus} aria-live="polite"
            title={saveStatus === 'error' ? saveError || '点击重试' : '保存工程 (Ctrl+S)'}
            onClick={() => void saveCurrentProject()} disabled={saveStatus === 'saving'}>
            {saveStatus==='error' ? <AlertCircle size={14}/> : saveStatus==='saving' ? <Loader2 size={14} className="animate-spin"/> :
              saveStatus==='saved' ? <Check size={14}/> : <i/>}
            <span>{saveText}</span>
          </button>
        </>}
      </div>
      <nav aria-label="工作区" className="vc-mode">
        <button onClick={()=>setWorkspaceMode('inspect')} aria-pressed={workspaceMode==='inspect'} title="本地分析、挑选与整理素材">
          <ScanLine size={16}/>素材初检
        </button>
        <button onClick={()=>setWorkspaceMode('edit')} aria-pressed={workspaceMode==='edit'} title="剪辑、调色与混音">
          <Film size={16}/>时间轴剪辑
        </button>
      </nav>
      <div className="vc-header-actions">
        {project && <label className="vc-ratio" title="切换当前画幅">
          {ratios.find(r=>r.id===project.aspect_ratio)?.icon}
          <span>{project.aspect_ratio}</span><ChevronDown size={13}/>
          <select aria-label="画幅比例" value={project.aspect_ratio} onChange={e => {
            setAspectRatio(e.target.value as AspectRatio)
            e.currentTarget.blur()
          }}>
            {ratios.map(r=><option value={r.id} key={r.id}>{r.label}</option>)}
          </select>
        </label>}
        <span className="vc-vline"/>
        <WorkspaceMenu inspecting={workspaceMode==='inspect'}/>
        <div className="relative" ref={panelRef}>
          <button className="vc-btn" onClick={()=>setShowTasks(!showTasks)} aria-expanded={showTasks} aria-label="后台任务"
            title={taskHint || '后台任务 ('+tasks.length+')'}>
            {taskHint ? <><Loader2 size={16} className="animate-spin"/><span>{current ? Math.round(current.progress)+'%' : '排队'}</span></> :
             <Activity size={17}/>}
          </button>
        {showTasks && (
          <div className="vc-tasks absolute right-0 top-10 w-80 bg-[#1A1C21] border border-[#2E323C] rounded-lg shadow-2xl p-2.5 z-50">
            <div className="flex items-center justify-between mb-2 pb-1.5 border-b border-[#2A2D34]">
              <span className="text-xs font-semibold text-zinc-200">后台任务</span>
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
                {visibleTasks.map((t) => (
                  <div key={t.id} className="bg-[#131418] rounded-md p-2 border border-[#24272F]">
                    <div className="flex items-start justify-between text-[11px] mb-1">
                      <span className="font-medium text-zinc-200 min-w-0 [overflow-wrap:anywhere] pr-2">{t.title}</span>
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
                                : t.status === 'cancelled' || t.status === 'queued'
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
                                : t.status === 'queued' ? '排队中' : `${Math.round(t.progress)}%`}
                        </span>
                      </div>
                    </div>
                    {t.status !== 'queued' && <div className="h-1 bg-[#252830] rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all ${
                          t.status === 'error'
                            ? 'bg-red-500'
                            : t.status === 'done'
                              ? 'bg-emerald-400'
                              : 'bg-[#00D4DA]'
                        }`}
                        style={{ width: `${t.progress}%` }}
                      />
                    </div>}
                    {t.message && (
                      <div className="text-[10px] text-zinc-400 mt-1 [overflow-wrap:anywhere]">
                        {t.message}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        </div>
        <button className="vc-btn" aria-label="调音台" aria-pressed={audioMixerOpen} title="多轨调音台"
          onClick={() => setAudioMixerOpen(!audioMixerOpen)}><Sliders size={16}/></button>
        <button className="vc-btn" aria-label="模型与缓存" title={'模型与缓存 · '+gpuInfo}
          onClick={()=>setCacheModalOpen(true)}><HardDrive size={17}/></button>
        <button className="vc-btn" aria-label="快捷键" title="键盘快捷键 (?)"
          onClick={()=>setShortcutsModalOpen(true)}><Keyboard size={18}/></button>
        <span className="vc-vline"/>
        <button className="vc-btn vc-send" onClick={()=>openExportModal('jianying')} aria-label="导出至剪映"
          title="导出至剪映草稿"><Clapperboard size={16}/><span>导出至剪映</span></button>
        <button className="vc-primary vc-export" onClick={()=>openExportModal('mp4')} title={workspaceMode==='inspect' ? '导出成片' : '导出成片 (Ctrl+E)'}>
          <Download size={16}/>导出成片
        </button>
      </div>
    </header>
  )
}
