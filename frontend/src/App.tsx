import React, { lazy, Suspense, useEffect } from 'react'
import { AudioMixerDrawer } from './components/AudioMixerDrawer'
import { CacheAndOfflineModal } from './components/CacheAndOfflineModal'
import { CoverMakerModal } from './components/CoverMakerModal'
import { CropModal } from './components/CropModal'
import { StartupScreen } from './components/StartupScreen'
import { PasteAttributesModal } from './components/PasteAttributesModal'
import { ProjectModal } from './components/ProjectModal'
import { ShortcutsModal } from './components/ShortcutsModal'
import { TopBar } from './components/TopBar'
import { ProjectCloseGuard } from './components/ProjectCloseGuard'
import { saveCurrentProject, useEditorStore } from './store/editorStore'
import { useInspectionStore } from './store/inspectionStore'
import { useWorkspace } from './store/workspaceStore'
import type { AgentSyncEvent, TaskInfo } from './types'
import { getTasksWsUrl } from './utils/nativeBridge'
import { handleEditorShortcut } from './utils/editorShortcuts'

const EditingWorkspace = lazy(() => import('./components/EditingWorkspace').then(m => ({ default: m.EditingWorkspace })))
const MediaInspectionWorkspace = lazy(() => import('./components/MediaInspection/MediaInspectionWorkspace')
  .then(m => ({ default: m.MediaInspectionWorkspace })))
const ExportModal = lazy(() => import('./components/ExportModal').then(m => ({ default: m.ExportModal })))

export function App() {
  const bootstrap = useEditorStore((s) => s.bootstrap)
  const ready = useEditorStore(s => s.startup === 'ready')
  useEffect(() => { void bootstrap() }, [bootstrap])
  const density = useWorkspace(s => s.density)
  return <div className="studio-app h-screen w-screen overflow-hidden flex flex-col" data-density={density}
    onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}
    onDrop={e => {
      if (e.defaultPrevented || !e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      useEditorStore.getState().showToast('请在素材库点击“导入素材”，也可以粘贴本机路径。', 'info')
    }}>
    <ProjectCloseGuard />
    {ready ? <Editor /> : <StartupScreen />}
  </div>
}

function Editor() {
  const pushTaskUpdate = useEditorStore((s) => s.pushTaskUpdate)
  const handleAgentSyncEvent = useEditorStore((s) => s.handleAgentSyncEvent)
  const toast = useEditorStore((s) => s.toast)
  const canUndoToast = useEditorStore(s => !!s.toast?.undoTarget && s.toast.undoTarget === s.past[s.past.length-1])
  const projectId = useEditorStore((s) => s.project?.id ?? null)
  const workspaceMode = useInspectionStore((s) => s.workspaceMode)

  // Load the exporter on demand and retain its settings across openings.
  const exporting = useEditorStore(s => s.exportModalOpen)
  const [exportLoaded, setExportLoaded] = React.useState(false)
  useEffect(() => { if (exporting) setExportLoaded(true) }, [exporting])

  // Clear stale inspection cache when switching to a different project
  useEffect(() => {
    const st = useInspectionStore.getState()
    if (st.loadedProjectId && st.loadedProjectId !== projectId) {
      st.resetForProject(null)
    }
  }, [projectId])

  // Sync inspection view when an asset is deleted from Timeline LeftPanel
  useEffect(() => {
    const onRefresh = (ev: Event) => {
      const pid = (ev as CustomEvent<string>).detail
      const st = useInspectionStore.getState()
      if (pid && st.loadedProjectId === pid) {
        void st.loadInspectionData(pid, { silent: true })
      }
    }
    window.addEventListener('vlogcut:inspection-refresh', onRefresh)
    return () => window.removeEventListener('vlogcut:inspection-refresh', onRefresh)
  }, [])

  // Real-time WebSocket subscription for background AI tasks & External Local AI live edits
  useEffect(() => {
    let ws: WebSocket | null = null
    let closed = false
    let retryTimer: number | null = null

    const connect = () => {
      if (closed) return
      ws = new WebSocket(getTasksWsUrl())
      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data) as Record<string, unknown>
          if (data && data.event === 'agent_sync') {
            const syncEvt = data as unknown as AgentSyncEvent
            handleAgentSyncEvent(syncEvt)
            if (syncEvt.mutated && useInspectionStore.getState().workspaceMode === 'inspect') {
              const pid = syncEvt.project_id || useEditorStore.getState().project?.id
              if (pid) {
                void useInspectionStore.getState().loadInspectionData(pid, { silent: true })
              }
            }
          } else {
            const task = data as unknown as TaskInfo
            pushTaskUpdate(task)
            if (task && task.kind === 'inspection') {
              if (task.status === 'done') {
                useInspectionStore.setState({ isRunning: false })
                const pid = task.project_id || useEditorStore.getState().project?.id
                if (pid) {
                  void useInspectionStore.getState().loadInspectionData(pid)
                }
              } else if (task.status === 'error' || task.status === 'cancelled') {
                useInspectionStore.setState({ isRunning: false })
              }
            }
          }
        } catch {
          // ignore malformed
        }
      }
      ws.onclose = () => {
        if (!closed) {
          retryTimer = window.setTimeout(connect, 2500)
        }
      }
    }
    connect()

    return () => {
      closed = true
      if (retryTimer) window.clearTimeout(retryTimer)
      ws?.close()
    }
  }, [pushTaskUpdate, handleAgentSyncEvent])

  const importButton = React.useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      handleEditorShortcut(event, useEditorStore.getState(), {
        inspecting: useInspectionStore.getState().workspaceMode === 'inspect',
        importMedia: () => {
          useWorkspace.getState().setPanels({hideLibrary:false})
          importButton.current?.click()
        },
        viewportWidth: () => document.querySelector('.tl-scroll')?.clientWidth || 960,
        save: saveCurrentProject,
      })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <>
      <TopBar />
      <Suspense fallback={<StartupScreen />}>
        {workspaceMode === 'inspect' ? <MediaInspectionWorkspace /> : <EditingWorkspace importButton={importButton} />}
      </Suspense>

      {/* Modals & Floating Drawers */}
      <AudioMixerDrawer />
      {(exporting || exportLoaded) && <Suspense fallback={null}><ExportModal /></Suspense>}
      <ProjectModal />
      <ShortcutsModal />
      <CacheAndOfflineModal />
      <CoverMakerModal />
      <CropModal />
      <PasteAttributesModal />

      {/* Floating Toast */}
      {toast && (!toast.undoTarget || canUndoToast) && (
        <div
          role="status" className={`studio-toast fixed bottom-6 right-6 z-50 px-3.5 py-2 rounded-lg shadow-xl border text-xs font-medium transition ${
            toast.type === 'error'
              ? 'bg-red-950/95 border-red-500/50 text-red-200'
              : toast.type === 'success'
                ? 'bg-emerald-950/95 border-emerald-500/50 text-emerald-200'
                : 'bg-[#1D2028]/95 border-[#00D4DA]/45 text-zinc-100'
          }`}
        >
          {toast.text}
          {canUndoToast && <button className="vc-toast-undo" title="撤销刚才的操作 (Ctrl+Z)" onClick={()=>{
            const state = useEditorStore.getState()
            if (toast.undoTarget && toast.undoTarget === state.past[state.past.length-1]) state.undo()
          }}>撤销 <kbd>Ctrl+Z</kbd></button>}
        </div>
      )}
    </>
  )
}

export default App
