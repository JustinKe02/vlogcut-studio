import React, { useEffect } from 'react'
import { AudioMixerDrawer } from './components/AudioMixerDrawer'
import { CacheAndOfflineModal } from './components/CacheAndOfflineModal'
import { CoverMakerModal } from './components/CoverMakerModal'
import { CropModal } from './components/CropModal'
import { ExportModal } from './components/ExportModal'
import { InspectorPanel } from './components/InspectorPanel'
import { LeftPanel } from './components/LeftPanel'
import { MediaInspectionWorkspace } from './components/MediaInspection/MediaInspectionWorkspace'
import { PreviewPlayer } from './components/PreviewPlayer'
import { ProjectModal } from './components/ProjectModal'
import { ShortcutsModal } from './components/ShortcutsModal'
import { Timeline } from './components/Timeline'
import { TopBar } from './components/TopBar'
import { useEditorStore } from './store/editorStore'
import { useInspectionStore } from './store/inspectionStore'
import type { AgentSyncEvent, TaskInfo } from './types'
import { getTasksWsUrl } from './utils/nativeBridge'
import { getTimelineDuration } from './utils/timeline'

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

  // Full Jianying Pro PC Keyboard Shortcut System
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const isEditingText =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
      if (isEditingText) return

      const st = useEditorStore.getState()
      const key = e.key.toLowerCase()
      const mod = e.ctrlKey || e.metaKey

      // Escape: exit point picker / fullscreen / any modal / return from razor to select tool
      if (e.key === 'Escape') {
        if (st.trackPointPickMode) {
          st.setTrackPointPickMode(null)
        } else if (st.cropModalClipId) {
          st.closeCropModal()
        } else if (st.coverModalOpen) {
          st.closeCoverMaker()
        } else if (st.cacheModalOpen) {
          st.setCacheModalOpen(false)
        } else if (st.audioMixerOpen) {
          st.setAudioMixerOpen(false)
        } else if (st.historyPanelOpen) {
          st.setHistoryPanelOpen(false)
        } else if (st.previewFullscreen) {
          st.setPreviewFullscreen(false)
        } else if (st.shortcutsModalOpen) {
          st.setShortcutsModalOpen(false)
        } else if (st.exportModalOpen) {
          st.setExportModalOpen(false)
        } else if (st.projectModalOpen) {
          st.setProjectModalOpen(false)
        } else if (st.toolMode !== 'select') {
          st.setToolMode('select')
        } else if (
          st.selectedClipIds.length +
            st.selectedBgmIds.length +
            st.selectedVoiceoverIds.length +
            st.selectedSubtitleIds.length +
            st.selectedOverlayIds.length +
            st.selectedAdjustmentIds.length +
            st.selectedEffectIds.length +
            st.selectedStickerIds.length >
          1
        ) {
          st.clearAllSelections()
        }
        return
      }

      const anyModalOpen = Boolean(
        st.cropModalClipId ||
          st.exportModalOpen ||
          st.projectModalOpen ||
          st.shortcutsModalOpen ||
          st.cacheModalOpen ||
          st.coverModalOpen,
      )

      // '?' opens shortcut cheat-sheet
      if (!anyModalOpen && (e.key === '?' || (e.shiftKey && e.key === '/'))) {
        e.preventDefault()
        st.setShortcutsModalOpen(!st.shortcutsModalOpen)
        return
      }

      if (anyModalOpen) return

      // Guard timeline single-key shortcuts while in AI Media Inspection mode
      if (useInspectionStore.getState().workspaceMode === 'inspect') {
        if (mod && key === 's' && !e.shiftKey) {
          e.preventDefault()
          st.flushPendingSave().then(() => st.showToast('已立即保存工程 (Ctrl+S)', 'success'))
        } else if (mod && key === 'e') {
          e.preventDefault()
          st.openExportModal('package')
        }
        return
      }

      // Space: Play / Pause
      if (e.code === 'Space') {
        e.preventDefault()
        st.togglePlay()
        return
      }

      // Ctrl/Cmd shortcuts
      if (mod) {
        if (key === 'z') {
          e.preventDefault()
          if (e.shiftKey) st.redo()
          else st.undo()
        } else if (key === 'y') {
          e.preventDefault()
          st.redo()
        } else if (key === 's' && !e.shiftKey) {
          e.preventDefault()
          st.flushPendingSave().then(() => st.showToast('已立即保存工程 (Ctrl+S)', 'success'))
        } else if (key === 'b') {
          e.preventDefault()
          if (e.shiftKey) st.splitAllTracksAtPlayhead()
          else st.splitAtPlayhead()
        } else if (key === 's' && e.shiftKey) {
          e.preventDefault()
          st.separateSelectedClipAudio()
        } else if (key === 'c') {
          e.preventDefault()
          st.copySelectedClip()
        } else if (key === 'v') {
          e.preventDefault()
          st.pasteClip()
        } else if (key === 'a' && !e.shiftKey) {
          e.preventDefault()
          st.selectAllTimelineItems()
        } else if (key === 'd') {
          e.preventDefault()
          if (st.selectedClipId) st.duplicateClip(st.selectedClipId)
        } else if (key === 'j') {
          e.preventDefault()
          st.addMarkerAtPlayhead()
        } else if (key === 'e') {
          e.preventDefault()
          st.setExportModalOpen(true)
        } else if (key === 'r') {
          e.preventDefault()
          st.setInspectorTab('video')
        } else if (e.key === '=' || e.key === '+') {
          e.preventDefault()
          st.setPxPerSec(st.pxPerSec * 1.25)
        } else if (e.key === '-') {
          e.preventDefault()
          st.setPxPerSec(st.pxPerSec * 0.8)
        }
        return
      }

      // Alt + G: Compound Selected Clips (Jianying shortcut!)
      if (e.altKey && key === 'g') {
        e.preventDefault()
        st.createCompoundClip(st.selectedClipIds.length ? st.selectedClipIds : st.selectedClipId ? [st.selectedClipId] : [])
        return
      }

      // Alt + X: Clear timeline I/O range
      if (e.altKey && key === 'x') {
        e.preventDefault()
        st.clearTimelineInOut()
        st.showToast('已清除入出点选区', 'info')
        return
      }

      // Alt + A: Track Select Backward (向左全选工具)
      if (e.altKey && key === 'a') {
        e.preventDefault()
        st.setToolMode('select_backward')
        return
      }

      // Shift + A: Track Select Forward (向右全选 / 向后全选工具)
      if (e.shiftKey && key === 'a') {
        e.preventDefault()
        st.setToolMode('select_forward')
        return
      }

      // Shift + Z: Fit whole timeline into viewport
      if (e.shiftKey && key === 'z') {
        e.preventDefault()
        st.fitTimelineToWidth(window.innerWidth - 130)
        return
      }

      // Single-key Jianying Pro shortcuts
      if (key === 'a') {
        e.preventDefault()
        st.setToolMode('select')
      } else if (key === 'b') {
        e.preventDefault()
        st.setToolMode('razor')
      } else if (key === 'q') {
        e.preventDefault()
        st.trimLeftAtPlayhead()
      } else if (key === 'w') {
        e.preventDefault()
        st.trimRightAtPlayhead()
      } else if (key === 'j') {
        e.preventDefault()
        st.shuttleBackward()
      } else if (key === 'k') {
        e.preventDefault()
        st.shuttleStopToggle()
      } else if (key === 'l') {
        e.preventDefault()
        st.shuttleForward()
      } else if (key === 'i') {
        e.preventDefault()
        if (st.previewMode === 'source') {
          st.setSourceIn(st.sourcePlayhead)
          st.showToast(`已设素材入点 I: ${st.sourcePlayhead.toFixed(1)}s`, 'info')
        } else {
          st.setTimelineIn(st.playhead)
          st.showToast(`已设时间轴入点 I: ${st.playhead.toFixed(1)}s`, 'info')
        }
      } else if (key === 'o') {
        e.preventDefault()
        if (st.previewMode === 'source') {
          st.setSourceOut(st.sourcePlayhead)
          st.showToast(`已设素材出点 O: ${st.sourcePlayhead.toFixed(1)}s`, 'info')
        } else {
          st.setTimelineOut(st.playhead)
          st.showToast(`已设时间轴出点 O: ${st.playhead.toFixed(1)}s`, 'info')
        }
      } else if (e.key === 'Enter' && st.previewMode === 'source') {
        e.preventDefault()
        if (st.sourcePreviewAssetId) {
          st.addAssetToTimeline(st.sourcePreviewAssetId, 'V1', st.sourceIn, st.sourceOut)
        }
      } else if (key === 'v') {
        if (st.selectedClipId) {
          e.preventDefault()
          st.toggleClipDisabled(st.selectedClipId)
        }
      } else if (key === 'm') {
        e.preventDefault()
        st.addMarkerAtPlayhead()
      } else if (key === 't') {
        e.preventDefault()
        st.addStandaloneSubtitle()
      } else if (key === 'n') {
        e.preventDefault()
        st.toggleSnap()
      } else if (key === 'p') {
        e.preventDefault()
        st.toggleMagnet()
      } else if (e.key === '`' || e.key === '~') {
        e.preventDefault()
        st.setPreviewFullscreen(!st.previewFullscreen)
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        const multiCount =
          st.selectedClipIds.length +
          st.selectedBgmIds.length +
          st.selectedVoiceoverIds.length +
          st.selectedSubtitleIds.length +
          st.selectedOverlayIds.length +
          st.selectedAdjustmentIds.length +
          st.selectedEffectIds.length +
          st.selectedStickerIds.length
        if (multiCount > 1) {
          e.preventDefault()
          st.deleteAllSelectedItems()
        } else if (st.selectedEffectId && !st.trackLocks['FX']) {
          e.preventDefault()
          st.deleteEffectClip(st.selectedEffectId)
        } else if (st.selectedStickerId && !st.trackLocks['STK']) {
          e.preventDefault()
          st.deleteStickerClip(st.selectedStickerId)
        } else if (st.selectedOverlayId && !st.trackLocks['OV']) {
          e.preventDefault()
          st.deleteTextOverlay(st.selectedOverlayId)
        } else if (st.selectedAdjustmentId && !st.trackLocks['ADJ']) {
          e.preventDefault()
          st.deleteAdjustmentClip(st.selectedAdjustmentId)
        } else if (st.selectedSubtitleId) {
          e.preventDefault()
          st.deleteSubtitleOnly(st.selectedSubtitleId)
        } else if (st.selectedBgmId) {
          const b = st.project?.bgm_clips.find((x) => x.id === st.selectedBgmId)
          if (b && !st.trackLocks[`A${(b.track_index ?? 0) + 1}`]) {
            e.preventDefault()
            st.deleteBgm(st.selectedBgmId)
          }
        } else if (st.selectedVoiceoverId) {
          const v = st.project?.voiceover_clips?.find((x) => x.id === st.selectedVoiceoverId)
          if (v && !st.trackLocks[`A${(v.track_index ?? 1) + 1}`]) {
            e.preventDefault()
            st.deleteVoiceover(st.selectedVoiceoverId)
          }
        } else if (st.selectedClipIds.length > 1) {
          e.preventDefault()
          st.deleteSelectedClips()
        } else if (st.selectedClipId) {
          const c = st.project?.clips.find((x) => x.id === st.selectedClipId)
          if (c && !st.trackLocks[c.track]) {
            e.preventDefault()
            st.deleteClip(st.selectedClipId)
          }
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        const step = e.shiftKey ? 1 : 1 / Math.max(1, st.project?.fps || 30)
        if (st.previewMode === 'source') st.setSourcePlayhead(st.sourcePlayhead - step)
        else st.setPlayhead(st.playhead - step)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        const step = e.shiftKey ? 1 : 1 / Math.max(1, st.project?.fps || 30)
        if (st.previewMode === 'source') st.setSourcePlayhead(st.sourcePlayhead + step)
        else st.setPlayhead(st.playhead + step)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        st.jumpToCutPoint(-1)
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        st.jumpToCutPoint(1)
      } else if (e.key === 'Home') {
        e.preventDefault()
        if (st.previewMode === 'source') st.setSourcePlayhead(st.sourceIn)
        else st.setPlayhead(0)
      } else if (e.key === 'End') {
        e.preventDefault()
        if (st.previewMode === 'source') st.setSourcePlayhead(st.sourceOut)
        else if (st.project) st.setPlayhead(getTimelineDuration(st.project.clips, st.project))
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-[#0D0E10] text-zinc-100">
      <TopBar />

      {workspaceMode === 'inspect' ? (
        <MediaInspectionWorkspace />
      ) : (
        <>
          {/* Upper 3-Column Jianying Pro Workspace */}
          <main className="flex-1 min-h-0 flex overflow-hidden">
            <LeftPanel />
            <PreviewPlayer />
            <InspectorPanel />
          </main>

          {/* Bottom Full-Width Multi-Track Timeline */}
          <Timeline />
        </>
      )}

      {/* Modals & Floating Drawers */}
      <AudioMixerDrawer />
      <ExportModal />
      <ProjectModal />
      <ShortcutsModal />
      <CacheAndOfflineModal />
      <CoverMakerModal />
      <CropModal />

      {/* Floating Toast */}
      {toast && (
        <div
          className={`fixed bottom-6 right-6 z-50 px-3.5 py-2 rounded-lg shadow-xl border text-xs font-medium transition ${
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
