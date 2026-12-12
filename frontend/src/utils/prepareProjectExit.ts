import type { useEditorStore } from '../store/editorStore'
import type { TaskInfo } from '../types'

type ExitState = Pick<ReturnType<typeof useEditorStore.getState>, 'project' | 'saveStatus' | 'saveError' | 'flushPendingSave'>
type Job = Pick<TaskInfo, 'title'>

export class TaskCheckError extends Error {}

export async function prepareProjectExit(
  read: () => ExitState,
  activeTasks: () => Promise<Job[]>,
  waiting: (jobs: Job[]) => void,
  signal: AbortSignal,
  pause = () => new Promise<void>(resolve => window.setTimeout(resolve, 800)),
  discard?: ExitState['project'],
): Promise<boolean> {
  const id = read().project?.id
  if (!id) return !signal.aborted && read().saveStatus === 'saved'

  while (!signal.aborted) {
    if (read().project?.id !== id) throw new Error('当前工程已切换，请确认后重新退出')
    if (discard && (read().project !== discard || read().saveStatus !== 'error'))
      throw new Error('确认后工程已有变化，请重新检查修改')
    if (!discard && read().saveStatus !== 'saved') {
      waiting([])
      const saved = await read().flushPendingSave()
      if (signal.aborted) return false
      if (!saved) throw new Error(read().saveError || '工程保存未完成，请重试')
    }
    let jobs: Job[]
    try {
      // The native app owns a single engine shared by all drafts. A worker can
      // finish on another draft even after the editor has switched projects.
      jobs = await activeTasks()
      if (!Array.isArray(jobs)) throw new Error()
    } catch {
      if (signal.aborted) return false
      throw new TaskCheckError('无法查询本地引擎的后台任务。请检查连接，直接退出可能中断正在处理的任务。')
    }
    if (signal.aborted) return false
    if (jobs.length) {
      waiting(jobs)
      await pause()
      continue
    }
    // A late UI change during the status request must get its own ACK too.
    if (discard && read().project === discard && read().saveStatus === 'error') return true
    if (!discard && read().project?.id === id && read().saveStatus === 'saved') return true
  }
  return false
}
