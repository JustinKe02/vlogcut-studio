import { EditingWorkspace } from './components/EditingWorkspace'
import React, { useEffect } from 'react'
import { AudioMixerDrawer } from './components/AudioMixerDrawer'
import { CacheAndOfflineModal } from './components/CacheAndOfflineModal'
import { CoverMakerModal } from './components/CoverMakerModal'
import { CropModal } from './components/CropModal'
import { ExportModal } from './components/ExportModal'
import { MediaInspectionWorkspace } from './components/MediaInspection/MediaInspectionWorkspace'
import { PasteAttributesModal } from './components/PasteAttributesModal'
import { ProjectModal } from './components/ProjectModal'
import { ShortcutsModal } from './components/ShortcutsModal'
import { TopBar } from './components/TopBar'
import { ProjectCloseGuard } from './components/ProjectCloseGuard'
import { saveCurrentProject, useEditorStore } from './store/editorStore'
import { useInspectionStore } from './store/inspectionStore'
import type { AgentSyncEvent, TaskInfo } from './types'
import { getTasksWsUrl } from './utils/nativeBridge'
import { handleEditorShortcut } from './utils/editorShortcuts'

export function App() {
  const bootstrap = useEditorStore((s) => s.bootstrap)
  const pushTaskUpdate = useEditorStore((s) => s.pushTaskUpdate)
  const handleAgentSyncEvent = useEditorStore((s) => s.handleAgentSyncEvent)
  const toast = useEditorStore((s) => s.toast)
  const projectId = useEditorStore((s) => s.project?.id ?? null)
  const workspaceMode = useInspectionStore((s) => s.workspaceMode)

  useEffect(() => {
    bootstrap()
  }, [bootstrap])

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
        importMedia: () => importButton.current?.click(),
        viewportWidth: () => document.querySelector('.tl-scroll')?.clientWidth || 960,
        save: saveCurrentProject,
      })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <div className="studio-app h-screen w-screen overflow-hidden flex flex-col"
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}
      onDrop={e => {
        // Keep external files from navigating away from a working project in WebView2.
        if (e.defaultPrevented || !e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        useEditorStore.getState().showToast('请在素材库点击“导入素材”，也可以粘贴本机路径。', 'info')
      }}>
      <ProjectCloseGuard />
      <TopBar />

      {workspaceMode === 'inspect' ? (
        <MediaInspectionWorkspace />
      ) : (
        <EditingWorkspace importButton={importButton} />
      )}

      {/* Modals & Floating Drawers */}
      <AudioMixerDrawer />
      <ExportModal />
      <ProjectModal />
      <ShortcutsModal />
      <CacheAndOfflineModal />
      <CoverMakerModal />
      <CropModal />
      <PasteAttributesModal />

      {/* Floating Toast */}
      {toast && (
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
        </div>
      )}
    </div>
  )
}

export default App
