import React, { useState } from 'react'
import { AlertTriangle, CheckCircle2, Download, FolderOpen, Loader2 } from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import type { TaskInfo } from '../types'
import { isTauriDesktop, resolveApiUrl, revealInExplorer } from '../utils/nativeBridge'

interface Props {
  summary: string
  jobSummary?: string
  action: string
  disabled?: boolean
  preflightError?: boolean
  submitting: boolean
  error: string
  task?: TaskInfo
  completed?: boolean
  path?: string
  url?: string
  onSubmit: () => void
  children?: React.ReactNode
}

function showDetails(button: HTMLButtonElement, selector: string) {
  const element = button.closest('dialog')?.querySelector<HTMLElement>(selector)
  element?.focus({ preventScroll:true })
  element?.scrollIntoView({ block:'nearest' })
}

export function ExportFooter({ summary, jobSummary, action, onSubmit, disabled, preflightError, task, completed, path, url, submitting, error, children }: Props) {
  const setOpen = useEditorStore(s => s.setExportModalOpen)
  const pushTaskUpdate = useEditorStore(s => s.pushTaskUpdate)
  const [notice, setNotice] = useState('')
  const [cancelling, setCancelling] = useState(false)
  const busy = task?.status === 'running' || task?.status === 'queued'
  const done = completed || task?.status === 'done'
  const progress = Math.max(0, Math.min(100, Math.round(task?.progress || 0)))
  const failure = error || (task?.status === 'error' ? task.error || task.message || '导出失败' : '')
  const cancel = async () => {
    if (!task || cancelling) return
    setCancelling(true)
    setNotice('')
    try {
      pushTaskUpdate(await api.cancelTask(task.id))
    } catch (e) {
      setNotice('取消失败，' + String(e))
    } finally {
      setCancelling(false)
    }
  }
  const reveal = async () => {
    if (!path || await revealInExplorer(path)) return
    try {
      await navigator.clipboard.writeText(path)
      setNotice('已复制路径')
    } catch {
      setNotice(path)
    }
  }
  return <footer className="vc-export-footer">
    {!submitting && (busy || done || failure || notice || task?.status === 'cancelled') &&
      <div className="vc-export-status" role="status" aria-live="polite">
        {failure ? <span className="vc-export-failure"><AlertTriangle size={15}/>{failure}</span> :
          busy ? <>
            <Loader2 size={15} className="animate-spin"/>
            <span className="truncate" title={task.message}>{task.message || (task.status === 'queued' ? '等待导出' : '正在导出')}</span>
            <progress aria-label="导出进度" max={100} value={progress}/>
            <strong>{progress}%</strong>
          </> : done ? <>
            <CheckCircle2 size={15}/>
            <strong>上次导出完成</strong>
            <span className="truncate" title={path}>{path?.split(/[\\/]/).pop() || task?.title}</span>
            {!isTauriDesktop() && url ?
              <a href={resolveApiUrl(url)} download>下载文件</a> :
              path && <button className="vc-btn" title={path} onClick={reveal}><FolderOpen size={14}/>
                {isTauriDesktop() ? '打开目录' : '复制路径'}
              </button>}
            {(completed || task?.result) && <button className="vc-btn" onClick={e => showDetails(e.currentTarget, '[data-export-result]')}>查看详情</button>}
          </> : task?.status === 'cancelled' && <span>已取消导出</span>}
        {notice && <span className="vc-export-notice">{notice}</span>}
      </div>}
    <div className="vc-export-actions">
      <div className="vc-export-summary" aria-live="polite">
        {busy ? (jobSummary || '关闭窗口后将在后台继续') : summary}
        {!busy && preflightError && <button className="vc-export-check-error" onClick={e => showDetails(e.currentTarget, '.vc-preflight')}>
          <AlertTriangle size={14}/>查看预检问题
        </button>}
      </div>
      {busy ? <button className="vc-btn vc-cancel-export" disabled={cancelling} onClick={cancel}>
        {cancelling ? '正在取消…' : '取消导出'}
      </button> : children}
      <button className="vc-btn" onClick={() => setOpen(false)}>关闭</button>
      <button className="vc-primary" disabled={disabled || busy || submitting} onClick={() => { setNotice(''); onSubmit() }}>
        {busy || submitting ? <Loader2 size={15} className="animate-spin"/> : <Download size={15}/>}
        {submitting ? '正在提交…' : busy ? '正在导出…' : action}
      </button>
    </div>
  </footer>
}
