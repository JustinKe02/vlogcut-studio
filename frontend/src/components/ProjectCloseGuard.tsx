import { useEffect, useRef, useState } from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import { installDesktopCloseGuard, requestDesktopClose } from '../utils/desktopClose'
import { prepareProjectExit, TaskCheckError } from '../utils/prepareProjectExit'
import type { ProjectState } from '../types'

const saving = { title: '正在保存工程', message: '确认最后一次修改已写入磁盘后，窗口会自动关闭。' }

export function ProjectCloseGuard() {
  const dialog = useRef<HTMLDialogElement>(null)
  const attempt = useRef<AbortController | null>(null)
  const skipTaskCheck = useRef(false)
  const discard = useRef<ProjectState | null>(null)
  const approvedDiscard = useRef<ProjectState | null>(null)
  const recovering = useRef(false)
  const [confirmDiscard, setConfirmDiscard] = useState<ProjectState | null>(null)
  const [copying, setCopying] = useState(false)
  const [notice, setNotice] = useState<{ title: string, message: string, error?: boolean, tasksUnknown?: boolean }>(saving)
  const status = useEditorStore(state => state.saveStatus)

  function cancel() {
    if (recovering.current) return
    attempt.current?.abort()
    skipTaskCheck.current = false
    discard.current = approvedDiscard.current = null
    setConfirmDiscard(null)
    dialog.current?.close()
  }

  function failed(error: unknown) {
    discard.current = approvedDiscard.current = null
    skipTaskCheck.current = false
    setConfirmDiscard(null)
    const tasksUnknown = error instanceof TaskCheckError
    setNotice({
      title: tasksUnknown ? '未能确认后台任务状态' :
        useEditorStore.getState().saveStatus === 'error' ? '工程保存失败' : '未能安全退出',
      message: error instanceof Error ? error.message : String(error),
      error: true, tasksUnknown,
    })
    if (!dialog.current?.open) dialog.current?.showModal()
  }

  useEffect(() => {
    // Browser reloads cannot wait for an async PUT. Let the browser ask users
    // to stay without issuing a second, unchecked write during page teardown.
    function beforeUnload(event: BeforeUnloadEvent) {
      const current = useEditorStore.getState()
      if (current.saveStatus === 'saved' || (approvedDiscard.current && current.project === approvedDiscard.current)) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', beforeUnload)
    const unsubscribe = installDesktopCloseGuard(async () => {
      if (recovering.current) return false
      const controller = new AbortController()
      attempt.current = controller
      const skip = skipTaskCheck.current
      const drop = discard.current
      discard.current = null
      setConfirmDiscard(null)
      skipTaskCheck.current = false
      setNotice(drop ? { title: '正在退出', message: '正在检查后台任务。' } : saving)
      if (!dialog.current?.open) dialog.current?.showModal()
      const result = prepareProjectExit(
        useEditorStore.getState,
        skip ? async () => [] : api.activeTasks,
        jobs => setNotice(jobs.length ? {
          title: '等待后台任务完成',
          message: '还有 ' + jobs.length + ' 项任务，包括「' + jobs[0].title + '」。返回编辑不会中断任务。',
        } : saving),
        controller.signal,
        undefined,
        drop,
      )
      // Returning to the editor does not abort a running save.
      const cancelled = new Promise<false>(resolve =>
        controller.signal.addEventListener('abort', () => resolve(false), { once: true }))
      if (!await Promise.race([result, cancelled]) || controller.signal.aborted) return false
      const current = useEditorStore.getState()
      if (drop && current.project === drop && current.saveStatus === 'error') {
        approvedDiscard.current = drop
        return true
      }
      if (current.saveStatus !== 'saved') throw new Error('工程有新的修改，请重试')
      return true
    }, failed)
    return () => {
      attempt.current?.abort()
      unsubscribe()
      window.removeEventListener('beforeunload', beforeUnload)
    }
  }, [])

  function retry(skip = false) {
    skipTaskCheck.current = skip
    void requestDesktopClose().catch(failed)
  }

  async function recover() {
    if (recovering.current) return
    recovering.current = true
    setCopying(true)
    try {
      await useEditorStore.getState().recoverCopy()
      dialog.current?.close()
    } catch (error) {
      failed(error)
    } finally {
      recovering.current = false
      setCopying(false)
    }
  }

  return (
    <dialog ref={dialog} className="vc-close-dialog" aria-labelledby="exit-title" aria-describedby="exit-detail"
      onCancel={event => { event.preventDefault(); cancel() }} onKeyDown={event => event.stopPropagation()}>
      {confirmDiscard ? <>
        <h2 id="exit-title"><AlertCircle size={19} color="#f59087" />放弃未保存的修改？</h2>
        <p id="exit-detail">「{confirmDiscard.name}」中还没写入磁盘的修改将丢失。已保存的草稿和原片不会被删除。
          {notice.tasksUnknown && '当前无法检查后台任务，退出还可能中断处理。'}</p>
        <footer>
          <button className="vc-btn" onClick={() => setConfirmDiscard(null)}>取消</button>
          <button className="vc-btn vc-discard" data-confirm-discard onClick={() => {
            discard.current = confirmDiscard
            retry(notice.tasksUnknown)
          }}>确认放弃并退出</button>
        </footer>
      </> : copying ? <>
        <h2 id="exit-title"><Loader2 className="animate-spin" size={19} />正在另存恢复副本</h2>
        <p id="exit-detail">正在复制仍可用的工程文件。完成后将打开新草稿。</p>
      </> : <>
      <h2 id="exit-title">{notice.error ? <AlertCircle size={19} color="#f59087" /> :
        <Loader2 className="animate-spin" size={19} color="var(--vc-mint)" />}{notice.title}</h2>
      <p role={notice.error ? 'alert' : 'status'} id="exit-detail">{notice.message}</p>
      {notice.error && status === 'error' && <div className="vc-recovery">
        <strong>另存为恢复副本</strong>
        <span>把当前剪辑和仍可用的工程文件存入新草稿。原片缺失时，可在素材库重新链接。</span>
        <button className="vc-btn" data-recover-copy onClick={() => void recover()}>另存并打开副本</button>
      </div>}
      <footer>
        {notice.error && status === 'error' && <button className="vc-btn vc-discard" data-discard
          onClick={() => setConfirmDiscard(useEditorStore.getState().project)}>放弃修改…</button>}
        <button className="vc-btn" onClick={cancel}>返回编辑</button>
        {notice.tasksUnknown && status === 'saved' && <button className="vc-btn" onClick={() => retry(true)}>中断任务并退出</button>}
        {notice.error && <button className="vc-primary" data-retry-close onClick={() => retry()}>
          {notice.tasksUnknown ? '重新检查' : '重试保存并退出'}
        </button>}
      </footer>
      </>}
    </dialog>
  )
}
