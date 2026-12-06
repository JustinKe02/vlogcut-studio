import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlignHorizontalJustifyStart,
  ArrowLeft,
  ArrowLeftFromLine,
  ArrowLeftToLine,
  ArrowRight,
  ArrowRightFromLine,
  ArrowRightToLine,
  AudioWaveform,
  Bookmark,
  Camera,
  ChevronDown,
  Copy,
  Crop,
  Eye,
  EyeOff,
  Film,
  FlipHorizontal2,
  FolderArchive,
  History,
  Layers,
  Link2,
  Lock,
  Magnet,
  Maximize,
  Mic,
  MousePointer2,
  Music,
  Plus,
  Redo2,
  RotateCw,
  ScanLine,
  Scissors,
  SlidersHorizontal,
  Smile,
  Sparkles,
  Square,
  Subtitles,
  Trash2,
  Type,
  Undo2,
  Unlock,
  Volume2,
  VolumeX,
  Wand2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore, type MultiTrackDragSnapshot } from '../store/editorStore'
import type { TimelineClip, WaveformData } from '../types'
import { resolveApiUrl } from '../utils/nativeBridge'
import {
  clipDuration,
  computeSnapTime,
  findActiveV1AtTime,
  formatTimecode,
  getAudioTrackCount,
  getSubtitleTrackCount,
  getTimelineDuration,
  getVideoTrackCount,
  mapSubtitlesToTimeline,
  TRANSITION_OPTIONS,
  videoTrackRank,
} from '../utils/timeline'

/** Crisp Canvas Waveform renderer for video stems & independent A1..A8 audio clips */
const ClipWaveformCanvas: React.FC<{
  waveform?: WaveformData
  channel: 'vocals' | 'background' | 'original'
  sourceStart: number
  sourceEnd: number
  width: number
  height: number
  color: string
  dimmed: boolean
}> = ({ waveform, channel, sourceStart, sourceEnd, width, height, color, dimmed }) => {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const cssW = Math.max(4, Math.floor(width))
    const ch = Math.max(8, Math.floor(height))
    // Cap backing-store width to 4096px so 1-hour zoomed-in clips never overflow browser canvas GPU limits!
    const maxLogicalW = Math.floor(4096 / dpr)
    const drawW = Math.min(cssW, maxLogicalW)
    canvas.width = Math.max(4, Math.floor(drawW * dpr))
    canvas.height = Math.max(8, Math.floor(ch * dpr))
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, drawW, ch)

    const arr =
      channel === 'vocals'
        ? waveform?.vocals?.length
          ? waveform.vocals
          : waveform?.original
        : channel === 'background'
          ? waveform?.background?.length
            ? waveform.background
            : waveform?.original
          : waveform?.original

    if (!arr || !arr.length) {
      ctx.fillStyle = dimmed ? 'rgba(113,113,122,0.25)' : `${color}44`
      ctx.fillRect(0, ch / 2 - 1, drawW, 2)
      return
    }

    const pps = waveform?.points_per_sec || 20
    const startIdx = Math.max(0, Math.floor(sourceStart * pps))
    const endIdx = Math.min(arr.length, Math.ceil(sourceEnd * pps))
    const span = Math.max(1, endIdx - startIdx)

    ctx.fillStyle = dimmed ? 'rgba(113,113,122,0.32)' : color
    const barW = 2
    const gap = 1
    const stepPx = barW + gap
    const bars = Math.max(1, Math.floor(drawW / stepPx))

    for (let i = 0; i < bars; i++) {
      const a = startIdx + Math.floor((i / bars) * span)
      const b = Math.max(a + 1, startIdx + Math.floor(((i + 1) / bars) * span))
      let peak = 0
      for (let j = a; j < b && j < arr.length; j++) {
        if (arr[j] > peak) peak = arr[j]
      }
      const barH = Math.max(2, peak * (ch - 3))
      const y = ch - barH
      ctx.fillRect(i * stepPx, y, barW, barH)
    }
  }, [waveform, channel, sourceStart, sourceEnd, width, height, color, dimmed])

  return <canvas ref={ref} style={{ width, height }} className="block pointer-events-none" />
}

export const Timeline: React.FC = () => {
  const {
    project,
    waveforms,
    selectedClipId,
    selectedClipIds,
    selectedSubtitleId,
    selectedSubtitleIds,
    selectedBgmId,
    selectedBgmIds,
    selectedVoiceoverId,
    selectedVoiceoverIds,
    selectedAdjustmentId,
    selectedAdjustmentIds,
    selectedEffectId,
    selectedEffectIds,
    selectedStickerId,
    selectedStickerIds,
    selectedOverlayId,
    selectedOverlayIds,
    toolMode,
    magnetEnabled,
    linkEnabled,
    skimmerEnabled,
    skimmerTime,
    snapEnabled,
    showV1Stems,
    playhead,
    isPlaying,
    timelineIn,
    timelineOut,
    pxPerSec,
    showDisabledClips,
    trackMuted,
    mutedSubTracks,
    trackLocks,
    trackHidden,
    trackSolo,
    past,
    historyLabels,
    historyPanelOpen,
    future,
    setToolMode,
    toggleMagnet,
    toggleLink,
    toggleSkimmer,
    setSkimmerTime,
    setHistoryPanelOpen,
    jumpToHistoryIndex,
    toggleSnap,
    toggleShowV1Stems,
    selectClip,
    setSelectedClipIds,
    toggleClipInSelection,
    clearAllSelections,
    selectAllTimelineItems,
    selectTimelineDirection,
    deleteSelectedClips,
    deleteAllSelectedItems,
    moveSelectedItemsFromSnapshot,
    moveClipAcrossTracks,
    reorderV1ClipToIndex,
    openCropModal,
    selectSubtitle,
    selectBgm,
    selectVoiceover,
    selectAdjustment,
    selectEffect,
    selectSticker,
    selectOverlay,
    setLeftTab,
    setPlayhead,
    setIsPlaying,
    setPxPerSec,
    fitTimelineToWidth,
    setShowDisabledClips,
    toggleTrackMute,
    toggleSubTrackMute,
    toggleTrackLock,
    toggleTrackHidden,
    toggleTrackSolo,
    undo,
    redo,
    pushUndoSnapshot,
    splitAtPlayhead,
    splitClipAtTimelineTime,
    trimLeftAtPlayhead,
    trimRightAtPlayhead,
    freezeFrameAtPlayhead,
    copySelectedClip,
    duplicateClip,
    deleteClip,
    toggleClipDisabled,
    moveV1Clip,
    moveV1ClipFree,
    createCompoundClip,
    uncompoundClip,
    trimClip,
    updateClipAudio,
    updateClipTransform,
    updateClipTrack,
    updateClipTransition,
    updateClipKeyframeTime,
    addAssetToTimeline,
    addVideoTrack,
    removeVideoTrack,
    moveOverlayClip,
    addAudioTrack,
    removeAudioTrack,
    moveBgmClip,
    trimBgmClip,
    splitBgmAtTime,
    duplicateBgmClip,
    deleteBgm,
    updateBgmVolumeKeyframe,
    moveVoiceoverClip,
    splitVoiceoverAtTime,
    updateVoiceover,
    deleteVoiceover,
    extractClipAudioToTrack,
    addAdjustmentClip,
    updateAdjustmentClip,
    deleteAdjustmentClip,
    addEffectClip,
    updateEffectClip,
    deleteEffectClip,
    updateStickerClip,
    deleteStickerClip,
    updateSubtitleRange,
    addStandaloneSubtitle,
    addSubtitleTrack,
    removeSubtitleTrack,
    moveSubtitleOnTimeline,
    duplicateSubtitle,
    deleteSubtitleOnly,
    addTextOverlay,
    updateTextOverlay,
    deleteTextOverlay,
    removeAllSilences,
    addMarkerAtPlayhead,
    deleteMarker,
    clearTimelineInOut,
    createSequence,
    switchSequence,
    renameSequence,
    deleteSequence,
    reloadCurrentProject,
    showToast,
  } = useEditorStore()

  const scrollRef = useRef<HTMLDivElement>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const recChunksRef = useRef<Blob[]>([])
  const recStartTlRef = useRef<number>(0)

  const didDragRef = useRef<boolean>(false)
  const [scrubbing, setScrubbing] = useState(false)
  const [razorHoverX, setRazorHoverX] = useState<number | null>(null)
  const [snapGuideX, setSnapGuideX] = useState<number | null>(null)
  const [dropTrackHighlight, setDropTrackHighlight] = useState<string | null>(null)
  const [showAddTrackMenu, setShowAddTrackMenu] = useState(false)
  const [toolMenuPos, setToolMenuPos] = useState<{ x: number; y: number } | null>(null)
  const [editingSeqId, setEditingSeqId] = useState<string | null>(null)
  const [editingSeqName, setEditingSeqName] = useState('')
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; clipId: string } | null>(null)
  const [itemContextMenu, setItemContextMenu] = useState<{
    x: number
    y: number
    kind: 'adj' | 'fx' | 'stk' | 'ov' | 'sub' | 'bgm' | 'vo' | 'marker'
    id: string
    label: string
    locked?: boolean
  } | null>(null)
  const [transitionPopover, setTransitionPopover] = useState<{ x: number; y: number; clipId: string } | null>(null)
  const [timelineHeight, setTimelineHeight] = useState<number>(344)
  const [resizingHeight, setResizingHeight] = useState<{ startY: number; origH: number } | null>(null)
  const [scrollWindow, setScrollWindow] = useState<{ left: number; width: number }>({ left: 0, width: 1200 })
  const marqueeRef = useRef<{ startX: number; startY: number; curX: number; curY: number } | null>(null)

  // Microphone voiceover recording state
  const [recState, setRecState] = useState<'idle' | 'countdown' | 'recording'>('idle')
  const [countdownNum, setCountdownNum] = useState(3)

  // Interactive drag/trim states across ALL track types
  const [trimState, setTrimState] = useState<{
    clipId: string
    edge: 'left' | 'right'
    isOverlay: boolean
    startX: number
    origStart: number
    origEnd: number
    origTlStart: number
    speed: number
  } | null>(null)

  const [videoClipDrag, setVideoClipDrag] = useState<{
    clipId: string
    startX: number
    startY: number
    origTlStart: number
    origTrack: string
    clipDur: number
    snapCandidates: number[]
  } | null>(null)

  const [groupDragState, setGroupDragState] = useState<{
    startX: number
    anchorOrigStart: number
    minDelta: number
    maxDelta: number
    snapshot: MultiTrackDragSnapshot
    snapCandidates: number[]
    clickedFallback?: { kind: 'clip' | 'bgm' | 'vo' | 'sub' | 'ov' | 'adj' | 'fx' | 'stk'; id: string }
  } | null>(null)

  const [bgmDragState, setBgmDragState] = useState<{
    bgmId: string
    mode: 'move' | 'left' | 'right'
    startX: number
    startY: number
    origTlStart: number
    origSrcStart: number
    origSrcEnd: number
    origTrackIdx: number
    maxDur: number
  } | null>(null)

  const [voDragState, setVoDragState] = useState<{
    voId: string
    mode: 'move' | 'left' | 'right'
    startX: number
    startY: number
    origTlStart: number
    origStart: number
    origEnd: number
    origTrackIdx: number
    maxDur: number
  } | null>(null)

  const [adjDragState, setAdjDragState] = useState<{
    adjId: string
    mode: 'move' | 'left' | 'right'
    startX: number
    origStart: number
    origDur: number
  } | null>(null)

  const [subTrimState, setSubTrimState] = useState<{
    subId: string
    mode: 'left' | 'right' | 'move'
    isStandalone: boolean
    startX: number
    startY: number
    origStart: number
    origEnd: number
    origTrackIdx: number
    maxTracks: number
  } | null>(null)

  const [ovDragState, setOvDragState] = useState<{
    ovId: string
    mode: 'move' | 'right'
    startX: number
    origStart: number
    origDur: number
  } | null>(null)

  const [fadeDrag, setFadeDrag] = useState<{
    clipId: string
    edge: 'in' | 'out'
    startX: number
    origVal: number
    maxDur: number
  } | null>(null)

  const [kfDrag, setKfDrag] = useState<{
    clipId: string
    kfId: string
    startX: number
    origTime: number
  } | null>(null)

  const [akfDrag, setAkfDrag] = useState<{
    bgmId: string
    kfId: string
    startX: number
    startY: number
    origTime: number
    origVol: number
    maxDur: number
  } | null>(null)

  const [efDragState, setEfDragState] = useState<{
    efId: string
    mode: 'move' | 'left' | 'right'
    startX: number
    origStart: number
    origDur: number
  } | null>(null)

  const [stkDragState, setStkDragState] = useState<{
    stkId: string
    mode: 'move' | 'left' | 'right'
    startX: number
    origStart: number
    origDur: number
  } | null>(null)

  const [marquee, setMarquee] = useState<{
    startX: number
    startY: number
    curX: number
    curY: number
  } | null>(null)

  const totalDur = useMemo(() => (project ? getTimelineDuration(project.clips, project) : 0), [project])
  const mappedSubs = useMemo(() => (project ? mapSubtitlesToTimeline(project) : []), [project])

  // Build snap reference time points (playhead + clip boundaries + markers + BGM BEAT MARKERS!)
  const snapPoints = useMemo(() => {
    const pts = new Set<number>([0, playhead])
    if (!project) return [0]
    for (const c of project.clips) {
      if (c.disabled) continue
      pts.add(c.timeline_start)
      pts.add(c.timeline_start + clipDuration(c))
    }
    for (const b of project.bgm_clips || []) {
      const s0 = b.source_start || 0
      const s1 = b.source_end > s0 ? b.source_end : b.duration
      const spd = Math.max(0.5, b.speed || 1)
      const dur = Math.max(0.1, (s1 - s0) / spd)
      pts.add(b.timeline_start)
      pts.add(b.timeline_start + dur)
      for (const bt of b.beat_markers || []) {
        if (bt >= s0 && bt <= s1) {
          pts.add(Math.round((b.timeline_start + (bt - s0) / spd) * 1000) / 1000)
        }
      }
    }
    for (const v of project.voiceover_clips || []) {
      const s0 = v.source_start ?? 0
      const s1 = v.source_end && v.source_end > s0 ? v.source_end : v.duration
      const spd = Math.max(0.5, v.speed || 1)
      pts.add(v.timeline_start)
      pts.add(v.timeline_start + Math.max(0.1, (s1 - s0) / spd))
    }
    for (const m of project.markers || []) pts.add(m.time)
    return Array.from(pts)
  }, [project, playhead])

  // Track timeline height resize drag
  useEffect(() => {
    if (!resizingHeight) return
    const onMove = (e: MouseEvent) => {
      const nextH = Math.max(220, Math.min(window.innerHeight - 240, resizingHeight.origH - (e.clientY - resizingHeight.startY)))
      setTimelineHeight(nextH)
    }
    const onUp = () => setResizingHeight(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [resizingHeight])

  // Track visible scroll window for virtualized ruler ticks
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const sync = () => setScrollWindow({ left: el.scrollLeft, width: el.clientWidth || 1200 })
    sync()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null
    ro?.observe(el)
    return () => ro?.disconnect()
  }, [project?.id])

  // Auto-scroll timeline horizontally to follow playhead during playback
  useEffect(() => {
    if (!isPlaying) return
    const el = scrollRef.current
    if (!el) return
    const px = playhead * pxPerSec
    const rightEdge = el.scrollLeft + el.clientWidth - 64
    if (px > rightEdge) {
      el.scrollLeft = Math.max(0, px - el.clientWidth * 0.25)
    } else if (px < el.scrollLeft) {
      el.scrollLeft = Math.max(0, px - 40)
    }
  }, [isPlaying, playhead, pxPerSec])

  // Close floating popovers on outside click
  useEffect(() => {
    if (!contextMenu && !itemContextMenu && !transitionPopover && !showAddTrackMenu && !toolMenuPos) return
    const close = () => {
      setContextMenu(null)
      setItemContextMenu(null)
      setTransitionPopover(null)
      setShowAddTrackMenu(false)
      setToolMenuPos(null)
    }
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [contextMenu, itemContextMenu, transitionPopover, showAddTrackMenu, toolMenuPos])

  // 1. Video clip edge trim (V1 AND V2..V8 overlays!)
  useEffect(() => {
    if (!trimState) return
    let snapped = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - trimState.startX
      if (!snapped && Math.abs(dx) < 2) return
      if (!snapped) {
        pushUndoSnapshot()
        snapped = true
      }
      const dtTl = dx / pxPerSec
      const dtSrc = dtTl * trimState.speed
      const st = useEditorStore.getState()
      const curClip = st.project?.clips.find((c) => c.id === trimState.clipId)
      if (!curClip) return
      if (trimState.edge === 'left') {
        const ns = Math.max(0, Math.min(trimState.origEnd - 0.12, trimState.origStart + dtSrc))
        const actualDtTl = (ns - trimState.origStart) / Math.max(0.05, trimState.speed)
        trimClip(trimState.clipId, ns, trimState.origEnd, true)
        if (trimState.isOverlay) {
          moveOverlayClip(trimState.clipId, Math.max(0, trimState.origTlStart + actualDtTl), undefined, true)
        }
        setPlayhead(trimState.isOverlay ? Math.max(0, trimState.origTlStart + actualDtTl) : curClip.timeline_start)
      } else {
        const ne = trimState.origEnd + dtSrc
        trimClip(trimState.clipId, trimState.origStart, ne, true)
        const newDur = Math.max(0.05, (ne - curClip.source_start) / Math.max(curClip.speed, 0.05))
        setPlayhead(curClip.timeline_start + Math.max(0, newDur - 0.02))
      }
    }
    const onUp = () => setTrimState(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [trimState, pxPerSec, trimClip, moveOverlayClip, setPlayhead, pushUndoSnapshot])

  // 2. Unified Video Clip Drag: V1 ↔ V2..V8 bidirectional cross-track + magnetic V1 reorder + free V1 placement!
  useEffect(() => {
    if (!videoClipDrag) return
    let snappedUndo = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - videoClipDrag.startX
      const dy = e.clientY - videoClipDrag.startY
      if (!snappedUndo && Math.abs(dx) < 3 && Math.abs(dy) < 6) return
      if (!snappedUndo) {
        pushUndoSnapshot()
        snappedUndo = true
        didDragRef.current = true
      }
      const st = useEditorStore.getState()
      const proj = st.project
      if (!proj) return
      const curClip = proj.clips.find((c) => c.id === videoClipDrag.clipId)
      if (!curClip) return

      // Determine target video track lane from pointer Y across [data-video-lane] DOM rows
      let targetTrack = curClip.track
      const container = scrollRef.current
      if (container) {
        const lanes = Array.from(container.querySelectorAll<HTMLElement>('[data-video-lane]'))
        let matched: string | null = null
        let v1Rect: DOMRect | null = null
        let topOverlayRect: DOMRect | null = null
        let topOverlayRank = 1
        for (const lane of lanes) {
          const tr = lane.dataset.videoLane || ''
          const r = lane.getBoundingClientRect()
          if (tr === 'V1') v1Rect = r
          const rk = videoTrackRank(tr)
          if (rk > topOverlayRank) {
            topOverlayRank = rk
            topOverlayRect = r
          }
          if (e.clientY >= r.top && e.clientY <= r.bottom) {
            matched = tr
          }
        }
        if (matched) {
          targetTrack = matched
        } else if (v1Rect && e.clientY >= v1Rect.top) {
          targetTrack = 'V1'
        } else if (topOverlayRect && e.clientY < topOverlayRect.top) {
          const extraSteps = Math.max(0, Math.floor((topOverlayRect.top - e.clientY) / 36))
          const nextRank = Math.min(8, topOverlayRank + (extraSteps > 0 ? 1 : 0))
          targetTrack = `V${Math.max(2, nextRank)}`
        } else if (v1Rect && e.clientY < v1Rect.top) {
          targetTrack = 'V2'
        }
      }

      if (st.trackLocks[targetTrack]) {
        targetTrack = curClip.track
      }
      setDropTrackHighlight(targetTrack !== curClip.track ? targetTrack : null)

      const rawStart = Math.max(0, videoClipDrag.origTlStart + dx / pxPerSec)
      let finalStart = rawStart
      if (snapEnabled && !(targetTrack === 'V1' && curClip.track === 'V1' && st.magnetEnabled)) {
        const sHead = computeSnapTime(rawStart, videoClipDrag.snapCandidates, pxPerSec)
        const sTail = computeSnapTime(rawStart + videoClipDrag.clipDur, videoClipDrag.snapCandidates, pxPerSec)
        if (sHead.snappedTo !== null) {
          finalStart = sHead.time
          setSnapGuideX(sHead.snappedTo * pxPerSec)
        } else if (sTail.snappedTo !== null) {
          finalStart = Math.max(0, sTail.time - videoClipDrag.clipDur)
          setSnapGuideX(sTail.snappedTo * pxPerSec)
        } else {
          setSnapGuideX(null)
        }
      } else {
        setSnapGuideX(null)
      }

      if (targetTrack === 'V1' && curClip.track === 'V1') {
        if (st.magnetEnabled) {
          const el = scrollRef.current
          const cursorTime = el
            ? Math.max(0, e.clientX - el.getBoundingClientRect().left + el.scrollLeft) / pxPerSec
            : finalStart + videoClipDrag.clipDur / 2
          const otherV1 = proj.clips.filter((c) => c.track === 'V1' && c.id !== videoClipDrag.clipId)
          let targetIdx = 0
          for (const oc of otherV1) {
            const mid = oc.disabled ? oc.timeline_start : oc.timeline_start + clipDuration(oc) / 2
            if (cursorTime > mid) targetIdx += 1
          }
          reorderV1ClipToIndex(videoClipDrag.clipId, targetIdx, true)
        } else {
          moveV1ClipFree(videoClipDrag.clipId, finalStart, true)
        }
      } else {
        moveClipAcrossTracks(videoClipDrag.clipId, targetTrack, finalStart, true)
      }
    }
    const onUp = () => {
      setVideoClipDrag(null)
      setSnapGuideX(null)
      setDropTrackHighlight(null)
      requestAnimationFrame(() => {
        didDragRef.current = false
      })
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [videoClipDrag, pxPerSec, snapEnabled, moveClipAcrossTracks, reorderV1ClipToIndex, moveV1ClipFree, pushUndoSnapshot])

  // 3. Independent Audio Track (BGM / SFX / Extracted) move + cross-track A1..A8 + edge trim
  useEffect(() => {
    if (!bgmDragState) return
    let snappedUndo = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - bgmDragState.startX
      const dy = e.clientY - bgmDragState.startY
      if (!snappedUndo && Math.abs(dx) < 3 && Math.abs(dy) < 6) return
      if (!snappedUndo) {
        pushUndoSnapshot()
        snappedUndo = true
      }
      const dt = dx / pxPerSec
      if (bgmDragState.mode === 'move') {
        const rawStart = Math.max(0, bgmDragState.origTlStart + dt)
        const dur = Math.max(0.2, bgmDragState.origSrcEnd - bgmDragState.origSrcStart)
        let finalStart = rawStart
        if (snapEnabled) {
          const sHead = computeSnapTime(rawStart, snapPoints, pxPerSec)
          const sTail = computeSnapTime(rawStart + dur, snapPoints, pxPerSec)
          if (sHead.snappedTo !== null) {
            finalStart = sHead.time
            setSnapGuideX(sHead.snappedTo * pxPerSec)
          } else if (sTail.snappedTo !== null) {
            finalStart = Math.max(0, sTail.time - dur)
            setSnapGuideX(sTail.snappedTo * pxPerSec)
          } else {
            setSnapGuideX(null)
          }
        }
        const dTrack = Math.round(dy / 40)
        const nextTrack = Math.max(0, Math.min(7, bgmDragState.origTrackIdx + dTrack))
        if (!useEditorStore.getState().trackLocks[`A${nextTrack + 1}`]) {
          moveBgmClip(bgmDragState.bgmId, finalStart, nextTrack, true)
        }
      } else if (bgmDragState.mode === 'left') {
        const ns = Math.max(0, Math.min(bgmDragState.origSrcEnd - 0.2, bgmDragState.origSrcStart + dt))
        const delta = ns - bgmDragState.origSrcStart
        trimBgmClip(bgmDragState.bgmId, ns, bgmDragState.origSrcEnd, Math.max(0, bgmDragState.origTlStart + delta), true)
      } else {
        const ne = Math.max(bgmDragState.origSrcStart + 0.2, Math.min(bgmDragState.maxDur, bgmDragState.origSrcEnd + dt))
        trimBgmClip(bgmDragState.bgmId, bgmDragState.origSrcStart, ne, undefined, true)
      }
    }
    const onUp = () => {
      setBgmDragState(null)
      setSnapGuideX(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [bgmDragState, pxPerSec, snapEnabled, snapPoints, moveBgmClip, trimBgmClip, pushUndoSnapshot])

  // 4. Voiceover Clip move + cross-track A1..A8 + edge trim
  useEffect(() => {
    if (!voDragState) return
    let snappedUndo = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - voDragState.startX
      const dy = e.clientY - voDragState.startY
      if (!snappedUndo && Math.abs(dx) < 3 && Math.abs(dy) < 6) return
      if (!snappedUndo) {
        pushUndoSnapshot()
        snappedUndo = true
      }
      const dt = dx / pxPerSec
      if (voDragState.mode === 'move') {
        const rawStart = Math.max(0, voDragState.origTlStart + dt)
        let finalStart = rawStart
        if (snapEnabled) {
          const sHead = computeSnapTime(rawStart, snapPoints, pxPerSec)
          if (sHead.snappedTo !== null) {
            finalStart = sHead.time
            setSnapGuideX(sHead.snappedTo * pxPerSec)
          } else {
            setSnapGuideX(null)
          }
        }
        const dTrack = Math.round(dy / 40)
        const nextTrack = Math.max(0, Math.min(7, voDragState.origTrackIdx + dTrack))
        if (!useEditorStore.getState().trackLocks[`A${nextTrack + 1}`]) {
          moveVoiceoverClip(voDragState.voId, finalStart, nextTrack, true)
        }
      } else if (voDragState.mode === 'left') {
        const ns = Math.round(Math.max(0, Math.min(voDragState.origEnd - 0.2, voDragState.origStart + dt)) * 100) / 100
        const delta = ns - voDragState.origStart
        updateVoiceover(
          voDragState.voId,
          { source_start: ns, timeline_start: Math.max(0, Math.round((voDragState.origTlStart + delta) * 100) / 100) },
          true,
        )
      } else {
        const ne =
          Math.round(
            Math.max(voDragState.origStart + 0.2, Math.min(voDragState.maxDur, voDragState.origEnd + dt)) * 100,
          ) / 100
        updateVoiceover(voDragState.voId, { source_end: ne }, true)
      }
    }
    const onUp = () => {
      setVoDragState(null)
      setSnapGuideX(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [voDragState, pxPerSec, snapEnabled, snapPoints, moveVoiceoverClip, updateVoiceover, pushUndoSnapshot])

  // 5. Adjustment Layer (调节层) drag & resize
  useEffect(() => {
    if (!adjDragState) return
    let snappedUndo = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - adjDragState.startX
      if (!snappedUndo && Math.abs(dx) < 3) return
      if (!snappedUndo) {
        pushUndoSnapshot()
        snappedUndo = true
      }
      const dt = dx / pxPerSec
      if (adjDragState.mode === 'move') {
        const raw = Math.max(0, adjDragState.origStart + dt)
        const snapped = snapEnabled ? computeSnapTime(raw, snapPoints, pxPerSec) : { time: raw, snappedTo: null }
        setSnapGuideX(snapped.snappedTo !== null ? snapped.snappedTo * pxPerSec : null)
        updateAdjustmentClip(adjDragState.adjId, { timeline_start: snapped.time }, true)
      } else if (adjDragState.mode === 'left') {
        const ns = Math.max(0, Math.min(adjDragState.origStart + adjDragState.origDur - 0.3, adjDragState.origStart + dt))
        const nd = Math.max(0.3, adjDragState.origStart + adjDragState.origDur - ns)
        updateAdjustmentClip(
          adjDragState.adjId,
          { timeline_start: Math.round(ns * 100) / 100, duration: Math.round(nd * 100) / 100 },
          true,
        )
      } else {
        const nd = Math.max(0.3, adjDragState.origDur + dt)
        updateAdjustmentClip(adjDragState.adjId, { duration: Math.round(nd * 100) / 100 }, true)
      }
    }
    const onUp = () => {
      setAdjDragState(null)
      setSnapGuideX(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [adjDragState, pxPerSec, snapEnabled, snapPoints, updateAdjustmentClip, pushUndoSnapshot])

  // 6. Subtitle move (horizontal + vertical across T1..T6) & edge trim
  useEffect(() => {
    if (!subTrimState) return
    let snapped = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - subTrimState.startX
      const dy = e.clientY - subTrimState.startY
      if (!snapped && Math.abs(dx) < 3 && Math.abs(dy) < 6) return
      if (!snapped) {
        pushUndoSnapshot()
        snapped = true
      }
      const dt = dx / pxPerSec
      if (subTrimState.mode === 'move') {
        const dTrack = Math.round(dy / 28)
        const nextTrack = Math.max(0, Math.min(subTrimState.maxTracks - 1, subTrimState.origTrackIdx + dTrack))
        const dur = Math.max(0.15, subTrimState.origEnd - subTrimState.origStart)
        const rawStart = Math.max(0, subTrimState.origStart + dt)
        const snap = snapEnabled ? computeSnapTime(rawStart, snapPoints, pxPerSec) : { time: rawStart, snappedTo: null }
        setSnapGuideX(snap.snappedTo !== null ? snap.snappedTo * pxPerSec : null)
        moveSubtitleOnTimeline(subTrimState.subId, snap.time, snap.time + dur, nextTrack, true)
      } else if (subTrimState.isStandalone) {
        if (subTrimState.mode === 'left') {
          moveSubtitleOnTimeline(subTrimState.subId, subTrimState.origStart + dt, subTrimState.origEnd, undefined, true)
        } else {
          moveSubtitleOnTimeline(subTrimState.subId, subTrimState.origStart, subTrimState.origEnd + dt, undefined, true)
        }
      } else {
        if (subTrimState.mode === 'left') {
          updateSubtitleRange(subTrimState.subId, subTrimState.origStart + dt, subTrimState.origEnd, true)
        } else {
          updateSubtitleRange(subTrimState.subId, subTrimState.origStart, subTrimState.origEnd + dt, true)
        }
      }
    }
    const onUp = () => {
      setSubTrimState(null)
      setSnapGuideX(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [subTrimState, pxPerSec, snapEnabled, snapPoints, updateSubtitleRange, moveSubtitleOnTimeline, pushUndoSnapshot])

  // 7. TextOverlay drag & right-edge resize on T 贴片 track
  useEffect(() => {
    if (!ovDragState) return
    let snapped = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - ovDragState.startX
      if (!snapped && Math.abs(dx) < 3) return
      if (!snapped) {
        pushUndoSnapshot()
        snapped = true
      }
      const dt = dx / pxPerSec
      if (ovDragState.mode === 'move') {
        const raw = Math.max(0, ovDragState.origStart + dt)
        const snap = snapEnabled ? computeSnapTime(raw, snapPoints, pxPerSec) : { time: raw, snappedTo: null }
        setSnapGuideX(snap.snappedTo !== null ? snap.snappedTo * pxPerSec : null)
        updateTextOverlay(ovDragState.ovId, { timeline_start: Math.round(snap.time * 100) / 100 }, true)
      } else {
        const nd = Math.round(Math.max(0.3, Math.min(60, ovDragState.origDur + dt)) * 100) / 100
        updateTextOverlay(ovDragState.ovId, { duration: nd }, true)
      }
    }
    const onUp = () => {
      setOvDragState(null)
      setSnapGuideX(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [ovDragState, pxPerSec, snapEnabled, snapPoints, updateTextOverlay, pushUndoSnapshot])

  // 8. V1 stem fade-in / fade-out dot drag
  useEffect(() => {
    if (!fadeDrag) return
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - fadeDrag.startX
      const dt = dx / pxPerSec
      const raw = fadeDrag.edge === 'in' ? fadeDrag.origVal + dt : fadeDrag.origVal - dt
      const clamped = Math.round(Math.max(0, Math.min(fadeDrag.maxDur, raw)) * 10) / 10
      updateClipAudio(
        fadeDrag.clipId,
        fadeDrag.edge === 'in' ? { fade_in: clamped } : { fade_out: clamped },
        true,
      )
    }
    const onUp = () => setFadeDrag(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [fadeDrag, pxPerSec, updateClipAudio])

  // 9. Multi-Track Synchronized Group Drag (for 向右全选 / 向左全选 / 框选 / 多选)
  useEffect(() => {
    if (!groupDragState) return
    let snappedUndo = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - groupDragState.startX
      if (!snappedUndo && Math.abs(dx) < 3) return
      if (!snappedUndo) {
        pushUndoSnapshot()
        snappedUndo = true
        didDragRef.current = true
      }
      let delta = dx / pxPerSec
      if (snapEnabled && groupDragState.snapCandidates.length > 0) {
        const rawAnchor = groupDragState.anchorOrigStart + delta
        const s = computeSnapTime(rawAnchor, groupDragState.snapCandidates, pxPerSec)
        if (s.snappedTo !== null) {
          delta = s.time - groupDragState.anchorOrigStart
          setSnapGuideX(s.snappedTo * pxPerSec)
        } else {
          setSnapGuideX(null)
        }
      } else {
        setSnapGuideX(null)
      }
      const clampedDelta = Math.max(groupDragState.minDelta, Math.min(groupDragState.maxDelta, delta))
      moveSelectedItemsFromSnapshot(groupDragState.snapshot, clampedDelta, true)
    }
    const onUp = () => {
      if (!snappedUndo && groupDragState.clickedFallback) {
        const fb = groupDragState.clickedFallback
        if (fb.kind === 'clip') selectClip(fb.id)
        else if (fb.kind === 'bgm') selectBgm(fb.id)
        else if (fb.kind === 'vo') selectVoiceover(fb.id)
        else if (fb.kind === 'sub') selectSubtitle(fb.id)
        else if (fb.kind === 'ov') selectOverlay(fb.id)
        else if (fb.kind === 'adj') selectAdjustment(fb.id)
        else if (fb.kind === 'fx') selectEffect(fb.id)
        else if (fb.kind === 'stk') selectSticker(fb.id)
      }
      setGroupDragState(null)
      setSnapGuideX(null)
      requestAnimationFrame(() => {
        didDragRef.current = false
      })
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [
    groupDragState,
    pxPerSec,
    snapEnabled,
    moveSelectedItemsFromSnapshot,
    pushUndoSnapshot,
    selectClip,
    selectBgm,
    selectVoiceover,
    selectSubtitle,
    selectOverlay,
    selectAdjustment,
    selectEffect,
    selectSticker,
  ])

  // 10. Visual Video Keyframe Diamond horizontal drag
  useEffect(() => {
    if (!kfDrag) return
    const onMove = (e: MouseEvent) => {
      const dt = (e.clientX - kfDrag.startX) / pxPerSec
      updateClipKeyframeTime(kfDrag.clipId, kfDrag.kfId, Math.max(0, kfDrag.origTime + dt), true)
    }
    const onUp = () => setKfDrag(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [kfDrag, pxPerSec, updateClipKeyframeTime])

  // 11. Visual Audio Volume Keyframe Dot drag (horizontal time + vertical volume!)
  useEffect(() => {
    if (!akfDrag) return
    const onMove = (e: MouseEvent) => {
      const dt = (e.clientX - akfDrag.startX) / pxPerSec
      const dv = -(e.clientY - akfDrag.startY) / 28
      const nextT = Math.round(Math.max(0, Math.min(akfDrag.maxDur, akfDrag.origTime + dt)) * 100) / 100
      const nextV = Math.round(Math.max(0, Math.min(1.8, akfDrag.origVol + dv)) * 100) / 100
      updateBgmVolumeKeyframe(akfDrag.bgmId, akfDrag.kfId, { time: nextT, volume: nextV }, true)
    }
    const onUp = () => setAkfDrag(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [akfDrag, pxPerSec, updateBgmVolumeKeyframe])

  // 12. Effect Clip drag & resize
  useEffect(() => {
    if (!efDragState) return
    let snappedUndo = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - efDragState.startX
      if (!snappedUndo && Math.abs(dx) < 3) return
      if (!snappedUndo) {
        pushUndoSnapshot()
        snappedUndo = true
      }
      const dt = dx / pxPerSec
      if (efDragState.mode === 'move') {
        const raw = Math.max(0, efDragState.origStart + dt)
        const s = snapEnabled ? computeSnapTime(raw, snapPoints, pxPerSec) : { time: raw, snappedTo: null }
        setSnapGuideX(s.snappedTo !== null ? s.snappedTo * pxPerSec : null)
        updateEffectClip(efDragState.efId, { timeline_start: s.time }, true)
      } else if (efDragState.mode === 'left') {
        const ns = Math.max(0, Math.min(efDragState.origStart + efDragState.origDur - 0.3, efDragState.origStart + dt))
        const nd = Math.max(0.3, efDragState.origStart + efDragState.origDur - ns)
        updateEffectClip(efDragState.efId, { timeline_start: Math.round(ns * 100) / 100, duration: Math.round(nd * 100) / 100 }, true)
      } else {
        updateEffectClip(efDragState.efId, { duration: Math.round(Math.max(0.3, efDragState.origDur + dt) * 100) / 100 }, true)
      }
    }
    const onUp = () => {
      setEfDragState(null)
      setSnapGuideX(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [efDragState, pxPerSec, snapEnabled, snapPoints, updateEffectClip, pushUndoSnapshot])

  // 13. Sticker Clip drag & resize
  useEffect(() => {
    if (!stkDragState) return
    let snappedUndo = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - stkDragState.startX
      if (!snappedUndo && Math.abs(dx) < 3) return
      if (!snappedUndo) {
        pushUndoSnapshot()
        snappedUndo = true
      }
      const dt = dx / pxPerSec
      if (stkDragState.mode === 'move') {
        const raw = Math.max(0, stkDragState.origStart + dt)
        const s = snapEnabled ? computeSnapTime(raw, snapPoints, pxPerSec) : { time: raw, snappedTo: null }
        setSnapGuideX(s.snappedTo !== null ? s.snappedTo * pxPerSec : null)
        updateStickerClip(stkDragState.stkId, { timeline_start: s.time }, true)
      } else if (stkDragState.mode === 'left') {
        const ns = Math.max(0, Math.min(stkDragState.origStart + stkDragState.origDur - 0.3, stkDragState.origStart + dt))
        const nd = Math.max(0.3, stkDragState.origStart + stkDragState.origDur - ns)
        updateStickerClip(stkDragState.stkId, { timeline_start: Math.round(ns * 100) / 100, duration: Math.round(nd * 100) / 100 }, true)
      } else {
        updateStickerClip(stkDragState.stkId, { duration: Math.round(Math.max(0.3, stkDragState.origDur + dt) * 100) / 100 }, true)
      }
    }
    const onUp = () => {
      setStkDragState(null)
      setSnapGuideX(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [stkDragState, pxPerSec, snapEnabled, snapPoints, updateStickerClip, pushUndoSnapshot])

  // 14. Rubber-Band Marquee Box Multi-Select (stable listener via ref, no 60fps re-attach churn!)
  const isMarqueeActive = marquee !== null
  useEffect(() => {
    if (!isMarqueeActive) return
    const onMove = (e: MouseEvent) => {
      const el = scrollRef.current
      if (!el || !marqueeRef.current) return
      const rect = el.getBoundingClientRect()
      const cx = Math.max(0, e.clientX - rect.left + el.scrollLeft)
      const cy = Math.max(0, e.clientY - rect.top)
      const next = { ...marqueeRef.current, curX: cx, curY: cy }
      marqueeRef.current = next
      setMarquee(next)
    }
    const onUp = () => {
      const m = marqueeRef.current
      marqueeRef.current = null
      setMarquee(null)
      const st = useEditorStore.getState()
      if (!m || !st.project) return
      if (Math.abs(m.curX - m.startX) < 8) return
      const tMin = Math.min(m.startX, m.curX) / st.pxPerSec
      const tMax = Math.max(m.startX, m.curX) / st.pxPerSec
      const hits = st.project.clips
        .filter(
          (c) =>
            !c.disabled &&
            !st.trackLocks[c.track] &&
            c.timeline_start + clipDuration(c) > tMin &&
            c.timeline_start < tMax,
        )
        .map((c) => c.id)
      if (hits.length > 0) {
        st.setSelectedClipIds(hits)
        st.showToast(`已框选 ${hits.length} 个片段（可批量删除或右键新建复合片段）`, 'info')
      }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [isMarqueeActive])

  // Microphone Voiceover Recorder (3-2-1 countdown -> record synced with picture!)
  const handleToggleVoiceover = async (replaceVo?: { id: string; timelineStart: number; name: string }) => {
    if (!project) return
    if (recState === 'recording') {
      recorderRef.current?.stop()
      setIsPlaying(false)
      setRecState('idle')
      return
    }
    if (recState === 'countdown') return

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (replaceVo) setPlayhead(replaceVo.timelineStart)
      setRecState('countdown')
      setCountdownNum(3)
      for (const n of [3, 2, 1]) {
        setCountdownNum(n)
        await new Promise((r) => setTimeout(r, 700))
      }

      recStartTlRef.current = replaceVo ? replaceVo.timelineStart : useEditorStore.getState().playhead
      recChunksRef.current = []
      const mr = new MediaRecorder(stream)
      recorderRef.current = mr

      mr.ondataavailable = (ev) => {
        if (ev.data.size > 0) recChunksRef.current.push(ev.data)
      }
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop())
        const blob = new Blob(recChunksRef.current, { type: mr.mimeType || 'audio/webm' })
        if (blob.size < 200) return
        try {
          showToast(replaceVo ? '正在保存重录旁白...' : '正在保存后期旁白录音...', 'info')
          if (replaceVo) deleteVoiceover(replaceVo.id)
          await api.uploadVoiceover(
            project.id,
            blob,
            recStartTlRef.current,
            replaceVo ? replaceVo.name : `旁白 ${(project.voiceover_clips?.length || 0) + 1}`,
          )
          await reloadCurrentProject()
          showToast(
            replaceVo ? '重录旁白已替换原片段' : '后期旁白已添加到独立音频轨（同步导出剪映与 MP4）',
            'success',
          )
        } catch (err) {
          showToast(`旁白保存失败: ${String(err)}`, 'error')
        }
      }

      setRecState('recording')
      mr.start()
      setIsPlaying(true)
      showToast('正在录音旁白，再次点击红色按钮停止', 'info')
    } catch (err) {
      setRecState('idle')
      showToast(`无法访问麦克风: ${String(err)}`, 'error')
    }
  }

  if (!project) return null

  const v1All = project.clips.filter((c) => c.track === 'V1')
  const v1Visible = showDisabledClips ? v1All : v1All.filter((c) => !c.disabled)
  const markers = project.markers || []
  const textOverlays = project.text_overlays || []
  const voiceovers = project.voiceover_clips || []
  const bgmClips = project.bgm_clips || []
  const adjustmentClips = project.adjustment_clips || []
  const effectClips = project.effect_clips || []
  const stickerClips = project.sticker_clips || []

  const videoTrackCount = getVideoTrackCount(project)
  const audioTrackCount = getAudioTrackCount(project)
  const subTrackCount = getSubtitleTrackCount(project)
  // Overlay video tracks stack UPWARD above V1: [V4, V3, V2]
  const overlayVideoTracks = Array.from({ length: Math.max(0, videoTrackCount - 1) }, (_, i) => `V${videoTrackCount - i}`)
  const audioTrackIndices = Array.from({ length: audioTrackCount }, (_, i) => i)
  const subTrackIndices = Array.from({ length: subTrackCount }, (_, i) => i)

  const v1Layout: Array<{ clip: TimelineClip; x: number; w: number }> = []
  let xCursor = 0
  for (const c of v1Visible) {
    const dur = clipDuration(c)
    const w = Math.max(c.disabled ? 22 : 28, dur * pxPerSec)
    const x = c.disabled ? xCursor : c.timeline_start * pxPerSec
    v1Layout.push({ clip: c, x: showDisabledClips ? xCursor : x, w })
    xCursor += w
  }

  const maxOverlayEnd = project.clips
    .filter((c) => c.track !== 'V1' && !c.disabled)
    .reduce((m, c) => Math.max(m, c.timeline_start + clipDuration(c)), 0)
  const maxBgmEnd = bgmClips.reduce(
    (m, b) => Math.max(m, b.timeline_start + Math.max(0.1, (b.source_end > b.source_start ? b.source_end : b.duration) - (b.source_start || 0))),
    0,
  )
  const maxVoEnd = voiceovers.reduce((m, v) => {
    const s0 = v.source_start ?? 0
    const s1 = v.source_end && v.source_end > s0 ? v.source_end : v.duration
    return Math.max(m, v.timeline_start + Math.max(0.1, s1 - s0))
  }, 0)
  const maxSubEnd = mappedSubs.reduce((m, s) => Math.max(m, s.end), 0)
  const maxOvEnd = textOverlays.reduce((m, o) => Math.max(m, o.timeline_start + o.duration), 0)
  const maxAdjEnd = adjustmentClips.reduce((m, a) => Math.max(m, a.timeline_start + a.duration), 0)
  const maxEfEnd = effectClips.reduce((m, e) => Math.max(m, e.timeline_start + e.duration), 0)
  const maxStkEnd = stickerClips.reduce((m, s) => Math.max(m, s.timeline_start + s.duration), 0)

  const timelineWidth = Math.max(
    960,
    Math.max(totalDur, maxOverlayEnd, maxBgmEnd, maxVoEnd, maxSubEnd, maxOvEnd, maxAdjEnd, maxEfEnd, maxStkEnd) * pxPerSec + 280,
    xCursor + 280,
  )
  const tickStep = pxPerSec >= 90 ? 1 : pxPerSec >= 35 ? 2 : pxPerSec >= 18 ? 5 : 10
  const maxTickSec = Math.ceil(timelineWidth / pxPerSec)
  // Virtualize ruler ticks to visible scroll viewport (+200px overscan) so 1-hour timelines stay silky 60fps!
  const visStartSec = Math.max(0, Math.floor((scrollWindow.left - 200) / pxPerSec / tickStep) * tickStep)
  const visEndSec = Math.min(maxTickSec, Math.ceil((scrollWindow.left + scrollWindow.width + 200) / pxPerSec))
  const ticks: number[] = []
  for (let s = visStartSec; s <= visEndSec; s += tickStep) ticks.push(s)

  const clientXToPx = (clientX: number) => {
    const el = scrollRef.current
    if (!el) return 0
    const rect = el.getBoundingClientRect()
    return Math.max(0, clientX - rect.left + el.scrollLeft)
  }
  const clientXToTime = (clientX: number) => clientXToPx(clientX) / pxPerSec

  const zoomAnchoredAt = (nextPxPerSec: number, anchorTimeSec: number, anchorViewportX?: number) => {
    const clamped = Math.max(8, Math.min(200, nextPxPerSec))
    const el = scrollRef.current
    if (el) {
      const targetScreenX = anchorViewportX ?? (anchorTimeSec * pxPerSec - el.scrollLeft)
      setPxPerSec(clamped)
      requestAnimationFrame(() => {
        if (scrollRef.current) {
          scrollRef.current.scrollLeft = Math.max(0, anchorTimeSec * clamped - targetScreenX)
        }
      })
    } else {
      setPxPerSec(clamped)
    }
  }

  const handleRulerMouseDown = (e: React.MouseEvent) => {
    setIsPlaying(false)
    setScrubbing(true)
    setPlayhead(clientXToTime(e.clientX))
  }

  const handleTrackMouseMove = (e: React.MouseEvent) => {
    const x = clientXToPx(e.clientX)
    if (toolMode === 'razor' || toolMode === 'select_forward' || toolMode === 'select_backward') setRazorHoverX(x)
    else if (razorHoverX !== null) setRazorHoverX(null)
    if (scrubbing) {
      setPlayhead(x / pxPerSec)
    } else if (skimmerEnabled && toolMode === 'select') {
      setSkimmerTime(Math.max(0, x / pxPerSec))
    }
  }

  const handleWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault()
      const el = scrollRef.current
      const rect = el?.getBoundingClientRect()
      const anchorX = rect ? e.clientX - rect.left : undefined
      const anchorTime = clientXToTime(e.clientX)
      zoomAnchoredAt(pxPerSec * (e.deltaY < 0 ? 1.15 : 0.87), anchorTime, anchorX)
    } else if (scrollRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.shiftKey) {
      scrollRef.current.scrollLeft += e.deltaY
    }
  }

  const openItemContextMenu = (
    e: React.MouseEvent,
    kind: 'adj' | 'fx' | 'stk' | 'ov' | 'sub' | 'bgm' | 'vo' | 'marker',
    id: string,
    label: string,
    locked = false,
  ) => {
    e.preventDefault()
    e.stopPropagation()
    setContextMenu(null)
    setTransitionPopover(null)
    const x = Math.min(e.clientX, window.innerWidth - 190)
    const y = Math.max(12, Math.min(e.clientY - 12, window.innerHeight - 160))
    setItemContextMenu({ x, y, kind, id, label, locked })
  }

  const handleDropAssetOnTrack = (e: React.DragEvent, track: string) => {
    e.preventDefault()
    setDropTrackHighlight(null)
    const assetId = e.dataTransfer.getData('application/x-vlogcut-asset-id')
    if (!assetId) return
    if (trackLocks[track]) {
      showToast(`轨道 ${track} 已锁定，请先解锁后再拖入素材`, 'info')
      return
    }
    if (track === '__NEW_VIDEO__') {
      const nextTrack = addVideoTrack()
      addAssetToTimeline(assetId, nextTrack, undefined, undefined, clientXToTime(e.clientX))
      return
    }
    addAssetToTimeline(assetId, track, undefined, undefined, track === 'V1' ? undefined : clientXToTime(e.clientX))
  }

  const openClipContextMenu = (e: React.MouseEvent, clipId: string) => {
    e.preventDefault()
    e.stopPropagation()
    setTransitionPopover(null)
    if (!selectedClipIds.includes(clipId)) {
      selectClip(clipId)
    }
    const menuW = 224
    const menuH = 460
    const x = Math.min(e.clientX, window.innerWidth - menuW - 12)
    const y = Math.max(12, Math.min(e.clientY - 20, window.innerHeight - menuH - 12))
    setContextMenu({ x, y, clipId })
  }

  const totalSelectedCount =
    selectedClipIds.length +
    selectedBgmIds.length +
    selectedVoiceoverIds.length +
    selectedSubtitleIds.length +
    selectedOverlayIds.length +
    selectedAdjustmentIds.length +
    selectedEffectIds.length +
    selectedStickerIds.length

  const buildClipSnapCandidates = (excludeClipId: string) => {
    const pts = new Set<number>([0, playhead])
    for (const c of project.clips) {
      if (c.disabled || c.id === excludeClipId) continue
      pts.add(c.timeline_start)
      pts.add(c.timeline_start + clipDuration(c))
    }
    for (const b of project.bgm_clips || []) {
      const s0 = b.source_start || 0
      const s1 = b.source_end > s0 ? b.source_end : b.duration
      const spd = Math.max(0.5, b.speed || 1)
      const dur = Math.max(0.1, (s1 - s0) / spd)
      pts.add(b.timeline_start)
      pts.add(b.timeline_start + dur)
      for (const bt of b.beat_markers || []) {
        if (bt >= s0 && bt <= s1) pts.add(b.timeline_start + (bt - s0) / spd)
      }
    }
    for (const v of project.voiceover_clips || []) {
      const s0 = v.source_start ?? 0
      const s1 = v.source_end && v.source_end > s0 ? v.source_end : v.duration
      const spd = Math.max(0.5, v.speed || 1)
      pts.add(v.timeline_start)
      pts.add(v.timeline_start + Math.max(0.1, (s1 - s0) / spd))
    }
    for (const m of project.markers || []) pts.add(m.time)
    return Array.from(pts)
  }

  const startGroupDragFromCurrentSelection = (
    startX: number,
    anchorOrigStart: number,
    clickedFallback?: { kind: 'clip' | 'bgm' | 'vo' | 'sub' | 'ov' | 'adj' | 'fx' | 'stk'; id: string },
  ) => {
    const st = useEditorStore.getState()
    const proj = st.project
    if (!proj) return false
    const locks = st.trackLocks
    const clipSet = new Set(st.selectedClipIds)
    const bgmSet = new Set(st.selectedBgmIds)
    const voSet = new Set(st.selectedVoiceoverIds)
    const subSet = new Set(st.selectedSubtitleIds)
    const ovSet = new Set(st.selectedOverlayIds)
    const adjSet = new Set(st.selectedAdjustmentIds)
    const fxSet = new Set(st.selectedEffectIds)
    const stkSet = new Set(st.selectedStickerIds)

    const snapshot: MultiTrackDragSnapshot = {
      clipStarts: {},
      bgmStarts: {},
      voStarts: {},
      subRanges: {},
      overlayStarts: {},
      adjStarts: {},
      effectStarts: {},
      stickerStarts: {},
      hasV1Clip: false,
    }
    let minItemStart = Infinity
    const selectedV1AssetIds = new Set<string>()
    for (const c of proj.clips) {
      if (c.disabled || !clipSet.has(c.id) || locks[c.track]) continue
      snapshot.clipStarts[c.id] = c.timeline_start
      if (c.track === 'V1') {
        snapshot.hasV1Clip = true
        selectedV1AssetIds.add(c.asset_id)
      }
      if (c.timeline_start < minItemStart) minItemStart = c.timeline_start
    }
    for (const b of proj.bgm_clips || []) {
      if (b.disabled || !bgmSet.has(b.id) || locks[`A${(b.track_index ?? 0) + 1}`]) continue
      snapshot.bgmStarts[b.id] = b.timeline_start
      if (b.timeline_start < minItemStart) minItemStart = b.timeline_start
    }
    for (const v of proj.voiceover_clips || []) {
      if (v.disabled || !voSet.has(v.id) || locks[`A${(v.track_index ?? 1) + 1}`]) continue
      snapshot.voStarts[v.id] = v.timeline_start
      if (v.timeline_start < minItemStart) minItemStart = v.timeline_start
    }
    const curMappedSubs = mapSubtitlesToTimeline(proj)
    for (const ms of curMappedSubs) {
      if (!subSet.has(ms.id) || locks[`T${(ms.track_index ?? 0) + 1}`]) continue
      const raw = proj.subtitles.find((x) => x.id === ms.id)
      if (!raw) continue
      const isIndependent = !raw.asset_id || (raw.timeline_start != null && raw.timeline_end != null)
      // Clip-bound subtitles automatically move with their parent V1 clip when that clip is also selected
      if (!isIndependent && raw.asset_id && selectedV1AssetIds.has(raw.asset_id)) continue
      if (!snapshot.subRanges[ms.id]) {
        snapshot.subRanges[ms.id] = { start: ms.start, end: ms.end }
        if (ms.start < minItemStart) minItemStart = ms.start
      }
    }
    if (!locks['OV']) {
      for (const o of proj.text_overlays || []) {
        if (!ovSet.has(o.id)) continue
        snapshot.overlayStarts[o.id] = o.timeline_start
        if (o.timeline_start < minItemStart) minItemStart = o.timeline_start
      }
    }
    if (!locks['ADJ']) {
      for (const a of proj.adjustment_clips || []) {
        if (!adjSet.has(a.id)) continue
        snapshot.adjStarts[a.id] = a.timeline_start
        if (a.timeline_start < minItemStart) minItemStart = a.timeline_start
      }
    }
    if (!locks['FX']) {
      for (const e of proj.effect_clips || []) {
        if (e.disabled || !fxSet.has(e.id)) continue
        snapshot.effectStarts[e.id] = e.timeline_start
        if (e.timeline_start < minItemStart) minItemStart = e.timeline_start
      }
    }
    if (!locks['STK']) {
      for (const s of proj.sticker_clips || []) {
        if (s.disabled || !stkSet.has(s.id)) continue
        snapshot.stickerStarts[s.id] = s.timeline_start
        if (s.timeline_start < minItemStart) minItemStart = s.timeline_start
      }
    }

    if (!Number.isFinite(minItemStart)) return false

    // Prevent selected V1 clips from overlapping adjacent unselected V1 clips
    let minDelta = -minItemStart
    let maxDelta = Infinity
    if (snapshot.hasV1Clip) {
      const activeV1 = proj.clips
        .filter((c) => c.track === 'V1' && !c.disabled)
        .sort((a, b) => a.timeline_start - b.timeline_start)
      const selV1 = activeV1.filter((c) => snapshot.clipStarts[c.id] !== undefined)
      const unselV1 = activeV1.filter((c) => snapshot.clipStarts[c.id] === undefined)
      for (const sc of selV1) {
        const scEnd = sc.timeline_start + clipDuration(sc)
        for (const uc of unselV1) {
          const ucEnd = uc.timeline_start + clipDuration(uc)
          if (ucEnd <= sc.timeline_start + 0.01) {
            minDelta = Math.max(minDelta, ucEnd - sc.timeline_start)
          }
          if (uc.timeline_start >= scEnd - 0.01) {
            maxDelta = Math.min(maxDelta, uc.timeline_start - scEnd)
          }
        }
      }
      if (maxDelta < minDelta) maxDelta = minDelta
    }

    // Build snap points from UNSELECTED items + playhead + markers
    const snapCands = new Set<number>([0, st.playhead])
    for (const c of proj.clips) {
      if (c.disabled || snapshot.clipStarts[c.id] !== undefined) continue
      snapCands.add(c.timeline_start)
      snapCands.add(c.timeline_start + clipDuration(c))
    }
    for (const b of proj.bgm_clips || []) {
      if (b.disabled || snapshot.bgmStarts[b.id] !== undefined) continue
      const s0 = b.source_start || 0
      const s1 = b.source_end > s0 ? b.source_end : b.duration
      const dur = Math.max(0.1, (s1 - s0) / Math.max(0.5, b.speed || 1))
      snapCands.add(b.timeline_start)
      snapCands.add(b.timeline_start + dur)
    }
    for (const m of proj.markers || []) snapCands.add(m.time)

    setGroupDragState({
      startX,
      anchorOrigStart,
      minDelta,
      maxDelta,
      snapshot,
      snapCandidates: Array.from(snapCands),
      clickedFallback,
    })
    return true
  }

  const tryStartExistingGroupDrag = (
    e: React.MouseEvent,
    kind: 'clip' | 'bgm' | 'vo' | 'sub' | 'ov' | 'adj' | 'fx' | 'stk',
    id: string,
    anchorOrigStart: number,
  ): boolean => {
    if (totalSelectedCount <= 1) return false
    const inSel =
      (kind === 'clip' && selectedClipIds.includes(id)) ||
      (kind === 'bgm' && selectedBgmIds.includes(id)) ||
      (kind === 'vo' && selectedVoiceoverIds.includes(id)) ||
      (kind === 'sub' && selectedSubtitleIds.includes(id)) ||
      (kind === 'ov' && selectedOverlayIds.includes(id)) ||
      (kind === 'adj' && selectedAdjustmentIds.includes(id)) ||
      (kind === 'fx' && selectedEffectIds.includes(id)) ||
      (kind === 'stk' && selectedStickerIds.includes(id))
    if (!inSel) return false
    return startGroupDragFromCurrentSelection(e.clientX, anchorOrigStart, { kind, id })
  }

  const handleDirectionalMouseDown = (
    e: React.MouseEvent,
    itemStart: number,
    itemEnd: number,
    trackKey: string,
  ): boolean => {
    if (toolMode !== 'select_forward' && toolMode !== 'select_backward') return false
    e.stopPropagation()
    const dir = toolMode === 'select_forward' ? 'forward' : 'backward'
    const anchor = dir === 'forward' ? itemStart : itemEnd
    const count = selectTimelineDirection(anchor, dir, e.shiftKey ? trackKey : null)
    if (count > 0) {
      startGroupDragFromCurrentSelection(e.clientX, itemStart)
    }
    return true
  }

  const selectedClip = project.clips.find((c) => c.id === selectedClipId) ?? null
  const activePlayheadV1Clip = findActiveV1AtTime(project.clips, playhead)?.clip ?? null
  const toolbarTargetClip = selectedClip ?? activePlayheadV1Clip
  const toolbarTargetAsset = toolbarTargetClip
    ? project.assets.find((a) => a.id === toolbarTargetClip.asset_id) ?? null
    : null
  const toolbarHasCrop = Boolean(
    toolbarTargetClip?.transform.crop &&
      (toolbarTargetClip.transform.crop.top > 0.001 ||
        toolbarTargetClip.transform.crop.bottom > 0.001 ||
        toolbarTargetClip.transform.crop.left > 0.001 ||
        toolbarTargetClip.transform.crop.right > 0.001),
  )
  const ctxClip = contextMenu ? project.clips.find((c) => c.id === contextMenu.clipId) ?? null : null
  const trClip = transitionPopover ? project.clips.find((c) => c.id === transitionPopover.clipId) ?? null : null
  const disabledCount = v1All.filter((c) => c.disabled).length

  // Multi-sequence tab list
  const activeSeqId = project.active_sequence_id || 'seq_main'
  const activeSeqName = project.active_sequence_name || '时间线01'
  const seqTabs =
    project.sequences && project.sequences.length > 0
      ? project.sequences.some((s) => s.id === activeSeqId)
        ? project.sequences
        : [{ id: activeSeqId, name: activeSeqName }, ...project.sequences]
      : [{ id: activeSeqId, name: activeSeqName }]

  const anySoloAudio = Object.values(trackSolo).some(Boolean)

  return (
    <section
      style={{ height: timelineHeight }}
      className="bg-[#141518] border-t border-[#262930] flex flex-col shrink-0 select-none relative"
      onMouseUp={() => setScrubbing(false)}
      onMouseLeave={() => {
        setScrubbing(false)
        setRazorHoverX(null)
        setSkimmerTime(null)
      }}
    >
      {/* Draggable Top Height Splitter */}
      <div
        onMouseDown={(e) => {
          e.preventDefault()
          setResizingHeight({ startY: e.clientY, origH: timelineHeight })
        }}
        onDoubleClick={() => setTimelineHeight(344)}
        className="absolute -top-1 left-0 right-0 h-2 cursor-ns-resize z-40 hover:bg-[#00D4DA]/40 transition-colors"
        title="上下拖动调整时间轴高度（双击恢复默认）"
      />
      {/* Jianying-Style Multi-Timeline Sequence Tabs Bar */}
      <div className="h-6 px-2 bg-[#131418] border-b border-[#22252E] flex items-center gap-1 shrink-0 overflow-x-auto">
        {seqTabs.map((seq) => {
          const isAct = seq.id === activeSeqId
          return (
            <div
              key={seq.id}
              onClick={() => switchSequence(seq.id)}
              onDoubleClick={() => {
                setEditingSeqId(seq.id)
                setEditingSeqName(seq.name)
              }}
              className={`group flex items-center gap-1.5 px-2.5 h-5 rounded-t text-[11px] cursor-pointer transition shrink-0 ${
                isAct
                  ? 'bg-[#1D2027] text-zinc-100 font-medium border-t border-x border-[#2F3442]'
                  : 'text-zinc-500 hover:text-zinc-300 hover:bg-[#191B21]'
              }`}
              title="单击切换时间线，双击重命名"
            >
              {editingSeqId === seq.id ? (
                <input
                  autoFocus
                  value={editingSeqName}
                  onChange={(e) => setEditingSeqName(e.target.value)}
                  onBlur={() => {
                    renameSequence(seq.id, editingSeqName)
                    setEditingSeqId(null)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      renameSequence(seq.id, editingSeqName)
                      setEditingSeqId(null)
                    } else if (e.key === 'Escape') {
                      setEditingSeqId(null)
                    }
                  }}
                  onClick={(e) => e.stopPropagation()}
                  className="bg-[#101216] border border-[#00D4DA] rounded px-1 text-[10px] text-white w-24 outline-none"
                />
              ) : (
                <span className="max-w-[140px] truncate">{seq.name}</span>
              )}
              {seqTabs.length > 1 && (
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    deleteSequence(seq.id)
                  }}
                  className="opacity-0 group-hover:opacity-100 text-zinc-500 hover:text-red-400 text-[10px] leading-none"
                  title="关闭此时间线"
                >
                  ×
                </button>
              )}
            </div>
          )
        })}
        <button
          onClick={() => createSequence()}
          className="px-1.5 h-4 rounded hover:bg-[#232732] text-zinc-400 hover:text-[#00D4DA] flex items-center gap-0.5 text-[10px]"
          title="新建一条独立时间线序列（多时间线草稿）"
        >
          <Plus className="w-3 h-3" />
          <span className="hidden md:inline">新时间线</span>
        </button>
      </div>

      {/* Jianying Pro Timeline Toolbar */}
      <div className="h-9 px-3 bg-[#181A1E] border-b border-[#262930] flex items-center justify-between shrink-0 overflow-x-auto">
        <div className="flex items-center gap-1 shrink-0">
          {/* + Add Track Menu (V / A / T / Adjustment) */}
          <div className="relative">
            <button
              onClick={(e) => {
                e.stopPropagation()
                setShowAddTrackMenu((v) => !v)
              }}
              className="flex items-center gap-1 px-2 py-1 rounded bg-[#00D4DA]/15 hover:bg-[#00D4DA]/25 border border-[#00D4DA]/45 text-[#00D4DA] text-[11px] font-medium transition mr-1"
              title="新增视频轨 / 音频轨 / 字幕轨 / 调节层"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>加轨道</span>
            </button>
            {showAddTrackMenu && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="fixed z-50 mt-1 w-44 bg-[#1C1F27] border border-[#323846] rounded-lg shadow-2xl py-1 text-xs text-zinc-200"
                style={{ left: 12, bottom: 272 }}
              >
                <button
                  onClick={() => {
                    addVideoTrack()
                    setShowAddTrackMenu(false)
                  }}
                  className="w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between text-violet-300"
                >
                  <span className="flex items-center gap-2"><Film className="w-3.5 h-3.5" />新增视频轨</span>
                  <span className="text-[10px] font-mono text-zinc-400">V{videoTrackCount + 1}</span>
                </button>
                <button
                  onClick={() => {
                    addAudioTrack()
                    setShowAddTrackMenu(false)
                  }}
                  className="w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between text-sky-300"
                >
                  <span className="flex items-center gap-2"><Music className="w-3.5 h-3.5" />新增音频轨</span>
                  <span className="text-[10px] font-mono text-zinc-400">A{audioTrackCount + 1}</span>
                </button>
                <button
                  onClick={() => {
                    addSubtitleTrack()
                    setShowAddTrackMenu(false)
                  }}
                  className="w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between text-amber-300"
                >
                  <span className="flex items-center gap-2"><Subtitles className="w-3.5 h-3.5" />新增字幕轨</span>
                  <span className="text-[10px] font-mono text-zinc-400">T{subTrackCount + 1}</span>
                </button>
                <div className="my-1 border-t border-[#2A2F3B]" />
                <button
                  onClick={() => {
                    addAdjustmentClip()
                    setShowAddTrackMenu(false)
                  }}
                  className="w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between text-yellow-300"
                >
                  <span className="flex items-center gap-2"><SlidersHorizontal className="w-3.5 h-3.5" />添加调节层</span>
                  <span className="text-[10px] text-zinc-400">全局调色</span>
                </button>
                <button
                  onClick={() => {
                    addEffectClip('cinema_bars')
                    setShowAddTrackMenu(false)
                  }}
                  className="w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between text-indigo-300"
                >
                  <span className="flex items-center gap-2"><Wand2 className="w-3.5 h-3.5" />添加画面特效</span>
                  <span className="text-[10px] text-zinc-400">特效轨</span>
                </button>
              </div>
            )}
          </div>

          {/* Jianying-Style Tool Switcher Dropdown (选择 A / 剃刀 B / 向右全选 Shift+A / 向左全选 Alt+A) */}
          <div className="flex items-center bg-[#111216] p-0.5 rounded border border-[#2A2E38] mr-0.5">
            <button
              onClick={() => {
                if (toolMode === 'razor') setToolMode('select')
                else setToolMode(toolMode === 'select' ? 'select' : 'select')
              }}
              className={`px-1.5 py-0.5 rounded-l text-[11px] flex items-center gap-1 transition ${
                toolMode === 'select'
                  ? 'bg-[#282D38] text-[#00D4DA] font-medium'
                  : toolMode === 'select_forward' || toolMode === 'select_backward'
                    ? 'bg-[#00D4DA] text-[#090B0E] font-semibold'
                    : 'text-zinc-400 hover:text-zinc-200'
              }`}
              title={
                toolMode === 'select_forward'
                  ? '当前：向右全选工具 (Shift+A) — 点击轨道选中右侧全部，点此返回选择工具'
                  : toolMode === 'select_backward'
                    ? '当前：向左全选工具 (Alt+A) — 点击轨道选中左侧全部，点此返回选择工具'
                    : '选择工具 (A)'
              }
            >
              {toolMode === 'select_forward' ? (
                <ArrowRightFromLine className="w-3 h-3" />
              ) : toolMode === 'select_backward' ? (
                <ArrowLeftFromLine className="w-3 h-3" />
              ) : (
                <MousePointer2 className="w-3 h-3" />
              )}
              <span className="hidden xl:inline">
                {toolMode === 'select_forward'
                  ? '向右全选'
                  : toolMode === 'select_backward'
                    ? '向左全选'
                    : '选择'}
              </span>
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation()
                if (toolMenuPos) {
                  setToolMenuPos(null)
                } else {
                  const rect = e.currentTarget.getBoundingClientRect()
                  setToolMenuPos({
                    x: Math.max(8, Math.min(rect.left - 44, window.innerWidth - 236)),
                    y: Math.min(rect.bottom + 4, window.innerHeight - 250),
                  })
                }
              }}
              className={`px-1 py-0.5 rounded-r border-l border-[#262A34] transition ${
                toolMenuPos || toolMode === 'select_forward' || toolMode === 'select_backward'
                  ? 'bg-[#282D38] text-[#00D4DA]'
                  : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#1E222B]'
              }`}
              title="切换工具：选择 / 剃刀 / 向右全选 / 向左全选"
            >
              <ChevronDown className="w-3 h-3" />
            </button>
            <button
              onClick={() => setToolMode('razor')}
              className={`ml-0.5 px-1.5 py-0.5 rounded text-[11px] flex items-center gap-1 transition ${
                toolMode === 'razor'
                  ? 'bg-[#00D4DA] text-[#090B0E] font-semibold'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
              title="剃刀分割工具 (B) — 点任意视频/音频片段即可一刀切开"
            >
              <Scissors className="w-3 h-3" />
              <span className="hidden xl:inline">剃刀</span>
            </button>
          </div>
          {toolMenuPos && (
            <div
              onClick={(e) => e.stopPropagation()}
              style={{ left: toolMenuPos.x, top: toolMenuPos.y }}
              className="fixed z-50 w-56 bg-[#1C1F27] border border-[#323846] rounded-lg shadow-2xl py-1 text-xs text-zinc-200"
            >
              <button
                onClick={() => {
                  setToolMode('select')
                  setToolMenuPos(null)
                }}
                className={`w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between ${
                  toolMode === 'select' ? 'text-[#00D4DA] font-medium bg-[#00D4DA]/10' : ''
                }`}
              >
                <span className="flex items-center gap-2"><MousePointer2 className="w-3.5 h-3.5" />选择工具</span>
                <span className="text-[10px] font-mono text-zinc-400">A</span>
              </button>
              <button
                onClick={() => {
                  setToolMode('razor')
                  setToolMenuPos(null)
                }}
                className={`w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between ${
                  toolMode === 'razor' ? 'text-[#00D4DA] font-medium bg-[#00D4DA]/10' : ''
                }`}
              >
                <span className="flex items-center gap-2"><Scissors className="w-3.5 h-3.5" />剃刀分割工具</span>
                <span className="text-[10px] font-mono text-zinc-400">B</span>
              </button>
              <button
                onClick={() => {
                  setToolMode('select_forward')
                  setToolMenuPos(null)
                }}
                className={`w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between ${
                  toolMode === 'select_forward' ? 'text-[#00D4DA] font-medium bg-[#00D4DA]/10' : ''
                }`}
                title="点击时间轴任意处选中右侧全轨片段（按住 Shift 仅选单轨），可直接整组拖动"
              >
                <span className="flex items-center gap-2"><ArrowRightFromLine className="w-3.5 h-3.5 text-[#00D4DA]" />向右全选（向后全选）</span>
                <span className="text-[10px] font-mono text-zinc-400">Shift+A</span>
              </button>
              <button
                onClick={() => {
                  setToolMode('select_backward')
                  setToolMenuPos(null)
                }}
                className={`w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between ${
                  toolMode === 'select_backward' ? 'text-[#00D4DA] font-medium bg-[#00D4DA]/10' : ''
                }`}
                title="点击时间轴任意处选中左侧全轨片段（按住 Shift 仅选单轨），可直接整组拖动"
              >
                <span className="flex items-center gap-2"><ArrowLeftFromLine className="w-3.5 h-3.5 text-[#00D4DA]" />向左全选</span>
                <span className="text-[10px] font-mono text-zinc-400">Alt+A</span>
              </button>
              <div className="my-1 border-t border-[#2A2F3B]" />
              <button
                onClick={() => {
                  selectTimelineDirection(playhead, 'forward', null)
                  setToolMenuPos(null)
                }}
                className="w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between text-zinc-300"
              >
                <span className="flex items-center gap-2"><ArrowRightFromLine className="w-3.5 h-3.5 text-zinc-400" />立即全选播放头右侧</span>
                <span className="text-[10px] text-zinc-500">全轨</span>
              </button>
              <button
                onClick={() => {
                  selectTimelineDirection(playhead, 'backward', null)
                  setToolMenuPos(null)
                }}
                className="w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between text-zinc-300"
              >
                <span className="flex items-center gap-2"><ArrowLeftFromLine className="w-3.5 h-3.5 text-zinc-400" />立即全选播放头左侧</span>
                <span className="text-[10px] text-zinc-500">全轨</span>
              </button>
              <button
                onClick={() => {
                  selectAllTimelineItems()
                  setToolMenuPos(null)
                }}
                className="w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between text-zinc-300"
              >
                <span className="flex items-center gap-2"><Layers className="w-3.5 h-3.5 text-zinc-400" />全选时间轴全部片段</span>
                <span className="text-[10px] font-mono text-zinc-400">Ctrl+A</span>
              </button>
            </div>
          )}

          <button onClick={undo} disabled={!past.length} className="p-1.5 rounded hover:bg-[#262A33] disabled:opacity-30 text-zinc-300" title="撤销 (Ctrl+Z)">
            <Undo2 className="w-3.5 h-3.5" />
          </button>
          <button onClick={redo} disabled={!future.length} className="p-1.5 rounded hover:bg-[#262A33] disabled:opacity-30 text-zinc-300" title="重做 (Ctrl+Shift+Z)">
            <Redo2 className="w-3.5 h-3.5" />
          </button>

          <div className="w-px h-4 bg-[#2D313B] mx-0.5" />

          <button onClick={splitAtPlayhead} className="flex items-center gap-1 px-2 py-1 rounded bg-[#23262E] hover:bg-[#2E323D] text-zinc-100 text-[11px] font-medium" title="分割当前选中视频/音频片段 (Ctrl+B)">
            <Scissors className="w-3.5 h-3.5 text-[#00D4DA]" />
            <span>分割</span>
          </button>

          <button onClick={trimLeftAtPlayhead} className="p-1.5 rounded hover:bg-[#262A33] text-zinc-300 hover:text-[#00D4DA]" title="向左删 (Q)">
            <ArrowLeftToLine className="w-3.5 h-3.5" />
          </button>
          <button onClick={trimRightAtPlayhead} className="p-1.5 rounded hover:bg-[#262A33] text-zinc-300 hover:text-[#00D4DA]" title="向右删 (W)">
            <ArrowRightToLine className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={() => {
              if (totalSelectedCount > 1) deleteAllSelectedItems()
              else if (selectedEffectId) deleteEffectClip(selectedEffectId)
              else if (selectedStickerId) deleteStickerClip(selectedStickerId)
              else if (selectedOverlayId) deleteTextOverlay(selectedOverlayId)
              else if (selectedAdjustmentId) deleteAdjustmentClip(selectedAdjustmentId)
              else if (selectedSubtitleId) deleteSubtitleOnly(selectedSubtitleId)
              else if (selectedBgmId) deleteBgm(selectedBgmId)
              else if (selectedVoiceoverId) deleteVoiceover(selectedVoiceoverId)
              else if (selectedClipIds.length > 1) deleteSelectedClips()
              else if (selectedClipId) deleteClip(selectedClipId)
            }}
            disabled={
              totalSelectedCount === 0 &&
              !selectedClipId &&
              !selectedSubtitleId &&
              !selectedBgmId &&
              !selectedVoiceoverId &&
              !selectedAdjustmentId &&
              !selectedEffectId &&
              !selectedStickerId &&
              !selectedOverlayId
            }
            className="p-1.5 rounded hover:bg-red-500/20 disabled:opacity-30 text-zinc-300 hover:text-red-300"
            title={totalSelectedCount > 1 ? `批量删除已选 ${totalSelectedCount} 项 (Del)` : '删除选中项 (Del)'}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>

          <div className="w-px h-4 bg-[#2D313B] mx-0.5" />

          {/* Jianying-Style Quick Transform & Crop Group (定格 / 镜像 / 旋转90° / 裁剪) */}
          <button onClick={freezeFrameAtPlayhead} className="p-1.5 rounded hover:bg-[#262A33] text-sky-300" title="定格当前帧插入 3 秒静态画面">
            <Camera className="w-3.5 h-3.5" />
          </button>
          <button
            disabled={!toolbarTargetClip}
            onClick={() => {
              if (!toolbarTargetClip) return
              if (selectedClipId !== toolbarTargetClip.id) selectClip(toolbarTargetClip.id)
              updateClipTransform(toolbarTargetClip.id, {
                flip_horizontal: !toolbarTargetClip.transform.flip_horizontal,
              })
            }}
            className={`p-1.5 rounded transition disabled:opacity-30 ${
              toolbarTargetClip?.transform.flip_horizontal
                ? 'bg-[#00D4DA]/20 text-[#00D4DA] hover:bg-[#00D4DA]/30'
                : 'text-zinc-300 hover:bg-[#262A33] hover:text-white'
            }`}
            title={toolbarTargetClip?.transform.flip_horizontal ? '取消水平镜像翻转' : '水平镜像翻转'}
          >
            <FlipHorizontal2 className="w-3.5 h-3.5" />
          </button>
          <button
            disabled={!toolbarTargetClip}
            onClick={() => {
              if (!toolbarTargetClip) return
              if (selectedClipId !== toolbarTargetClip.id) selectClip(toolbarTargetClip.id)
              const nextRot = ((Math.round((toolbarTargetClip.transform.rotation || 0) / 90) * 90 + 90) % 360)
              updateClipTransform(toolbarTargetClip.id, { rotation: nextRot })
            }}
            className={`p-1.5 rounded transition disabled:opacity-30 ${
              toolbarTargetClip && Math.abs(toolbarTargetClip.transform.rotation || 0) > 0.5
                ? 'bg-[#00D4DA]/20 text-[#00D4DA] hover:bg-[#00D4DA]/30'
                : 'text-zinc-300 hover:bg-[#262A33] hover:text-white'
            }`}
            title={`顺时针旋转 90°${toolbarTargetClip ? `（当前 ${Math.round(toolbarTargetClip.transform.rotation || 0)}°）` : ''}`}
          >
            <RotateCw className="w-3.5 h-3.5" />
          </button>
          <button
            disabled={!toolbarTargetClip}
            onClick={() => {
              if (!toolbarTargetClip) return
              if (selectedClipId !== toolbarTargetClip.id) selectClip(toolbarTargetClip.id)
              openCropModal(toolbarTargetClip.id)
            }}
            className={`p-1.5 rounded transition disabled:opacity-30 flex items-center gap-1 ${
              toolbarTargetClip && (toolbarTargetAsset?.media_type === 'image' || toolbarHasCrop)
                ? 'bg-[#00D4DA]/20 border border-[#00D4DA]/50 text-[#00D4DA] hover:bg-[#00D4DA]/30'
                : 'text-zinc-300 hover:bg-[#262A33] hover:text-[#00D4DA]'
            }`}
            title="画面裁剪与构图（支持 4:3 → 16:9 / 9:16 / 1:1 / 自由框选与水平拉直）"
          >
            <Crop className="w-3.5 h-3.5" />
          </button>

          {totalSelectedCount > 1 && (
            <div className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#00D4DA]/15 border border-[#00D4DA]/45 text-[#00D4DA] text-[10px] font-medium">
              <span>已选 {totalSelectedCount} 项</span>
              <button
                onClick={() => clearAllSelections()}
                className="hover:text-white p-0.5 rounded"
                title="取消多选 (Esc)"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </div>
          )}

          {selectedClipIds.length > 1 && (
            <button
              onClick={() => createCompoundClip(selectedClipIds)}
              className="px-2 py-1 rounded bg-indigo-500/20 hover:bg-indigo-500/35 border border-indigo-400/50 text-indigo-200 text-[10px] flex items-center gap-1"
              title="将已框选/多选的多个片段合并为复合片段"
            >
              <FolderArchive className="w-3 h-3" />
              <span>复合({selectedClipIds.length})</span>
            </button>
          )}

          {selectedClip && (
            <>
              <button onClick={() => toggleClipDisabled(selectedClip.id)} className="p-1.5 rounded hover:bg-[#262A33] text-zinc-300" title="禁用/恢复 (V)">
                {selectedClip.disabled ? <Eye className="w-3.5 h-3.5 text-emerald-400" /> : <EyeOff className="w-3.5 h-3.5 text-amber-400" />}
              </button>
              <button onClick={() => duplicateClip(selectedClip.id)} className="p-1.5 rounded hover:bg-[#262A33] text-zinc-300" title="克隆 (Ctrl+D)">
                <Copy className="w-3.5 h-3.5" />
              </button>
              {selectedClip.track === 'V1' && (
                <div className="flex items-center">
                  <button onClick={() => moveV1Clip(selectedClip.id, -1)} className="p-1 rounded hover:bg-[#262A33] text-zinc-400 hover:text-white" title="前移">
                    <ArrowLeft className="w-3.5 h-3.5" />
                  </button>
                  <button onClick={() => moveV1Clip(selectedClip.id, 1)} className="p-1 rounded hover:bg-[#262A33] text-zinc-400 hover:text-white" title="后移">
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </>
          )}

          <div className="w-px h-4 bg-[#2D313B] mx-0.5" />

          {/* Quick Add Subtitle / Adjustment / Voiceover */}
          <button
            onClick={() => addStandaloneSubtitle()}
            className="flex items-center gap-1 px-2 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/45 text-amber-200 text-[11px] font-medium transition"
            title="在当前播放头直接添加独立字幕到字幕轨 (T)"
          >
            <Plus className="w-3 h-3" />
            <span>加字幕</span>
          </button>

          <button
            onClick={() => addAdjustmentClip()}
            className="flex items-center gap-1 px-2 py-1 rounded bg-yellow-500/15 hover:bg-yellow-500/25 border border-yellow-500/40 text-yellow-200 text-[11px] transition"
            title="在当前播放头添加调节层（统一给下方多段视频调色/加 LUT）"
          >
            <SlidersHorizontal className="w-3 h-3" />
            <span className="hidden lg:inline">调节层</span>
          </button>

          <button
            onClick={() => handleToggleVoiceover()}
            className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium border transition ${
              recState === 'recording'
                ? 'bg-red-500 border-red-400 text-white animate-pulse'
                : recState === 'countdown'
                  ? 'bg-amber-500/25 border-amber-400 text-amber-200'
                  : 'bg-[#22252D] hover:bg-red-500/20 border-[#303542] text-rose-300'
            }`}
            title="对着麦克风后期补录旁白到独立音频轨"
          >
            {recState === 'recording' ? (
              <>
                <Square className="w-3 h-3 fill-current" />
                <span>停止</span>
              </>
            ) : recState === 'countdown' ? (
              <span>{countdownNum}...</span>
            ) : (
              <>
                <Mic className="w-3.5 h-3.5" />
                <span className="hidden lg:inline">录旁白</span>
              </>
            )}
          </button>

          <button onClick={() => addMarkerAtPlayhead()} className="p-1.5 rounded hover:bg-[#262A33] text-amber-300/90" title="添加踩点标记 (M)">
            <Bookmark className="w-3.5 h-3.5" />
          </button>

          <button onClick={() => removeAllSilences(0.15)} className="flex items-center gap-1 px-2 py-1 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-300 text-[11px]" title="一键清理静音">
            <Sparkles className="w-3 h-3" />
            <span className="hidden xl:inline">去静音</span>
          </button>

          {disabledCount > 0 && (
            <button
              onClick={() => setShowDisabledClips(!showDisabledClips)}
              className={`px-1.5 py-1 rounded text-[10px] border ${
                showDisabledClips
                  ? 'bg-red-500/15 border-red-500/40 text-red-300'
                  : 'bg-[#202229] border-[#2E323C] text-zinc-400'
              }`}
            >
              {showDisabledClips ? `隐已剪(${disabledCount})` : `已剪(${disabledCount})`}
            </button>
          )}
        </div>

        {/* Right: Jianying Toggles (Main Magnet, Auto Snap, Stem Lanes, Fit, Zoom) */}
        <div className="flex items-center gap-1 text-zinc-400 shrink-0 pl-2">
          <button
            onClick={toggleShowV1Stems}
            className={`px-1.5 py-1 rounded text-[10px] flex items-center gap-1 border transition ${
              showV1Stems
                ? 'bg-cyan-500/20 border-cyan-500/45 text-cyan-300'
                : 'border-transparent hover:bg-[#262A33] text-zinc-400'
            }`}
            title="展开/收起 V1 主轨分离人声与背景音波形轨（可拖淡入淡出与看 J/L-Cut）"
          >
            <AudioWaveform className="w-3 h-3" />
            <span className="hidden xl:inline">分离轨</span>
          </button>
          <button
            onClick={toggleMagnet}
            className={`p-1 rounded ${magnetEnabled ? 'text-[#00D4DA] bg-[#00D4DA]/15' : 'text-zinc-500 hover:text-zinc-300'}`}
            title="主轨磁吸开关 (P) — 关闭后 V1 允许自由拖动留出黑场间隙"
          >
            <Magnet className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={toggleLink}
            className={`px-1.5 py-0.5 rounded text-[10px] font-medium flex items-center gap-0.5 ${
              linkEnabled ? 'text-[#00D4DA] bg-[#00D4DA]/15' : 'text-zinc-500 hover:text-zinc-300'
            }`}
            title="主轨联动开关 — 删除主轨片段时下方/上方附着轨道同步跟随平移"
          >
            <Link2 className="w-3 h-3" />
            <span className="hidden xl:inline">联动</span>
          </button>
          <button
            onClick={toggleSkimmer}
            className={`px-1.5 py-0.5 rounded text-[10px] font-medium flex items-center gap-0.5 ${
              skimmerEnabled ? 'text-cyan-300 bg-cyan-500/15' : 'text-zinc-500 hover:text-zinc-300'
            }`}
            title="预览轴开关 — 鼠标悬停轨道实时预览画面而不改变红/青色播放头位置"
          >
            <ScanLine className="w-3 h-3" />
            <span className="hidden xl:inline">预览轴</span>
          </button>
          <button
            onClick={toggleSnap}
            className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
              snapEnabled ? 'text-[#00D4DA] bg-[#00D4DA]/15' : 'text-zinc-500 hover:text-zinc-300'
            }`}
            title="自动吸附对齐开关 (N) — 拖动片段时自动吸附播放头、边缘与音乐鼓点"
          >
            吸附
          </button>
          <div className="relative">
            <button
              onClick={(e) => {
                e.stopPropagation()
                setHistoryPanelOpen(!historyPanelOpen)
              }}
              className={`px-1.5 py-0.5 rounded text-[10px] font-medium flex items-center gap-0.5 ${
                historyPanelOpen ? 'text-amber-300 bg-amber-500/20' : 'text-zinc-400 hover:text-white hover:bg-[#262A33]'
              }`}
              title={`可视历史记录面板 (${past.length} 步可回溯)`}
            >
              <History className="w-3 h-3" />
              <span className="hidden 2xl:inline">历史</span>
              {past.length > 0 && <span className="text-[9px] font-mono text-zinc-400">{past.length}</span>}
            </button>
            {historyPanelOpen && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="fixed z-50 w-64 max-h-64 overflow-y-auto bg-[#1B1D24] border border-[#323746] rounded-lg shadow-2xl p-2 text-xs space-y-1"
                style={{ right: 16, bottom: 320 }}
              >
                <div className="flex items-center justify-between pb-1 border-b border-[#2A2F3D]">
                  <span className="font-semibold text-zinc-100 text-[11px]">编辑历史记录 (点击跳转)</span>
                  <button onClick={() => setHistoryPanelOpen(false)} className="text-zinc-400 hover:text-white text-xs">×</button>
                </div>
                {past.length === 0 ? (
                  <div className="text-[10px] text-zinc-500 py-3 text-center">尚无历史快照，编辑后自动记录</div>
                ) : (
                  [...past].map((_, idx) => {
                    const revIdx = past.length - 1 - idx
                    const lbl = historyLabels[revIdx] || `编辑步骤 #${revIdx + 1}`
                    return (
                      <button
                        key={revIdx}
                        onClick={() => {
                          jumpToHistoryIndex(revIdx)
                          setHistoryPanelOpen(false)
                        }}
                        className="w-full text-left px-2 py-1 rounded hover:bg-[#282C38] text-[10px] text-zinc-300 flex items-center justify-between gap-2"
                      >
                        <span className="truncate">#{revIdx + 1} {lbl}</span>
                        <span className="text-[9px] text-[#00D4DA] shrink-0">回退</span>
                      </button>
                    )
                  })
                )}
              </div>
            )}
          </div>
          <button onClick={() => fitTimelineToWidth(scrollRef.current?.clientWidth || 960)} className="p-1 rounded hover:bg-[#262A33] hover:text-white" title="适配全片 (Shift+Z)">
            <Maximize className="w-3.5 h-3.5" />
          </button>
          <button onClick={() => zoomAnchoredAt(pxPerSec * 0.78, playhead)} className="p-1 rounded hover:bg-[#262A33] hover:text-white" title="缩小">
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <input type="range" min={8} max={180} value={pxPerSec} onChange={(e) => zoomAnchoredAt(parseFloat(e.target.value), playhead)} className="w-16" />
          <button onClick={() => zoomAnchoredAt(pxPerSec * 1.25, playhead)} className="p-1 rounded hover:bg-[#262A33] hover:text-white" title="放大">
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Multi-Track Scrollable Workspace (Left Track Headers + Right Track Canvas locked vertically!) */}
      <div className="flex-1 min-h-0 flex overflow-y-auto overflow-x-hidden">
        {/* Sticky Left Track Headers (Jianying Pro: Lock 🔒 + Hide 👁 + Mute 🔊 + Solo S) */}
        <div className="w-32 bg-[#16171B] border-r border-[#262930] shrink-0 flex flex-col self-start min-h-full">
          {/* Sticky Ruler Header */}
          <div className="sticky top-0 z-30 h-6 bg-[#16171B] border-b border-[#24272F] px-2 flex items-center justify-between text-[10px] font-mono text-zinc-500 shrink-0">
            <span>{videoTrackCount}V·{audioTrackCount}A·{subTrackCount}T</span>
            {(timelineIn !== null || timelineOut !== null) && (
              <button onClick={clearTimelineInOut} className="text-[9px] text-amber-400 hover:underline">清I/O</button>
            )}
          </div>

          {/* Adjustment Layer Track Header (shown when adjustment clips exist) */}
          {adjustmentClips.length > 0 && (
            <div className="h-7 border-b border-[#22252C] px-1.5 flex items-center justify-between text-[10px] text-yellow-300/95 shrink-0 bg-yellow-500/5">
              <span className="flex items-center gap-1 truncate"><SlidersHorizontal className="w-3 h-3 shrink-0" />调节层</span>
              <div className="flex items-center gap-0.5 shrink-0">
                <button onClick={() => addAdjustmentClip()} className="p-0.5 hover:text-white" title="新增调节层"><Plus className="w-2.5 h-2.5" /></button>
                <button onClick={() => toggleTrackLock('ADJ')} className="p-0.5 text-zinc-400 hover:text-white" title="锁定调节轨">
                  {trackLocks['ADJ'] ? <Lock className="w-2.5 h-2.5 text-amber-400" /> : <Unlock className="w-2.5 h-2.5 opacity-55" />}
                </button>
                <button onClick={() => toggleTrackHidden('ADJ')} className="p-0.5 text-zinc-400 hover:text-white" title="隐藏/显示调节层">
                  {trackHidden['ADJ'] ? <EyeOff className="w-2.5 h-2.5 text-red-400" /> : <Eye className="w-2.5 h-2.5" />}
                </button>
              </div>
            </div>
          )}

          {/* Dedicated Effects Track Header (shown when effect clips exist) */}
          {effectClips.length > 0 && (
            <div className="h-7 border-b border-[#22252C] px-1.5 flex items-center justify-between text-[10px] text-indigo-300/95 shrink-0 bg-indigo-500/5">
              <span className="flex items-center gap-1 truncate"><Wand2 className="w-3 h-3 shrink-0" />特效轨</span>
              <div className="flex items-center gap-0.5 shrink-0">
                <button onClick={() => setLeftTab('effects')} className="p-0.5 hover:text-white" title="打开特效库"><Plus className="w-2.5 h-2.5" /></button>
                <button onClick={() => toggleTrackLock('FX')} className="p-0.5 text-zinc-400 hover:text-white" title="锁定特效轨">
                  {trackLocks['FX'] ? <Lock className="w-2.5 h-2.5 text-amber-400" /> : <Unlock className="w-2.5 h-2.5 opacity-55" />}
                </button>
                <button onClick={() => toggleTrackHidden('FX')} className="p-0.5 text-zinc-400 hover:text-white" title="隐藏/显示特效轨">
                  {trackHidden['FX'] ? <EyeOff className="w-2.5 h-2.5 text-red-400" /> : <Eye className="w-2.5 h-2.5" />}
                </button>
              </div>
            </div>
          )}

          {/* Dedicated Stickers Track Header (shown when stickers exist) */}
          {stickerClips.length > 0 && (
            <div className="h-7 border-b border-[#22252C] px-1.5 flex items-center justify-between text-[10px] text-emerald-300/95 shrink-0 bg-emerald-500/5">
              <span className="flex items-center gap-1 truncate"><Smile className="w-3 h-3 shrink-0" />贴纸轨</span>
              <div className="flex items-center gap-0.5 shrink-0">
                <button onClick={() => setLeftTab('stickers')} className="p-0.5 hover:text-white" title="打开贴纸库"><Plus className="w-2.5 h-2.5" /></button>
                <button onClick={() => toggleTrackLock('STK')} className="p-0.5 text-zinc-400 hover:text-white" title="锁定贴纸轨">
                  {trackLocks['STK'] ? <Lock className="w-2.5 h-2.5 text-amber-400" /> : <Unlock className="w-2.5 h-2.5 opacity-55" />}
                </button>
                <button onClick={() => toggleTrackHidden('STK')} className="p-0.5 text-zinc-400 hover:text-white" title="隐藏/显示贴纸轨">
                  {trackHidden['STK'] ? <EyeOff className="w-2.5 h-2.5 text-red-400" /> : <Eye className="w-2.5 h-2.5" />}
                </button>
              </div>
            </div>
          )}

          {/* Title / Location Overlay Track Header */}
          <div className="h-7 border-b border-[#22252C] px-1.5 flex items-center justify-between text-[10px] text-fuchsia-300/90 shrink-0">
            <span className="flex items-center gap-1 truncate"><Type className="w-3 h-3 shrink-0" />T 贴片</span>
            <div className="flex items-center gap-0.5 shrink-0">
              <button onClick={() => addTextOverlay('location_badge')} className="p-0.5 hover:bg-fuchsia-500/25 rounded" title="添加标题/角标"><Plus className="w-2.5 h-2.5" /></button>
              <button onClick={() => toggleTrackLock('OV')} className="p-0.5 text-zinc-400 hover:text-white" title="锁定贴片轨">
                {trackLocks['OV'] ? <Lock className="w-2.5 h-2.5 text-amber-400" /> : <Unlock className="w-2.5 h-2.5 opacity-50" />}
              </button>
              <button onClick={() => toggleTrackMute('OV')} className="p-0.5 text-zinc-400 hover:text-white" title="隐藏/显示贴片">
                {trackMuted.OV ? <EyeOff className="w-2.5 h-2.5 text-red-400" /> : <Eye className="w-2.5 h-2.5" />}
              </button>
            </div>
          </div>

          {/* Independent Subtitle Track Headers (T1..T6) */}
          {subTrackIndices.map((ti) => {
            const isMuted = trackMuted.T || Boolean(mutedSubTracks[ti])
            const lockKey = `T${ti + 1}`
            return (
              <div
                key={`sub_hdr_${ti}`}
                className="h-7 border-b border-[#22252C] px-1.5 flex items-center justify-between text-[10px] text-amber-300/95 shrink-0"
              >
                <span className="flex items-center gap-1 truncate"><Subtitles className="w-3 h-3 shrink-0" />T{ti + 1} 字幕</span>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    onClick={() => addStandaloneSubtitle(undefined, playhead, 3.0, ti)}
                    className="p-0.5 rounded hover:bg-amber-500/25 text-amber-300"
                    title={`添加字幕到 T${ti + 1}`}
                  >
                    <Plus className="w-2.5 h-2.5" />
                  </button>
                  <button onClick={() => toggleTrackLock(lockKey)} className="p-0.5 text-zinc-400 hover:text-white" title={`锁定 ${lockKey}`}>
                    {trackLocks[lockKey] ? <Lock className="w-2.5 h-2.5 text-amber-400" /> : <Unlock className="w-2.5 h-2.5 opacity-50" />}
                  </button>
                  <button onClick={() => toggleSubTrackMute(ti)} className="p-0.5 text-zinc-400 hover:text-white" title={`隐藏/显示 ${lockKey}`}>
                    {isMuted ? <EyeOff className="w-2.5 h-2.5 text-red-400" /> : <Eye className="w-2.5 h-2.5" />}
                  </button>
                  {ti > 0 && (
                    <button onClick={() => removeSubtitleTrack(ti)} className="px-0.5 text-zinc-500 hover:text-red-400 text-[10px]" title={`移除 ${lockKey}`}>×</button>
                  )}
                </div>
              </div>
            )
          })}

          {/* Multi-Track Video Overlays (V8..V2 stacked upward above V1!) */}
          {overlayVideoTracks.map((tr) => {
            const isHidden = Boolean(trackHidden[tr]) || (tr === 'V2' && trackMuted.V2)
            return (
              <div
                key={`vhdr_${tr}`}
                className="h-10 border-b border-[#22252C] px-1.5 flex items-center justify-between text-[10px] text-violet-300/95 shrink-0"
              >
                <span className="flex items-center gap-1 truncate font-medium">
                  <Layers className="w-3 h-3 shrink-0" />
                  <span>{tr} 画中画</span>
                </span>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button onClick={() => toggleTrackLock(tr)} className="p-0.5 text-zinc-400 hover:text-white" title={`锁定 ${tr}`}>
                    {trackLocks[tr] ? <Lock className="w-2.5 h-2.5 text-amber-400" /> : <Unlock className="w-2.5 h-2.5 opacity-50" />}
                  </button>
                  <button onClick={() => toggleTrackHidden(tr)} className="p-0.5 text-zinc-400 hover:text-white" title={`隐藏/显示 ${tr}`}>
                    {isHidden ? <EyeOff className="w-2.5 h-2.5 text-red-400" /> : <Eye className="w-2.5 h-2.5" />}
                  </button>
                  {tr !== 'V2' && (
                    <button onClick={() => removeVideoTrack(tr)} className="px-0.5 text-zinc-500 hover:text-red-400 text-[10px]" title={`移除视频轨 ${tr}`}>×</button>
                  )}
                </div>
              </div>
            )
          })}

          {/* Centered Spine: V1 Main Video Track Header */}
          <div className="h-14 border-y border-[#2D3340] px-1.5 flex items-center justify-between text-[11px] font-semibold text-sky-300 bg-[#181B22] shrink-0">
            <span className="flex items-center gap-1 truncate">
              <Film className="w-3.5 h-3.5 shrink-0" />
              <span>V1 主轨</span>
            </span>
            <div className="flex items-center gap-0.5 shrink-0">
              <button onClick={() => toggleTrackLock('V1')} className="p-0.5 text-zinc-400 hover:text-white" title="锁定主轨">
                {trackLocks['V1'] ? <Lock className="w-3 h-3 text-amber-400" /> : <Unlock className="w-3 h-3 opacity-50" />}
              </button>
              <button onClick={() => toggleTrackHidden('V1_AUDIO')} className="p-0.5 text-zinc-400 hover:text-white" title="静音主轨视频原声">
                {trackHidden['V1_AUDIO'] ? <VolumeX className="w-3 h-3 text-red-400" /> : <Volume2 className="w-3 h-3" />}
              </button>
              <button
                onClick={() => toggleTrackSolo('V1_AUDIO')}
                className={`px-1 rounded text-[9px] font-bold ${
                  trackSolo['V1_AUDIO'] ? 'bg-amber-400 text-black' : 'text-zinc-500 hover:text-zinc-200'
                }`}
                title="独奏主轨原声 (Solo)"
              >
                S
              </button>
            </div>
          </div>

          {/* Optional Expandable V1 Separated Stem Waveforms (Vocals / Background) */}
          {showV1Stems && (
            <>
              <div className="h-9 border-b border-[#22252C] px-1.5 flex items-center justify-between text-[10px] text-cyan-300 shrink-0 bg-[#10151A]">
                <span className="flex items-center gap-1 truncate"><AudioWaveform className="w-3 h-3" />主轨人声</span>
                <button onClick={() => toggleTrackMute('A1')} className="text-zinc-400 hover:text-white p-0.5">
                  {trackMuted.A1 ? <VolumeX className="w-3 h-3 text-red-400" /> : <Volume2 className="w-3 h-3" />}
                </button>
              </div>
              <div className="h-9 border-b border-[#22252C] px-1.5 flex items-center justify-between text-[10px] text-orange-300 shrink-0 bg-[#151210]">
                <span className="flex items-center gap-1 truncate"><AudioWaveform className="w-3 h-3" />主轨背景</span>
                <button onClick={() => toggleTrackMute('A2')} className="text-zinc-400 hover:text-white p-0.5">
                  {trackMuted.A2 ? <VolumeX className="w-3 h-3 text-red-400" /> : <Volume2 className="w-3 h-3" />}
                </button>
              </div>
            </>
          )}

          {/* Dynamic Multi-Track Independent Audio Headers (A1..A8 stacked downward!) */}
          {audioTrackIndices.map((ai) => {
            const aKey = `A${ai + 1}`
            const isMuted = Boolean(trackHidden[aKey])
            const isSolo = Boolean(trackSolo[aKey])
            return (
              <div
                key={`ahdr_${aKey}`}
                className="h-10 border-b border-[#22252C] px-1.5 flex items-center justify-between text-[10px] text-sky-300/95 shrink-0"
              >
                <span className="flex items-center gap-1 truncate font-medium">
                  <Music className="w-3 h-3 shrink-0" />
                  <span>{aKey} 音频</span>
                </span>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button onClick={() => toggleTrackLock(aKey)} className="p-0.5 text-zinc-400 hover:text-white" title={`锁定 ${aKey}`}>
                    {trackLocks[aKey] ? <Lock className="w-2.5 h-2.5 text-amber-400" /> : <Unlock className="w-2.5 h-2.5 opacity-50" />}
                  </button>
                  <button onClick={() => toggleTrackHidden(aKey)} className="p-0.5 text-zinc-400 hover:text-white" title={`静音 ${aKey}`}>
                    {isMuted ? <VolumeX className="w-2.5 h-2.5 text-red-400" /> : <Volume2 className="w-2.5 h-2.5" />}
                  </button>
                  <button
                    onClick={() => toggleTrackSolo(aKey)}
                    className={`px-1 rounded text-[9px] font-bold ${
                      isSolo ? 'bg-amber-400 text-black' : 'text-zinc-500 hover:text-zinc-200'
                    }`}
                    title={`独奏 ${aKey} (Solo)`}
                  >
                    S
                  </button>
                  {ai > 0 && (
                    <button onClick={() => removeAudioTrack(ai)} className="px-0.5 text-zinc-500 hover:text-red-400 text-[10px]" title={`移除 ${aKey}`}>×</button>
                  )}
                </div>
              </div>
            )
          })}
        </div>

        {/* Scrollable Multi-Track Canvas */}
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget
            setScrollWindow({ left: el.scrollLeft, width: el.clientWidth || 1200 })
          }}
          onWheel={handleWheel}
          onMouseMove={handleTrackMouseMove}
          onMouseLeave={() => {
            setSkimmerTime(null)
            setRazorHoverX(null)
          }}
          onMouseDown={(e) => {
            if (e.button !== 0) return
            const elTarget = e.target as HTMLElement
            if (elTarget.dataset.emptyTrack !== '1') return
            if (toolMode === 'select_forward' || toolMode === 'select_backward') {
              const dir = toolMode === 'select_forward' ? 'forward' : 'backward'
              const t = clientXToTime(e.clientX)
              const trackKey = elTarget.dataset.trackKey || null
              const count = selectTimelineDirection(t, dir, e.shiftKey ? trackKey : null)
              if (count > 0) {
                startGroupDragFromCurrentSelection(e.clientX, t)
              }
              return
            }
            if (toolMode === 'select') {
              const el = scrollRef.current
              if (!el) return
              const rect = el.getBoundingClientRect()
              const sx = Math.max(0, e.clientX - rect.left + el.scrollLeft)
              const sy = Math.max(0, e.clientY - rect.top)
              const initM = { startX: sx, startY: sy, curX: sx, curY: sy }
              marqueeRef.current = initM
              setMarquee(initM)
            }
          }}
          onClick={(e) => {
            if (didDragRef.current) return
            if (toolMode === 'select_forward' || toolMode === 'select_backward') return
            if ((e.target as HTMLElement).dataset.emptyTrack === '1') {
              setIsPlaying(false)
              setPlayhead(clientXToTime(e.clientX))
            }
          }}
          className={`flex-1 overflow-x-auto overflow-y-hidden relative bg-[#111215] self-start min-h-full ${
            toolMode === 'razor'
              ? 'cursor-crosshair'
              : toolMode === 'select_forward' || toolMode === 'select_backward'
                ? 'cursor-pointer'
                : ''
          }`}
        >
          <div style={{ width: timelineWidth, minWidth: '100%' }} className="relative min-h-full">
            {/* Sticky Virtualized Time Ruler + Markers + I/O Range */}
            <div onMouseDown={handleRulerMouseDown} className="sticky top-0 z-30 h-6 bg-[#17191E] border-b border-[#262930] relative cursor-ew-resize">
              {ticks.map((s) => (
                <div key={s} style={{ left: s * pxPerSec }} className="absolute top-0 bottom-0 border-l border-[#2E323D] pl-1 text-[10px] font-mono text-zinc-500 pointer-events-none">
                  {formatTimecode(s).replace('.0', '')}
                </div>
              ))}
              {timelineIn !== null && timelineOut !== null && timelineOut > timelineIn && (
                <div
                  style={{ left: timelineIn * pxPerSec, width: (timelineOut - timelineIn) * pxPerSec }}
                  className="absolute top-0 bottom-0 bg-amber-400/20 border-x-2 border-amber-400 pointer-events-none"
                />
              )}
              {markers.map((m) => (
                <div
                  key={m.id}
                  onMouseDown={(e) => {
                    e.stopPropagation()
                    setPlayhead(m.time)
                  }}
                  onContextMenu={(e) => openItemContextMenu(e, 'marker', m.id, `标记点: ${m.label}`)}
                  style={{ left: m.time * pxPerSec }}
                  className="absolute top-0.5 -ml-1.5 z-20 cursor-pointer"
                  title={`${m.label} (${formatTimecode(m.time)}) — 点击跳转，右键菜单`}
                >
                  <div className="w-3 h-4 bg-amber-400 rounded-b-sm shadow flex items-center justify-center text-[8px] font-bold text-black">M</div>
                </div>
              ))}
            </div>

            {/* Adjustment Layer Track Lane (调节层 — Golden Amber Bar just like Jianying's 调节 7!) */}
            {adjustmentClips.length > 0 && (
              <div data-empty-track="1" data-track-key="ADJ" className="h-7 border-b border-[#1E2027] relative bg-yellow-500/[0.03]">
                {!trackHidden['ADJ'] &&
                  adjustmentClips.map((adj) => {
                    const isSel = selectedAdjustmentId === adj.id || selectedAdjustmentIds.includes(adj.id)
                    return (
                      <div
                        key={adj.id}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return
                          if (handleDirectionalMouseDown(e, adj.timeline_start, adj.timeline_start + adj.duration, 'ADJ')) return
                          e.stopPropagation()
                          if (tryStartExistingGroupDrag(e, 'adj', adj.id, adj.timeline_start)) return
                          selectAdjustment(adj.id)
                          if (trackLocks['ADJ']) return
                          setAdjDragState({
                            adjId: adj.id,
                            mode: 'move',
                            startX: e.clientX,
                            origStart: adj.timeline_start,
                            origDur: adj.duration,
                          })
                        }}
                        onContextMenu={(e) => {
                          selectAdjustment(adj.id)
                          openItemContextMenu(e, 'adj', adj.id, adj.name, Boolean(trackLocks['ADJ']))
                        }}
                        style={{ left: adj.timeline_start * pxPerSec, width: Math.max(40, adj.duration * pxPerSec) }}
                        className={`group absolute top-0.5 bottom-0.5 rounded px-2 text-[10px] font-medium flex items-center justify-between gap-1 cursor-grab active:cursor-grabbing border transition ${
                          isSel
                            ? 'bg-amber-500/75 border-white text-[#12100A] ring-1 ring-amber-200 z-20'
                            : 'bg-amber-600/55 border-amber-400/80 text-amber-50 hover:bg-amber-500/65 z-10'
                        }`}
                        title={`${adj.name}（点击右侧调色面板统一调色/套 LUT · 拖动平移 · 拖左右边调时长）`}
                      >
                        <span className="truncate flex items-center gap-1 pointer-events-none">
                          <SlidersHorizontal className="w-2.5 h-2.5 shrink-0" />
                          {adj.name}
                          {adj.color.lut_enabled && adj.color.lut_id && <span className="text-[8px] px-1 rounded bg-black/35">LUT</span>}
                        </span>
                        <button
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation()
                            if (!trackLocks['ADJ']) deleteAdjustmentClip(adj.id)
                          }}
                          className="hidden group-hover:block px-1 rounded bg-black/40 hover:bg-red-500 text-white text-[9px]"
                        >
                          ×
                        </button>
                        {!trackLocks['ADJ'] && (
                          <>
                            <div
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectAdjustment(adj.id)
                                setAdjDragState({ adjId: adj.id, mode: 'left', startX: e.clientX, origStart: adj.timeline_start, origDur: adj.duration })
                              }}
                              className="absolute left-0 top-0 bottom-0 w-1.5 hover:bg-white/80 cursor-ew-resize rounded-l"
                            />
                            <div
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectAdjustment(adj.id)
                                setAdjDragState({ adjId: adj.id, mode: 'right', startX: e.clientX, origStart: adj.timeline_start, origDur: adj.duration })
                              }}
                              className="absolute right-0 top-0 bottom-0 w-1.5 hover:bg-white/80 cursor-ew-resize rounded-r"
                            />
                          </>
                        )}
                      </div>
                    )
                  })}
              </div>
            )}

            {/* Dedicated Effects Track Lane (特效轨) */}
            {effectClips.length > 0 && (
              <div data-empty-track="1" data-track-key="FX" className="h-7 border-b border-[#1E2027] relative bg-indigo-500/[0.04]">
                {!trackHidden['FX'] &&
                  effectClips.map((ef) => {
                    const isSel = selectedEffectId === ef.id || selectedEffectIds.includes(ef.id)
                    return (
                      <div
                        key={ef.id}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return
                          if (handleDirectionalMouseDown(e, ef.timeline_start, ef.timeline_start + ef.duration, 'FX')) return
                          e.stopPropagation()
                          if (tryStartExistingGroupDrag(e, 'fx', ef.id, ef.timeline_start)) return
                          selectEffect(ef.id)
                          if (trackLocks['FX']) return
                          setEfDragState({ efId: ef.id, mode: 'move', startX: e.clientX, origStart: ef.timeline_start, origDur: ef.duration })
                        }}
                        onContextMenu={(e) => {
                          selectEffect(ef.id)
                          openItemContextMenu(e, 'fx', ef.id, ef.name, Boolean(trackLocks['FX']))
                        }}
                        style={{ left: ef.timeline_start * pxPerSec, width: Math.max(40, ef.duration * pxPerSec) }}
                        className={`group absolute top-0.5 bottom-0.5 rounded px-2 text-[10px] font-medium flex items-center justify-between gap-1 cursor-grab active:cursor-grabbing border transition ${
                          isSel
                            ? 'bg-indigo-500/75 border-white text-white ring-1 ring-indigo-300 z-20'
                            : 'bg-indigo-600/50 border-indigo-400/80 text-indigo-100 hover:bg-indigo-500/65 z-10'
                        }`}
                        title={`${ef.name} (强度 ${Math.round(ef.intensity * 100)}%) — 拖动平移 · 拖边缘改时长`}
                      >
                        <span className="truncate flex items-center gap-1 pointer-events-none">
                          <Wand2 className="w-2.5 h-2.5 shrink-0" />
                          {ef.name}
                        </span>
                        {!trackLocks['FX'] && (
                          <>
                            <button
                              onMouseDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation()
                                deleteEffectClip(ef.id)
                              }}
                              className="hidden group-hover:block px-1 rounded bg-black/40 hover:bg-red-500 text-white text-[9px]"
                            >
                              ×
                            </button>
                            <div
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectEffect(ef.id)
                                setEfDragState({ efId: ef.id, mode: 'left', startX: e.clientX, origStart: ef.timeline_start, origDur: ef.duration })
                              }}
                              className="absolute left-0 top-0 bottom-0 w-1.5 hover:bg-white/80 cursor-ew-resize rounded-l"
                            />
                            <div
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectEffect(ef.id)
                                setEfDragState({ efId: ef.id, mode: 'right', startX: e.clientX, origStart: ef.timeline_start, origDur: ef.duration })
                              }}
                              className="absolute right-0 top-0 bottom-0 w-1.5 hover:bg-white/80 cursor-ew-resize rounded-r"
                            />
                          </>
                        )}
                      </div>
                    )
                  })}
              </div>
            )}

            {/* Dedicated Stickers Track Lane (贴纸轨) */}
            {stickerClips.length > 0 && (
              <div data-empty-track="1" data-track-key="STK" className="h-7 border-b border-[#1E2027] relative bg-emerald-500/[0.04]">
                {!trackHidden['STK'] &&
                  stickerClips.map((stk) => {
                    const isSel = selectedStickerId === stk.id || selectedStickerIds.includes(stk.id)
                    return (
                      <div
                        key={stk.id}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return
                          if (handleDirectionalMouseDown(e, stk.timeline_start, stk.timeline_start + stk.duration, 'STK')) return
                          e.stopPropagation()
                          if (tryStartExistingGroupDrag(e, 'stk', stk.id, stk.timeline_start)) return
                          selectSticker(stk.id)
                          setPlayhead(stk.timeline_start)
                          if (trackLocks['STK']) return
                          setStkDragState({ stkId: stk.id, mode: 'move', startX: e.clientX, origStart: stk.timeline_start, origDur: stk.duration })
                        }}
                        onContextMenu={(e) => {
                          selectSticker(stk.id)
                          openItemContextMenu(e, 'stk', stk.id, stk.name, Boolean(trackLocks['STK']))
                        }}
                        style={{ left: stk.timeline_start * pxPerSec, width: Math.max(40, stk.duration * pxPerSec) }}
                        className={`group absolute top-0.5 bottom-0.5 rounded px-2 text-[10px] font-medium flex items-center justify-between gap-1 cursor-grab active:cursor-grabbing border transition ${
                          isSel
                            ? 'bg-emerald-500/75 border-white text-[#071810] ring-1 ring-emerald-200 z-20'
                            : 'bg-emerald-600/45 border-emerald-400/75 text-emerald-100 hover:bg-emerald-500/60 z-10'
                        }`}
                        title={`贴纸: ${stk.name} — 拖动平移 · 拖左右边调时长 · 预览画面可直接拖放缩放旋转`}
                      >
                        <span className="truncate flex items-center gap-1 pointer-events-none">
                          <span>{stk.kind === 'emoji' ? stk.content : '🖼️'}</span>
                          <span>{stk.name}</span>
                        </span>
                        {!trackLocks['STK'] && (
                          <>
                            <button
                              onMouseDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation()
                                deleteStickerClip(stk.id)
                              }}
                              className="hidden group-hover:block px-1 rounded bg-black/40 hover:bg-red-500 text-white text-[9px]"
                            >
                              ×
                            </button>
                            <div
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectSticker(stk.id)
                                setStkDragState({ stkId: stk.id, mode: 'left', startX: e.clientX, origStart: stk.timeline_start, origDur: stk.duration })
                              }}
                              className="absolute left-0 top-0 bottom-0 w-1.5 hover:bg-white/80 cursor-ew-resize rounded-l"
                            />
                            <div
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectSticker(stk.id)
                                setStkDragState({ stkId: stk.id, mode: 'right', startX: e.clientX, origStart: stk.timeline_start, origDur: stk.duration })
                              }}
                              className="absolute right-0 top-0 bottom-0 w-1.5 hover:bg-white/80 cursor-ew-resize rounded-r"
                            />
                          </>
                        )}
                      </div>
                    )
                  })}
              </div>
            )}

            {/* Dedicated Track T 贴片 */}
            <div data-empty-track="1" data-track-key="OV" className="h-7 border-b border-[#1E2027] relative bg-[#15121A]/50">
              {!trackMuted.OV &&
                textOverlays.map((ov) => {
                  const isOvSel = selectedOverlayId === ov.id || selectedOverlayIds.includes(ov.id)
                  return (
                    <div
                      key={ov.id}
                      onMouseDown={(e) => {
                        if (e.button !== 0) return
                        if (handleDirectionalMouseDown(e, ov.timeline_start, ov.timeline_start + ov.duration, 'OV')) return
                        e.stopPropagation()
                        if (tryStartExistingGroupDrag(e, 'ov', ov.id, ov.timeline_start)) return
                        selectOverlay(ov.id)
                        setPlayhead(ov.timeline_start)
                        if (trackLocks['OV']) return
                        setOvDragState({
                          ovId: ov.id,
                          mode: 'move',
                          startX: e.clientX,
                          origStart: ov.timeline_start,
                          origDur: ov.duration,
                        })
                      }}
                      onContextMenu={(e) => {
                        selectOverlay(ov.id)
                        openItemContextMenu(e, 'ov', ov.id, ov.text, Boolean(trackLocks['OV']))
                      }}
                      style={{ left: ov.timeline_start * pxPerSec, width: Math.max(36, ov.duration * pxPerSec) }}
                      className={`group absolute top-0.5 bottom-0.5 rounded px-2 text-[10px] flex items-center justify-between gap-1 cursor-grab active:cursor-grabbing border transition ${
                        isOvSel
                          ? 'bg-fuchsia-500/45 border-white text-white ring-1 ring-fuchsia-300 z-20'
                          : 'bg-fuchsia-500/25 border-fuchsia-400/65 text-fuchsia-100 hover:bg-fuchsia-500/35 z-10'
                      }`}
                      title={`标题/角标贴片: ${ov.text}`}
                    >
                    <span className="truncate pointer-events-none">{ov.text}</span>
                    {!trackLocks['OV'] && (
                      <>
                        <button
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation()
                            deleteTextOverlay(ov.id)
                          }}
                          className="hidden group-hover:block px-0.5 rounded bg-black/40 hover:bg-red-500 text-fuchsia-100 text-[9px] shrink-0"
                        >
                          ×
                        </button>
                        <div
                          onMouseDown={(e) => {
                            e.stopPropagation()
                            setOvDragState({ ovId: ov.id, mode: 'right', startX: e.clientX, origStart: ov.timeline_start, origDur: ov.duration })
                          }}
                          className="absolute right-0 top-0 bottom-0 w-1.5 bg-fuchsia-300/0 group-hover:bg-fuchsia-300/80 cursor-ew-resize rounded-r"
                        />
                      </>
                    )}
                    </div>
                  )
                })}
            </div>

            {/* Dynamic Independent Subtitle Tracks (T1..T6) */}
            {subTrackIndices.map((ti) => {
              const isMuted = trackMuted.T || Boolean(mutedSubTracks[ti])
              const lockKey = `T${ti + 1}`
              const isLocked = Boolean(trackLocks[lockKey])
              const trackSubs = mappedSubs.filter((s) => (s.track_index ?? 0) === ti)
              return (
                <div
                  key={`sub_lane_${ti}`}
                  data-empty-track="1"
                  data-track-key={lockKey}
                  onDoubleClick={(e) => {
                    if (!isLocked && (e.target as HTMLElement).dataset.emptyTrack === '1') {
                      e.stopPropagation()
                      addStandaloneSubtitle(undefined, clientXToTime(e.clientX), 3.0, ti)
                    }
                  }}
                  className={`h-7 border-b border-[#1E2027] relative transition ${
                    ti % 2 === 0 ? 'bg-[#171510]/45' : 'bg-[#191610]/70'
                  }`}
                >
                  {trackSubs.length === 0 && (
                    <div className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-[9px] text-amber-300/35">
                      双击空白处或点「+ 加字幕」直接添加独立字幕到 T{ti + 1}
                    </div>
                  )}
                  {!isMuted &&
                    trackSubs.map((sub) => {
                      const rawSub = project.subtitles.find((s) => s.id === sub.id)
                      const x = sub.start * pxPerSec
                      const w = Math.max(28, (sub.end - sub.start) * pxPerSec)
                      const isSel = selectedSubtitleId === sub.id || selectedSubtitleIds.includes(sub.id)
                      return (
                        <div
                          key={`${sub.id}_${sub.start}`}
                          onMouseDown={(e) => {
                            if (e.button !== 0) return
                            if (handleDirectionalMouseDown(e, sub.start, sub.end, lockKey)) return
                            e.stopPropagation()
                            if (tryStartExistingGroupDrag(e, 'sub', sub.id, sub.start)) return
                            selectSubtitle(sub.id)
                            setPlayhead(sub.start)
                            if (isLocked) return
                            setSubTrimState({
                              subId: sub.id,
                              mode: 'move',
                              isStandalone: sub.is_standalone,
                              startX: e.clientX,
                              startY: e.clientY,
                              origStart: sub.start,
                              origEnd: sub.end,
                              origTrackIdx: ti,
                              maxTracks: subTrackCount,
                            })
                          }}
                          onContextMenu={(e) => {
                            selectSubtitle(sub.id)
                            openItemContextMenu(e, 'sub', sub.id, sub.text || '字幕', isLocked)
                          }}
                          style={{ left: x, width: w }}
                          className={`group absolute top-0.5 bottom-0.5 rounded px-2 text-[10px] flex items-center justify-between gap-1 cursor-grab active:cursor-grabbing border transition ${
                            isSel
                              ? 'bg-amber-500/35 border-white text-white ring-1 ring-amber-300/60 z-20'
                              : 'bg-amber-500/20 border-amber-500/50 text-amber-100 hover:bg-amber-500/30 z-10'
                          }`}
                        >
                          <span className="truncate pointer-events-none">{sub.text || '（空字幕）'}</span>
                          {!isLocked && (
                            <div className="hidden group-hover:flex items-center gap-0.5 shrink-0 pr-0.5">
                              <button
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  duplicateSubtitle(sub.id)
                                }}
                                className="px-1 rounded bg-black/45 hover:bg-amber-500 hover:text-black text-[8px]"
                              >
                                复
                              </button>
                              <button
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  deleteSubtitleOnly(sub.id)
                                }}
                                className="px-1 rounded bg-black/45 hover:bg-red-500 text-amber-100 text-[9px]"
                              >
                                ×
                              </button>
                            </div>
                          )}
                          {rawSub && !isLocked && (
                            <>
                              <div
                                onMouseDown={(e) => {
                                  e.stopPropagation()
                                  selectSubtitle(sub.id)
                                  setSubTrimState({
                                    subId: rawSub.id,
                                    mode: 'left',
                                    isStandalone: sub.is_standalone,
                                    startX: e.clientX,
                                    startY: e.clientY,
                                    origStart: sub.is_standalone ? sub.start : rawSub.source_start,
                                    origEnd: sub.is_standalone ? sub.end : rawSub.source_end,
                                    origTrackIdx: ti,
                                    maxTracks: subTrackCount,
                                  })
                                }}
                                className="absolute left-0 top-0 bottom-0 w-1.5 bg-amber-300/0 group-hover:bg-amber-300/85 cursor-ew-resize rounded-l"
                              />
                              <div
                                onMouseDown={(e) => {
                                  e.stopPropagation()
                                  selectSubtitle(sub.id)
                                  setSubTrimState({
                                    subId: rawSub.id,
                                    mode: 'right',
                                    isStandalone: sub.is_standalone,
                                    startX: e.clientX,
                                    startY: e.clientY,
                                    origStart: sub.is_standalone ? sub.start : rawSub.source_start,
                                    origEnd: sub.is_standalone ? sub.end : rawSub.source_end,
                                    origTrackIdx: ti,
                                    maxTracks: subTrackCount,
                                  })
                                }}
                                className="absolute right-0 top-0 bottom-0 w-1.5 bg-amber-300/0 group-hover:bg-amber-300/85 cursor-ew-resize rounded-r"
                              />
                            </>
                          )}
                        </div>
                      )
                    })}
                </div>
              )
            })}

            {/* Multi-Track Video Overlay Lanes (V8..V2 stacked UPWARD above V1 — Full Bidirectional Drag/Cross-Track/Trim/Drop!) */}
            {overlayVideoTracks.map((tr) => {
              const isLocked = Boolean(trackLocks[tr])
              const isHidden = Boolean(trackHidden[tr]) || (tr === 'V2' && trackMuted.V2)
              const trackClips = project.clips.filter((c) => c.track === tr && !c.disabled)
              return (
                <div
                  key={`vlane_${tr}`}
                  data-empty-track="1"
                  data-video-lane={tr}
                  data-track-key={tr}
                  onDragOver={(e) => {
                    if (e.dataTransfer.types.includes('application/x-vlogcut-asset-id')) {
                      e.preventDefault()
                      setDropTrackHighlight(tr)
                    }
                  }}
                  onDragLeave={() => setDropTrackHighlight((cur) => (cur === tr ? null : cur))}
                  onDrop={(e) => handleDropAssetOnTrack(e, tr)}
                  className={`h-10 border-b border-[#1E2027] relative transition ${
                    dropTrackHighlight === tr ? 'bg-violet-500/20 ring-1 ring-inset ring-violet-400' : 'bg-[#13131A]/60'
                  }`}
                >
                  {trackClips.length === 0 && (
                    <div className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-[9px] text-violet-300/30">
                      拖入左侧素材或直接从 V1 主轨拖到 {tr} 画中画轨（支持自由拖动、上下跨轨与裁剪）
                    </div>
                  )}
                  {trackClips.map((c) => {
                    const asset = project.assets.find((a) => a.id === c.asset_id)
                    const dur = clipDuration(c)
                    const x = c.timeline_start * pxPerSec
                    const w = Math.max(30, dur * pxPerSec)
                    const isSel = selectedClipId === c.id || selectedClipIds.includes(c.id)
                    const stripUrl = asset?.filmstrip_url ? resolveApiUrl(asset.filmstrip_url) : null
                    return (
                      <div
                        key={c.id}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return
                          if (handleDirectionalMouseDown(e, c.timeline_start, c.timeline_start + dur, tr)) return
                          e.stopPropagation()
                          if (toolMode === 'razor') {
                            if (!isLocked) splitClipAtTimelineTime(c.id, clientXToTime(e.clientX))
                            return
                          }
                          if (e.shiftKey || e.ctrlKey || e.metaKey) {
                            toggleClipInSelection(c.id)
                            return
                          }
                          if (tryStartExistingGroupDrag(e, 'clip', c.id, c.timeline_start)) return
                          selectClip(c.id)
                          if (isLocked) return
                          setVideoClipDrag({
                            clipId: c.id,
                            startX: e.clientX,
                            startY: e.clientY,
                            origTlStart: c.timeline_start,
                            origTrack: tr,
                            clipDur: dur,
                            snapCandidates: buildClipSnapCandidates(c.id),
                          })
                        }}
                        onContextMenu={(e) => openClipContextMenu(e, c.id)}
                        style={{ left: x, width: w }}
                        className={`group absolute top-1 bottom-1 rounded overflow-hidden flex items-center border transition ${
                          toolMode === 'razor'
                            ? 'cursor-crosshair'
                            : toolMode === 'select_forward' || toolMode === 'select_backward'
                              ? 'cursor-pointer'
                              : 'cursor-grab active:cursor-grabbing'
                        } ${isHidden ? 'opacity-40' : ''} ${
                          isSel
                            ? 'bg-violet-500/35 border-white text-white ring-1 ring-violet-300/60 z-20'
                            : 'bg-violet-900/45 border-violet-500/60 text-violet-100 hover:border-violet-300 z-10'
                        }`}
                        title={`${asset?.name || '画中画'} (${dur.toFixed(1)}s) — 左右拖平移 · 上下拖跨视频轨(可拖回 V1 主轨或拖到顶建新轨) · 拖左右边裁剪`}
                      >
                        {stripUrl && (
                          <div
                            className="absolute inset-0 opacity-45 pointer-events-none"
                            style={{
                              backgroundImage: `url(${stripUrl})`,
                              backgroundSize: 'auto 100%',
                              backgroundRepeat: 'repeat-x',
                            }}
                          />
                        )}
                        {asset?.has_audio && asset.media_type !== 'image' && (c.overlay_audio_enabled ?? true) && (
                          <div className="absolute left-0 right-0 bottom-0 h-3 pointer-events-none opacity-75">
                            <ClipWaveformCanvas
                              waveform={waveforms[c.asset_id]}
                              channel={
                                c.audio.mode === 'vocals_only'
                                  ? 'vocals'
                                  : c.audio.mode === 'background_only'
                                    ? 'background'
                                    : 'original'
                              }
                              sourceStart={c.source_start}
                              sourceEnd={c.source_end}
                              width={w}
                              height={12}
                              color="#A78BFA"
                              dimmed={isHidden}
                            />
                          </div>
                        )}
                        <div className="relative z-10 px-2 flex items-center justify-between gap-1 min-w-0 w-full">
                          <div className="flex items-center gap-1 min-w-0">
                            {asset?.alpha_packed && (
                              <span className="px-1 rounded bg-violet-400 text-black font-bold text-[8px] shrink-0">抠像</span>
                            )}
                            {asset?.media_type === 'image' && (
                              <span className="px-1 rounded bg-emerald-400 text-black font-bold text-[8px] shrink-0">图</span>
                            )}
                            {c.is_compound && (
                              <span className="px-1 rounded bg-indigo-400 text-black font-bold text-[8px] shrink-0">复合</span>
                            )}
                            <span className="truncate text-[10px] font-medium drop-shadow">
                              {c.is_compound && c.compound_label ? c.compound_label : asset?.name || '画中画'}
                            </span>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {c.color.lut_enabled && c.color.lut_id && (
                              <span className="px-1 rounded bg-emerald-500/35 border border-emerald-400/50 text-emerald-200 text-[8px] font-mono">
                                LUT
                              </span>
                            )}
                            {asset?.has_audio && asset.media_type !== 'image' && (
                              !(c.overlay_audio_enabled ?? true) ? (
                                <span className="px-1 rounded bg-black/55 text-zinc-400 text-[8px]">静音</span>
                              ) : c.audio.mode === 'background_only' ? (
                                <span className="px-1 rounded bg-amber-500/35 text-amber-200 text-[8px]">背景</span>
                              ) : c.audio.mode === 'vocals_only' ? (
                                <span className="px-1 rounded bg-cyan-500/35 text-cyan-200 text-[8px]">人声</span>
                              ) : null
                            )}
                            <span className="text-[9px] font-mono text-violet-200/80 drop-shadow">{dur.toFixed(1)}s</span>
                          </div>
                        </div>
                        {/* Visual Draggable Keyframe Diamonds (◆) on V2..V8 Clips */}
                        {(c.keyframes || []).map((kf) => (
                          <div
                            key={kf.id}
                            onMouseDown={(e) => {
                              e.stopPropagation()
                              selectClip(c.id)
                              pushUndoSnapshot()
                              setKfDrag({ clipId: c.id, kfId: kf.id, startX: e.clientX, origTime: kf.time })
                            }}
                            style={{ left: Math.max(4, Math.min(w - 8, kf.time * pxPerSec - 4)) }}
                            className="absolute bottom-0.5 w-2 h-2 rotate-45 bg-amber-300 border border-black cursor-ew-resize z-30 hover:scale-125 transition shadow"
                            title={`关键帧 ${kf.time.toFixed(2)}s（缩放 ${kf.scale.toFixed(2)}x）— 左右拖动重定时`}
                          />
                        ))}
                        {!isLocked && (
                          <>
                            <div
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectClip(c.id)
                                setTrimState({
                                  clipId: c.id,
                                  edge: 'left',
                                  isOverlay: true,
                                  startX: e.clientX,
                                  origStart: c.source_start,
                                  origEnd: c.source_end,
                                  origTlStart: c.timeline_start,
                                  speed: c.speed,
                                })
                              }}
                              className="absolute left-0 top-0 bottom-0 w-2 bg-violet-300/0 group-hover:bg-violet-300/80 cursor-ew-resize z-20"
                              title="拖动裁剪片头"
                            />
                            <div
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectClip(c.id)
                                setTrimState({
                                  clipId: c.id,
                                  edge: 'right',
                                  isOverlay: true,
                                  startX: e.clientX,
                                  origStart: c.source_start,
                                  origEnd: c.source_end,
                                  origTlStart: c.timeline_start,
                                  speed: c.speed,
                                })
                              }}
                              className="absolute right-0 top-0 bottom-0 w-2 bg-violet-300/0 group-hover:bg-violet-300/80 cursor-ew-resize z-20"
                              title="拖动裁剪片尾"
                            />
                          </>
                        )}
                      </div>
                    )
                  })}
                </div>
              )
            })}

            {/* Centered Magnetic Spine: Track V1 Main Video Track + Embedded Mini Waveforms */}
            <div
              data-empty-track="1"
              data-video-lane="V1"
              data-track-key="V1"
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes('application/x-vlogcut-asset-id')) {
                  e.preventDefault()
                  setDropTrackHighlight('V1')
                }
              }}
              onDragLeave={() => setDropTrackHighlight((cur) => (cur === 'V1' ? null : cur))}
              onDrop={(e) => handleDropAssetOnTrack(e, 'V1')}
              className={`h-14 border-y border-[#2D3340] relative transition ${
                dropTrackHighlight === 'V1' ? 'bg-sky-500/15 ring-1 ring-inset ring-sky-400' : 'bg-[#14171D]'
              }`}
            >
              {v1Layout.map(({ clip, x, w }, idx) => {
                const asset = project.assets.find((a) => a.id === clip.asset_id)
                const isSel = selectedClipId === clip.id || selectedClipIds.includes(clip.id)
                const isLocked = Boolean(trackLocks['V1'])
                const stripUrl = asset?.filmstrip_url ? resolveApiUrl(asset.filmstrip_url) : null
                const prevActive = idx > 0 && !v1Layout[idx - 1].clip.disabled && !clip.disabled
                const hasTrans = Boolean(clip.transition_in && clip.transition_in.type !== 'none')
                const dur = clipDuration(clip)
                const v1AudioMuted = Boolean(trackHidden['V1_AUDIO']) || (anySoloAudio && !trackSolo['V1_AUDIO'])
                return (
                  <React.Fragment key={clip.id}>
                    <div
                      onDragOver={(e) => {
                        if (e.dataTransfer.types.includes('application/x-vlogcut-asset-id')) {
                          e.preventDefault()
                          setDropTrackHighlight('V1')
                        }
                      }}
                      onDrop={(e) => {
                        const droppedAsset = e.dataTransfer.getData('application/x-vlogcut-asset-id')
                        if (droppedAsset) {
                          e.preventDefault()
                          handleDropAssetOnTrack(e, 'V1')
                        }
                      }}
                      onMouseDown={(e) => {
                        if (e.button !== 0) return
                        if (handleDirectionalMouseDown(e, clip.timeline_start, clip.timeline_start + dur, 'V1')) return
                        if (toolMode === 'select' && !clip.disabled && !isLocked && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
                          e.stopPropagation()
                          if (tryStartExistingGroupDrag(e, 'clip', clip.id, clip.timeline_start)) return
                          selectClip(clip.id)
                          setVideoClipDrag({
                            clipId: clip.id,
                            startX: e.clientX,
                            startY: e.clientY,
                            origTlStart: clip.timeline_start,
                            origTrack: 'V1',
                            clipDur: dur,
                            snapCandidates: buildClipSnapCandidates(clip.id),
                          })
                        }
                      }}
                      onClick={(e) => {
                        e.stopPropagation()
                        if (didDragRef.current) return
                        if (toolMode === 'select_forward' || toolMode === 'select_backward') return
                        if (toolMode === 'razor') {
                          if (!isLocked) splitClipAtTimelineTime(clip.id, clientXToTime(e.clientX))
                        } else if (e.shiftKey || e.ctrlKey || e.metaKey) {
                          toggleClipInSelection(clip.id)
                        } else {
                          selectClip(clip.id)
                        }
                      }}
                      onContextMenu={(e) => openClipContextMenu(e, clip.id)}
                      style={{ left: x, width: w }}
                      className={`group absolute top-1 bottom-1 rounded overflow-hidden border transition ${
                        toolMode === 'razor'
                          ? 'cursor-crosshair'
                          : toolMode === 'select_forward' || toolMode === 'select_backward'
                            ? 'cursor-pointer'
                            : 'cursor-grab active:cursor-grabbing'
                      } ${
                        clip.disabled
                          ? 'bg-red-950/30 border-red-500/40 opacity-50'
                          : isSel
                            ? 'bg-[#1D2B36] border-white ring-1 ring-[#00D4DA] z-20'
                            : clip.is_compound
                              ? 'bg-indigo-950/55 border-indigo-400/70 hover:border-indigo-300 z-10'
                              : 'bg-[#19222C] border-[#2C3F4E] hover:border-[#00D4DA]/75 z-10'
                      }`}
                      title={`${asset?.name || '主轨片段'} (${dur.toFixed(1)}s) — 左右拖排序/平移 · 向上拖可直接移至 V2~V8 画中画轨`}
                    >
                      {stripUrl && !clip.disabled && (
                        <div
                          className="absolute inset-0 opacity-65 pointer-events-none"
                          style={{
                            backgroundImage: `url(${stripUrl})`,
                            backgroundSize: 'auto 100%',
                            backgroundRepeat: 'repeat-x',
                          }}
                        />
                      )}
                      <div className="relative z-10 h-full flex flex-col justify-between p-1 pointer-events-none">
                        <div className="flex items-center justify-between gap-1 text-[10px]">
                          <span className="truncate font-medium text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                            {clip.is_compound && clip.compound_label ? clip.compound_label : asset?.name || '片段'}
                          </span>
                          <span className="text-[9px] font-mono text-zinc-200 bg-black/55 px-1 rounded shrink-0">
                            {dur.toFixed(1)}s
                          </span>
                        </div>
                        <div className="flex items-center gap-1">
                          {asset?.source_missing && (
                            <span className="text-[8px] px-1 rounded bg-red-500 text-white font-bold">脱机</span>
                          )}
                          {clip.is_compound && (
                            <span className="text-[8px] px-1 rounded bg-indigo-400 text-black font-bold">复合</span>
                          )}
                          {clip.color.lut_enabled && clip.color.lut_id && (
                            <span className="text-[8px] px-1 rounded bg-emerald-500/80 text-black font-bold">LUT</span>
                          )}
                          {asset?.media_type === 'image' && (
                            <span className="text-[8px] px-1 rounded bg-sky-400 text-black font-bold">图片</span>
                          )}
                          {clip.speed !== 1 && (
                            <span className="text-[8px] px-1 rounded bg-amber-400 text-black font-bold">{clip.speed}x</span>
                          )}
                          {clip.audio.vocals_volume <= 0.01 && clip.audio.background_volume <= 0.01 && (
                            <span className="text-[8px] px-1 rounded bg-zinc-700/90 text-zinc-200">静音</span>
                          )}
                        </div>
                      </div>
                      {/* Visual Draggable Keyframe Diamonds (◆) right on V1 clips */}
                      {!clip.disabled &&
                        (clip.keyframes || []).map((kf) => (
                          <div
                            key={kf.id}
                            onMouseDown={(e) => {
                              e.stopPropagation()
                              selectClip(clip.id)
                              pushUndoSnapshot()
                              setKfDrag({ clipId: clip.id, kfId: kf.id, startX: e.clientX, origTime: kf.time })
                            }}
                            style={{ left: Math.max(4, Math.min(w - 8, kf.time * pxPerSec - 4)) }}
                            className="absolute bottom-3.5 w-2.5 h-2.5 rotate-45 bg-amber-300 border border-[#090B0E] cursor-ew-resize z-30 hover:scale-125 transition shadow"
                            title={`画面关键帧 ${kf.time.toFixed(2)}s（缩放 ${kf.scale.toFixed(2)}x）— 左右拖动重定时`}
                          />
                        ))}
                      {/* Jianying-style embedded bottom audio waveform strip on V1 clips */}
                      {asset?.has_audio && !clip.disabled && (
                        <div className="absolute left-0 right-0 bottom-0 h-3 bg-black/45 pointer-events-none">
                          <ClipWaveformCanvas
                            waveform={waveforms[clip.asset_id]}
                            channel="original"
                            sourceStart={clip.source_start}
                            sourceEnd={clip.source_end}
                            width={w}
                            height={12}
                            color="#22D3EE"
                            dimmed={v1AudioMuted || (clip.audio.vocals_volume <= 0.01 && clip.audio.background_volume <= 0.01)}
                          />
                        </div>
                      )}
                      {!clip.disabled && !isLocked && (
                        <>
                          <div
                            onMouseDown={(e) => {
                              e.stopPropagation()
                              selectClip(clip.id)
                              setTrimState({
                                clipId: clip.id,
                                edge: 'left',
                                isOverlay: false,
                                startX: e.clientX,
                                origStart: clip.source_start,
                                origEnd: clip.source_end,
                                origTlStart: clip.timeline_start,
                                speed: clip.speed,
                              })
                            }}
                            className="absolute left-0 top-0 bottom-0 w-2 bg-[#00D4DA]/0 group-hover:bg-[#00D4DA]/75 cursor-ew-resize z-20"
                          />
                          <div
                            onMouseDown={(e) => {
                              e.stopPropagation()
                              selectClip(clip.id)
                              setTrimState({
                                clipId: clip.id,
                                edge: 'right',
                                isOverlay: false,
                                startX: e.clientX,
                                origStart: clip.source_start,
                                origEnd: clip.source_end,
                                origTlStart: clip.timeline_start,
                                speed: clip.speed,
                              })
                            }}
                            className="absolute right-0 top-0 bottom-0 w-2 bg-[#00D4DA]/0 group-hover:bg-[#00D4DA]/75 cursor-ew-resize z-20"
                          />
                        </>
                      )}
                    </div>

                    {/* Seam Transition Button (⋈) */}
                    {prevActive && !isLocked && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          setContextMenu(null)
                          setTransitionPopover({
                            x: Math.min(e.clientX, window.innerWidth - 220),
                            y: Math.max(20, e.clientY - 190),
                            clipId: clip.id,
                          })
                        }}
                        style={{ left: x - 9 }}
                        className={`absolute top-1/2 -translate-y-1/2 w-[18px] h-[18px] rounded-sm flex items-center justify-center text-[10px] font-bold z-30 border transition ${
                          hasTrans
                            ? 'bg-[#00D4DA] border-white text-[#090B0E] shadow'
                            : 'bg-[#1D2028]/90 border-[#3B4252] text-zinc-400 hover:text-white hover:border-[#00D4DA]'
                        }`}
                        title={hasTrans ? `转场: ${clip.transition_in?.type} (${clip.transition_in?.duration}s)` : '点击添加片段接缝转场'}
                      >
                        ⋈
                      </button>
                    )}
                  </React.Fragment>
                )
              })}
            </div>

            {/* Optional Expandable V1 Stem Waveforms (Vocals + Background with J/L-Cut & Fade Dots) */}
            {showV1Stems && (
              <>
                <div data-empty-track="1" className="h-9 border-b border-[#1E2027] relative bg-[#101419]">
                  {v1Layout.map(({ clip, x, w }) => {
                    if (clip.disabled) return null
                    const dimmed = trackMuted.A1 || clip.audio.mode === 'background_only' || clip.audio.vocals_volume <= 0.01
                    const cDur = clipDuration(clip)
                    const fiPx = Math.min(w * 0.45, clip.audio.fade_in * pxPerSec)
                    const foPx = Math.min(w * 0.45, clip.audio.fade_out * pxPerSec)
                    const leadInPx = Math.max(0, (clip.audio.audio_lead_in ?? 0) * pxPerSec)
                    const trailOutPx = Math.max(0, (clip.audio.audio_trail_out ?? 0) * pxPerSec)
                    return (
                      <React.Fragment key={`v1a1_${clip.id}`}>
                        {leadInPx > 2 && !dimmed && (
                          <div
                            style={{ left: Math.max(0, x - leadInPx), width: Math.min(leadInPx, x) }}
                            className="absolute top-1 bottom-1 rounded-l bg-cyan-400/20 border-l border-y border-dashed border-cyan-400/70 pointer-events-none z-10 flex items-center pl-1"
                          >
                            <span className="text-[8px] font-bold text-cyan-200">J</span>
                          </div>
                        )}
                        {trailOutPx > 2 && !dimmed && (
                          <div
                            style={{ left: x + w, width: trailOutPx }}
                            className="absolute top-1 bottom-1 rounded-r bg-amber-400/20 border-r border-y border-dashed border-amber-400/70 pointer-events-none z-10 flex items-center justify-end pr-1"
                          >
                            <span className="text-[8px] font-bold text-amber-200">L</span>
                          </div>
                        )}
                        <div
                          onClick={() => selectClip(clip.id)}
                          style={{ left: x, width: w }}
                          className={`group absolute top-1 bottom-1 rounded overflow-hidden border cursor-pointer ${
                            dimmed ? 'bg-zinc-900/60 border-zinc-800' : 'bg-cyan-950/35 border-cyan-500/35'
                          }`}
                        >
                          <ClipWaveformCanvas
                            waveform={waveforms[clip.asset_id]}
                            channel="vocals"
                            sourceStart={clip.source_start}
                            sourceEnd={clip.source_end}
                            width={w}
                            height={26}
                            color="#06B6D4"
                            dimmed={dimmed}
                          />
                          <div
                            onMouseDown={(e) => {
                              e.stopPropagation()
                              pushUndoSnapshot()
                              setFadeDrag({ clipId: clip.id, edge: 'in', startX: e.clientX, origVal: clip.audio.fade_in, maxDur: Math.min(3, cDur * 0.45) })
                            }}
                            style={{ left: Math.max(0, fiPx - 4) }}
                            className="absolute top-0 w-2.5 h-2.5 rounded-full bg-white border border-cyan-500 cursor-ew-resize opacity-0 group-hover:opacity-100 z-20"
                          />
                          <div
                            onMouseDown={(e) => {
                              e.stopPropagation()
                              pushUndoSnapshot()
                              setFadeDrag({ clipId: clip.id, edge: 'out', startX: e.clientX, origVal: clip.audio.fade_out, maxDur: Math.min(3, cDur * 0.45) })
                            }}
                            style={{ right: Math.max(0, foPx - 4) }}
                            className="absolute top-0 w-2.5 h-2.5 rounded-full bg-white border border-cyan-500 cursor-ew-resize opacity-0 group-hover:opacity-100 z-20"
                          />
                        </div>
                      </React.Fragment>
                    )
                  })}
                </div>
                <div data-empty-track="1" className="h-9 border-b border-[#1E2027] relative bg-[#151210]">
                  {v1Layout.map(({ clip, x, w }) => {
                    if (clip.disabled) return null
                    const dimmed = trackMuted.A2 || clip.audio.mode === 'vocals_only' || clip.audio.background_volume <= 0.01
                    return (
                      <div
                        key={`v1a2_${clip.id}`}
                        onClick={() => selectClip(clip.id)}
                        style={{ left: x, width: w }}
                        className={`absolute top-1 bottom-1 rounded overflow-hidden border cursor-pointer ${
                          dimmed ? 'bg-zinc-900/60 border-zinc-800' : 'bg-orange-950/35 border-orange-500/35'
                        }`}
                      >
                        <ClipWaveformCanvas
                          waveform={waveforms[clip.asset_id]}
                          channel="background"
                          sourceStart={clip.source_start}
                          sourceEnd={clip.source_end}
                          width={w}
                          height={26}
                          color="#F97316"
                          dimmed={dimmed}
                        />
                      </div>
                    )
                  })}
                </div>
              </>
            )}

            {/* Dynamic Multi-Track Independent Audio Lanes (A1..A8 — Full Drag / Cross-Track / Trim / Split / Waveforms!) */}
            {audioTrackIndices.map((ai) => {
              const aKey = `A${ai + 1}`
              const isLocked = Boolean(trackLocks[aKey])
              const isMuted = Boolean(trackHidden[aKey]) || (anySoloAudio && !trackSolo[aKey])
              const laneBgms = bgmClips.filter((b) => (b.track_index ?? 0) === ai)
              const laneVos = voiceovers.filter((v) => (v.track_index ?? 1) === ai)
              return (
                <div
                  key={`alane_${aKey}`}
                  data-empty-track="1"
                  data-track-key={aKey}
                  className={`h-10 border-b border-[#1E2027] relative ${
                    ai % 2 === 0 ? 'bg-[#0F141A]' : 'bg-[#101319]'
                  }`}
                >
                  {laneBgms.length === 0 && laneVos.length === 0 && (
                    <div className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-[9px] text-sky-300/25">
                      独立音频轨 {aKey}（支持拖放多段 BGM / 音效 / 分离音频 / 旁白，上下拖动可跨轨）
                    </div>
                  )}

                  {/* BGM / SFX / Extracted Audio Clips */}
                  {laneBgms.map((bgm) => {
                    const s0 = bgm.source_start || 0
                    const s1 = bgm.source_end > s0 ? bgm.source_end : bgm.duration
                    const spd = Math.max(0.5, bgm.speed || 1)
                    const dur = Math.max(0.2, (s1 - s0) / spd)
                    const x = bgm.timeline_start * pxPerSec
                    const w = Math.max(36, dur * pxPerSec)
                    const isSel = selectedBgmId === bgm.id || selectedBgmIds.includes(bgm.id)
                    const isExtracted = bgm.kind === 'extracted'
                    return (
                      <div
                        key={bgm.id}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return
                          if (handleDirectionalMouseDown(e, bgm.timeline_start, bgm.timeline_start + dur, aKey)) return
                          e.stopPropagation()
                          if (toolMode === 'razor') {
                            if (!isLocked) splitBgmAtTime(bgm.id, clientXToTime(e.clientX))
                            return
                          }
                          if (tryStartExistingGroupDrag(e, 'bgm', bgm.id, bgm.timeline_start)) return
                          selectBgm(bgm.id)
                          if (isLocked) return
                          setBgmDragState({
                            bgmId: bgm.id,
                            mode: 'move',
                            startX: e.clientX,
                            startY: e.clientY,
                            origTlStart: bgm.timeline_start,
                            origSrcStart: s0,
                            origSrcEnd: s1,
                            origTrackIdx: ai,
                            maxDur: bgm.duration,
                          })
                        }}
                        onContextMenu={(e) => {
                          selectBgm(bgm.id)
                          openItemContextMenu(e, 'bgm', bgm.id, bgm.name, isLocked)
                        }}
                        style={{ left: x, width: w }}
                        className={`group absolute top-1 bottom-1 rounded overflow-hidden border transition ${
                          toolMode === 'razor' ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'
                        } ${isMuted || bgm.disabled ? 'opacity-40' : ''} ${
                          isSel
                            ? 'bg-sky-600/45 border-white text-white ring-1 ring-sky-300 z-20'
                            : isExtracted
                              ? 'bg-teal-900/55 border-teal-400/60 text-teal-100 hover:border-teal-300 z-10'
                              : 'bg-sky-900/55 border-sky-400/60 text-sky-100 hover:border-sky-300 z-10'
                        }`}
                        title={`${bgm.name} (${dur.toFixed(1)}s) — 左右拖平移 · 上下拖跨音频轨(A1..A8) · 拖左右边裁剪 · 剃刀/Ctrl+B分割`}
                      >
                        <div className="absolute inset-0 pointer-events-none opacity-80">
                          <ClipWaveformCanvas
                            waveform={waveforms[bgm.id]}
                            channel="original"
                            sourceStart={s0}
                            sourceEnd={s1}
                            width={w}
                            height={30}
                            color={isExtracted ? '#2DD4BF' : '#38BDF8'}
                            dimmed={isMuted || Boolean(bgm.disabled)}
                          />
                        </div>
                        <div className="relative z-10 px-2 pt-0.5 flex items-center justify-between gap-1 text-[10px]">
                          <span className="truncate font-medium drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">{bgm.name}</span>
                          <div className="flex items-center gap-0.5 shrink-0">
                            {(bgm.speed ?? 1) !== 1 && (
                              <span className="text-[8px] px-1 rounded bg-black/50 text-amber-300">{bgm.speed}x</span>
                            )}
                            {bgm.eq_preset && bgm.eq_preset !== 'none' && (
                              <span className="text-[8px] px-1 rounded bg-black/50 text-fuchsia-300">变声</span>
                            )}
                            {bgm.ducking_enabled && (
                              <span className="text-[8px] px-1 rounded bg-black/50 text-emerald-300">闪避</span>
                            )}
                            {(bgm.beat_markers?.length || 0) > 0 && (
                              <span className="text-[8px] px-1 rounded bg-yellow-400/90 text-black font-bold">
                                {bgm.beat_markers!.length}拍
                              </span>
                            )}
                            {!isLocked && (
                              <div className="hidden group-hover:flex items-center gap-0.5">
                                <button
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    duplicateBgmClip(bgm.id)
                                  }}
                                  className="px-1 rounded bg-black/55 hover:bg-sky-400 hover:text-black text-[8px]"
                                  title="复制音频"
                                >
                                  复
                                </button>
                                <button
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    deleteBgm(bgm.id)
                                  }}
                                  className="px-1 rounded bg-black/55 hover:bg-red-500 text-white text-[9px]"
                                  title="删除音频"
                                >
                                  ×
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                        {/* Yellow Beat Marker Dots (自动踩点) + Draggable Audio Volume Keyframes (◆) */}
                        {(bgm.beat_markers || []).map((bt, bi) => {
                          if (bt < s0 || bt > s1) return null
                          const spd = Math.max(0.5, bgm.speed || 1)
                          const bx = ((bt - s0) / spd) * pxPerSec
                          if (bx < 0 || bx > w) return null
                          return (
                            <div
                              key={bi}
                              style={{ left: bx - 2.5 }}
                              className="absolute bottom-0.5 w-1.5 h-1.5 rounded-full bg-yellow-300 shadow-[0_0_4px_#FACC15] pointer-events-none z-20"
                              title={`鼓点节拍 ${bt.toFixed(2)}s`}
                            />
                          )
                        })}
                        {(bgm.volume_keyframes || []).map((akf) => {
                          const ax = Math.max(4, Math.min(w - 8, akf.time * pxPerSec - 4))
                          const topPct = Math.max(10, Math.min(88, (1 - Math.min(1.5, akf.volume) / 1.5) * 100))
                          return (
                            <div
                              key={akf.id}
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectBgm(bgm.id)
                                pushUndoSnapshot()
                                setAkfDrag({
                                  bgmId: bgm.id,
                                  kfId: akf.id,
                                  startX: e.clientX,
                                  startY: e.clientY,
                                  origTime: akf.time,
                                  origVol: akf.volume,
                                  maxDur: dur,
                                })
                              }}
                              style={{ left: ax, top: `${topPct}%` }}
                              className="absolute -mt-1 w-2.5 h-2.5 rotate-45 bg-white border border-sky-500 cursor-move z-30 hover:scale-125 transition shadow"
                              title={`音量关键帧 ${akf.time.toFixed(1)}s · ${Math.round(akf.volume * 100)}%（上下拖改音量，左右拖改时间）`}
                            />
                          )
                        })}
                        {!isLocked && (
                          <>
                            <div
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectBgm(bgm.id)
                                setBgmDragState({
                                  bgmId: bgm.id,
                                  mode: 'left',
                                  startX: e.clientX,
                                  startY: e.clientY,
                                  origTlStart: bgm.timeline_start,
                                  origSrcStart: s0,
                                  origSrcEnd: s1,
                                  origTrackIdx: ai,
                                  maxDur: bgm.duration,
                                })
                              }}
                              className="absolute left-0 top-0 bottom-0 w-1.5 bg-sky-300/0 group-hover:bg-sky-300/85 cursor-ew-resize z-20"
                            />
                            <div
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectBgm(bgm.id)
                                setBgmDragState({
                                  bgmId: bgm.id,
                                  mode: 'right',
                                  startX: e.clientX,
                                  startY: e.clientY,
                                  origTlStart: bgm.timeline_start,
                                  origSrcStart: s0,
                                  origSrcEnd: s1,
                                  origTrackIdx: ai,
                                  maxDur: bgm.duration,
                                })
                              }}
                              className="absolute right-0 top-0 bottom-0 w-1.5 bg-sky-300/0 group-hover:bg-sky-300/85 cursor-ew-resize z-20"
                            />
                          </>
                        )}
                      </div>
                    )
                  })}

                  {/* Voiceover / TTS Audio Clips */}
                  {laneVos.map((vo) => {
                    const sStart = Math.max(0, vo.source_start ?? 0)
                    const sEnd = vo.source_end && vo.source_end > sStart ? Math.min(vo.duration, vo.source_end) : vo.duration
                    const spd = Math.max(0.5, vo.speed || 1)
                    const effDur = Math.max(0.2, (sEnd - sStart) / spd)
                    const isSel = selectedVoiceoverId === vo.id || selectedVoiceoverIds.includes(vo.id)
                    return (
                      <div
                        key={vo.id}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return
                          if (handleDirectionalMouseDown(e, vo.timeline_start, vo.timeline_start + effDur, aKey)) return
                          e.stopPropagation()
                          if (toolMode === 'razor') {
                            if (!isLocked) splitVoiceoverAtTime(vo.id, clientXToTime(e.clientX))
                            return
                          }
                          if (tryStartExistingGroupDrag(e, 'vo', vo.id, vo.timeline_start)) return
                          selectVoiceover(vo.id)
                          if (isLocked) return
                          setVoDragState({
                            voId: vo.id,
                            mode: 'move',
                            startX: e.clientX,
                            startY: e.clientY,
                            origTlStart: vo.timeline_start,
                            origStart: sStart,
                            origEnd: sEnd,
                            origTrackIdx: ai,
                            maxDur: vo.duration,
                          })
                        }}
                        onContextMenu={(e) => {
                          selectVoiceover(vo.id)
                          openItemContextMenu(e, 'vo', vo.id, vo.name, isLocked)
                        }}
                        style={{ left: vo.timeline_start * pxPerSec, width: Math.max(64, effDur * pxPerSec) }}
                        className={`group absolute top-1 bottom-1 rounded px-2 flex items-center justify-between gap-1 text-[10px] border transition ${
                          toolMode === 'razor' ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'
                        } ${isMuted || vo.disabled ? 'opacity-40' : ''} ${
                          isSel
                            ? 'bg-rose-500/45 border-white text-white ring-1 ring-rose-300 z-20'
                            : 'bg-rose-500/25 border-rose-400/65 text-rose-100 hover:bg-rose-500/35 z-10'
                        }`}
                        title={`${vo.name} (${effDur.toFixed(1)}s) — 拖动平移/跨轨 · 拖左右边裁剪 · 悬停可重录`}
                      >
                        <div className="flex items-center gap-1 min-w-0 pointer-events-none">
                          <Mic className="w-2.5 h-2.5 shrink-0" />
                          <span className="truncate">{vo.name}</span>
                          <span className="text-[9px] text-rose-200/75 font-mono shrink-0">{effDur.toFixed(1)}s</span>
                        </div>
                        {!isLocked && (
                          <div className="hidden group-hover:flex items-center gap-0.5 shrink-0 pr-1">
                            <button
                              onMouseDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation()
                                handleToggleVoiceover({ id: vo.id, timelineStart: vo.timeline_start, name: vo.name })
                              }}
                              className="px-1 py-0.5 rounded bg-rose-500/60 hover:bg-rose-500 text-white text-[9px]"
                            >
                              重录
                            </button>
                            <button
                              onMouseDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation()
                                deleteVoiceover(vo.id)
                              }}
                              className="px-1 py-0.5 rounded bg-black/45 hover:bg-red-600 text-rose-100 text-[9px]"
                            >
                              ×
                            </button>
                          </div>
                        )}
                        {!isLocked && (
                          <>
                            <div
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectVoiceover(vo.id)
                                setVoDragState({
                                  voId: vo.id,
                                  mode: 'left',
                                  startX: e.clientX,
                                  startY: e.clientY,
                                  origTlStart: vo.timeline_start,
                                  origStart: sStart,
                                  origEnd: sEnd,
                                  origTrackIdx: ai,
                                  maxDur: vo.duration,
                                })
                              }}
                              className="absolute left-0 top-0 bottom-0 w-1.5 cursor-ew-resize hover:bg-rose-300/80 rounded-l"
                            />
                            <div
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                selectVoiceover(vo.id)
                                setVoDragState({
                                  voId: vo.id,
                                  mode: 'right',
                                  startX: e.clientX,
                                  startY: e.clientY,
                                  origTlStart: vo.timeline_start,
                                  origStart: sStart,
                                  origEnd: sEnd,
                                  origTrackIdx: ai,
                                  maxDur: vo.duration,
                                })
                              }}
                              className="absolute right-0 top-0 bottom-0 w-1.5 cursor-ew-resize hover:bg-rose-300/80 rounded-r"
                            />
                          </>
                        )}
                      </div>
                    )
                  })}
                </div>
              )
            })}

            {/* Rubber-Band Marquee Box Multi-Select Overlay */}
            {marquee && Math.abs(marquee.curX - marquee.startX) > 4 && (
              <div
                style={{
                  left: Math.min(marquee.startX, marquee.curX),
                  top: Math.min(marquee.startY, marquee.curY),
                  width: Math.abs(marquee.curX - marquee.startX),
                  height: Math.max(24, Math.abs(marquee.curY - marquee.startY)),
                }}
                className="absolute bg-[#00D4DA]/15 border border-[#00D4DA] rounded-sm pointer-events-none z-40"
              />
            )}

            {/* Skimmer Hover Preview Hairline (预览轴) */}
            {skimmerEnabled && skimmerTime !== null && !scrubbing && (
              <div
                style={{ left: skimmerTime * pxPerSec }}
                className="absolute top-6 bottom-0 w-px border-l border-dashed border-cyan-300/75 pointer-events-none z-30"
              />
            )}

            {/* Magnetic Snap Alignment Guide Line */}
            {snapGuideX !== null && (
              <div
                style={{ left: snapGuideX }}
                className="absolute top-0 bottom-0 w-px bg-amber-300 shadow-[0_0_8px_#FCD34D] pointer-events-none z-40"
              />
            )}

            {/* Razor Guide Line */}
            {toolMode === 'razor' && razorHoverX !== null && (
              <div
                style={{ left: razorHoverX }}
                className="absolute top-6 bottom-0 w-px border-l border-dashed border-[#00D4DA] pointer-events-none z-30"
              />
            )}

            {/* Directional Track Select Forward / Backward Guide Line */}
            {(toolMode === 'select_forward' || toolMode === 'select_backward') && razorHoverX !== null && (
              <>
                <div
                  style={
                    toolMode === 'select_forward'
                      ? { left: razorHoverX, right: 0 }
                      : { left: 0, width: razorHoverX }
                  }
                  className="absolute top-6 bottom-0 bg-[#00D4DA]/[0.06] pointer-events-none z-20"
                />
                <div
                  style={{ left: razorHoverX }}
                  className="absolute top-6 bottom-0 w-px border-l-2 border-dashed border-[#00D4DA] pointer-events-none z-30"
                >
                  <div className="mt-1 ml-1 px-1.5 py-0.5 rounded bg-[#00D4DA] text-[#090B0E] text-[9px] font-bold whitespace-nowrap shadow">
                    {toolMode === 'select_forward' ? '→ 向右全选（点选/拖动）' : '← 向左全选（点选/拖动）'}
                  </div>
                </div>
              </>
            )}

            {/* Global CapCut Cyan Playhead Needle */}
            <div
              style={{ left: playhead * pxPerSec }}
              className="absolute top-0 bottom-0 w-px bg-[#00D4DA] pointer-events-none z-30 shadow-[0_0_8px_#00D4DA]"
            >
              <div className="w-2.5 h-3 -ml-[4.5px] bg-[#00D4DA] rounded-b-sm" />
            </div>
          </div>
        </div>
      </div>

      {/* Seam Transition Popover (12 Jianying Pro Transitions) */}
      {transitionPopover && trClip && (
        <div
          style={{ left: transitionPopover.x, top: Math.max(16, transitionPopover.y - 60) }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-64 bg-[#1C1E24] border border-[#323744] rounded-lg shadow-2xl p-2.5 space-y-2 text-xs"
        >
          <div className="font-semibold text-[#00D4DA] text-[11px]">片段接缝转场 (12 种)</div>
          <div className="grid grid-cols-2 gap-1 max-h-52 overflow-y-auto pr-0.5">
            {TRANSITION_OPTIONS.map((opt) => {
              const active = (trClip.transition_in?.type ?? 'none') === opt.value
              return (
                <button
                  key={opt.value}
                  onClick={() => updateClipTransition(trClip.id, { type: opt.value })}
                  className={`text-left px-2 py-1 rounded text-[11px] transition truncate ${
                    active ? 'bg-[#00D4DA]/20 text-[#00D4DA] font-medium border border-[#00D4DA]/50' : 'text-zinc-300 hover:bg-[#272B35] border border-transparent'
                  }`}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
          {(trClip.transition_in?.type ?? 'none') !== 'none' && (
            <div className="pt-1 border-t border-[#2A2E38]">
              <div className="flex justify-between text-[10px] text-zinc-400 mb-0.5">
                <span>转场时长</span>
                <span className="font-mono text-zinc-200">{(trClip.transition_in?.duration ?? 0.4).toFixed(1)}s</span>
              </div>
              <input
                type="range"
                min={0.2}
                max={1.5}
                step={0.1}
                value={trClip.transition_in?.duration ?? 0.4}
                onChange={(e) => updateClipTransition(trClip.id, { duration: parseFloat(e.target.value) })}
                className="w-full"
              />
            </div>
          )}
        </div>
      )}

      {/* Jianying-Style Right-Click Context Menu (with 分离音频 & Multi-Track Move!) */}
      {contextMenu && ctxClip && (
        <div
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-52 bg-[#1C1E24] border border-[#323744] rounded-lg shadow-2xl py-1 text-xs text-zinc-200"
        >
          <button onClick={() => { splitAtPlayhead(); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center justify-between">
            <span className="flex items-center gap-2"><Scissors className="w-3.5 h-3.5 text-[#00D4DA]" />分割片段</span>
            <span className="text-[10px] text-zinc-500 font-mono">Ctrl+B</span>
          </button>
          <button onClick={() => { trimLeftAtPlayhead(); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center justify-between">
            <span className="flex items-center gap-2"><ArrowLeftToLine className="w-3.5 h-3.5 text-zinc-400" />向左裁剪删除</span>
            <span className="text-[10px] text-zinc-500 font-mono">Q</span>
          </button>
          <button onClick={() => { trimRightAtPlayhead(); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center justify-between">
            <span className="flex items-center gap-2"><ArrowRightToLine className="w-3.5 h-3.5 text-zinc-400" />向右裁剪删除</span>
            <span className="text-[10px] text-zinc-500 font-mono">W</span>
          </button>
          <button onClick={() => { freezeFrameAtPlayhead(); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] text-sky-300 flex items-center gap-2">
            <Camera className="w-3.5 h-3.5" />
            <span>定格当前帧 (3秒)</span>
          </button>

          <div className="my-1 border-t border-[#2A2E38]" />

          <button onClick={() => { extractClipAudioToTrack(ctxClip.id, 'original'); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] text-teal-300 flex items-center gap-2 font-medium">
            <Music className="w-3.5 h-3.5" />
            <span>分离音频到独立音频轨</span>
          </button>
          <button onClick={() => { updateClipAudio(ctxClip.id, { mode: 'vocals_only' }); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] text-cyan-300 flex items-center gap-2">
            <AudioWaveform className="w-3.5 h-3.5" /><span>仅保留人声（需先分离）</span>
          </button>
          <button onClick={() => { updateClipAudio(ctxClip.id, { mode: 'background_only' }); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] text-amber-300 flex items-center gap-2">
            <AudioWaveform className="w-3.5 h-3.5" /><span>仅保留背景音</span>
          </button>

          <div className="my-1 border-t border-[#2A2E38]" />

          <button onClick={() => { copySelectedClip(); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center justify-between">
            <span className="flex items-center gap-2"><Copy className="w-3.5 h-3.5 text-zinc-400" />复制片段</span>
            <span className="text-[10px] text-zinc-500 font-mono">Ctrl+C</span>
          </button>
          <button onClick={() => { duplicateClip(ctxClip.id); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center justify-between">
            <span className="flex items-center gap-2"><AlignHorizontalJustifyStart className="w-3.5 h-3.5 text-zinc-400" />克隆一份</span>
            <span className="text-[10px] text-zinc-500 font-mono">Ctrl+D</span>
          </button>
          <button onClick={() => { openCropModal(ctxClip.id); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] text-[#00D4DA] flex items-center gap-2 font-medium">
            <Crop className="w-3.5 h-3.5" />
            <span>画面裁剪与构图</span>
          </button>
          <button onClick={() => { updateClipTransform(ctxClip.id, { flip_horizontal: !ctxClip.transform.flip_horizontal }); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center gap-2">
            <FlipHorizontal2 className="w-3.5 h-3.5 text-zinc-400" />
            <span>{ctxClip.transform.flip_horizontal ? '取消水平镜像' : '水平镜像翻转'}</span>
          </button>
          <button
            onClick={() => {
              selectTimelineDirection(ctxClip.timeline_start, 'forward', null)
              setContextMenu(null)
            }}
            className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center justify-between"
          >
            <span className="flex items-center gap-2"><ArrowRightFromLine className="w-3.5 h-3.5 text-[#00D4DA]" />向右全选（从此片段起）</span>
            <span className="text-[10px] text-zinc-500 font-mono">Shift+A</span>
          </button>
          <button
            onClick={() => {
              selectTimelineDirection(ctxClip.timeline_start + clipDuration(ctxClip), 'backward', null)
              setContextMenu(null)
            }}
            className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center justify-between"
          >
            <span className="flex items-center gap-2"><ArrowLeftFromLine className="w-3.5 h-3.5 text-[#00D4DA]" />向左全选（到此片段止）</span>
            <span className="text-[10px] text-zinc-500 font-mono">Alt+A</span>
          </button>

          {/* Move Clip to V1 / V2 / V3 / New Track */}
          <button
            onClick={() => {
              if (ctxClip.track === 'V1') {
                updateClipTrack(ctxClip.id, 'V2')
              } else {
                updateClipTrack(ctxClip.id, 'V1')
              }
              setContextMenu(null)
            }}
            className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center gap-2"
          >
            <Film className="w-3.5 h-3.5 text-violet-400" />
            <span>{ctxClip.track === 'V1' ? '移至 V2 画中画轨' : '移回 V1 主轨'}</span>
          </button>
          <button
            onClick={() => {
              const newTr = addVideoTrack()
              moveOverlayClip(ctxClip.id, ctxClip.timeline_start, newTr)
              setContextMenu(null)
            }}
            className="w-full px-3 py-1.5 hover:bg-[#292D38] text-violet-300 flex items-center gap-2"
          >
            <Layers className="w-3.5 h-3.5" />
            <span>移至新建视频轨 (V{videoTrackCount + 1})</span>
          </button>
          {ctxClip.is_compound ? (
            <button
              onClick={() => {
                uncompoundClip(ctxClip.id)
                setContextMenu(null)
              }}
              className="w-full px-3 py-1.5 hover:bg-[#292D38] text-indigo-300 flex items-center gap-2"
            >
              <FolderArchive className="w-3.5 h-3.5" />
              <span>解除复合片段（还原原片段）</span>
            </button>
          ) : (
            <button
              onClick={() => {
                const ids = selectedClipIds.includes(ctxClip.id) && selectedClipIds.length > 1 ? selectedClipIds : [ctxClip.id]
                createCompoundClip(ids)
                setContextMenu(null)
              }}
              className="w-full px-3 py-1.5 hover:bg-[#292D38] text-indigo-300 flex items-center gap-2"
            >
              <FolderArchive className="w-3.5 h-3.5" />
              <span>{selectedClipIds.length > 1 ? `新建复合片段 (${selectedClipIds.length}段)` : '新建复合片段'}</span>
            </button>
          )}
          <button onClick={() => { toggleClipDisabled(ctxClip.id); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center justify-between">
            <span className="flex items-center gap-2">
              {ctxClip.disabled ? <Eye className="w-3.5 h-3.5 text-emerald-400" /> : <EyeOff className="w-3.5 h-3.5 text-amber-400" />}
              {ctxClip.disabled ? '恢复片段' : '禁用/跳过片段'}
            </span>
            <span className="text-[10px] text-zinc-500 font-mono">V</span>
          </button>

          <div className="my-1 border-t border-[#2A2E38]" />

          <button
            onClick={() => {
              if (totalSelectedCount > 1 && selectedClipIds.includes(ctxClip.id)) {
                deleteAllSelectedItems()
              } else {
                deleteClip(ctxClip.id)
              }
              setContextMenu(null)
            }}
            className="w-full px-3 py-1.5 hover:bg-red-500/20 text-red-300 flex items-center justify-between"
          >
            <span className="flex items-center gap-2">
              <Trash2 className="w-3.5 h-3.5" />
              {totalSelectedCount > 1 && selectedClipIds.includes(ctxClip.id)
                ? `批量删除已选 (${totalSelectedCount}项)`
                : '删除片段'}
            </span>
            <span className="text-[10px] text-red-400/70 font-mono">Del</span>
          </button>
        </div>
      )}

      {/* Unified Non-Destructive Right-Click Context Menu for Audio / Subtitle / Overlay / FX / Sticker / Adjustment / Marker */}
      {itemContextMenu && (
        <div
          style={{ left: itemContextMenu.x, top: itemContextMenu.y }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-48 bg-[#1C1E24] border border-[#323744] rounded-lg shadow-2xl py-1 text-xs text-zinc-200"
        >
          <div className="px-3 py-1 text-[10px] text-zinc-400 border-b border-[#2A2E38] truncate">
            {itemContextMenu.label}
          </div>
          {(itemContextMenu.kind === 'bgm' || itemContextMenu.kind === 'vo') && !itemContextMenu.locked && (
            <button
              onClick={() => {
                if (itemContextMenu.kind === 'bgm') splitBgmAtTime(itemContextMenu.id, playhead)
                else splitVoiceoverAtTime(itemContextMenu.id, playhead)
                setItemContextMenu(null)
              }}
              className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center gap-2"
            >
              <Scissors className="w-3.5 h-3.5 text-[#00D4DA]" />
              <span>在播放头分割</span>
            </button>
          )}
          {(itemContextMenu.kind === 'bgm' || itemContextMenu.kind === 'sub') && !itemContextMenu.locked && (
            <button
              onClick={() => {
                if (itemContextMenu.kind === 'bgm') duplicateBgmClip(itemContextMenu.id)
                else duplicateSubtitle(itemContextMenu.id)
                setItemContextMenu(null)
              }}
              className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center gap-2"
            >
              <Copy className="w-3.5 h-3.5 text-zinc-400" />
              <span>复制一份</span>
            </button>
          )}
          <button
            disabled={Boolean(itemContextMenu.locked)}
            onClick={() => {
              const { kind, id } = itemContextMenu
              if (kind === 'adj') deleteAdjustmentClip(id)
              else if (kind === 'fx') deleteEffectClip(id)
              else if (kind === 'stk') deleteStickerClip(id)
              else if (kind === 'ov') deleteTextOverlay(id)
              else if (kind === 'sub') deleteSubtitleOnly(id)
              else if (kind === 'bgm') deleteBgm(id)
              else if (kind === 'vo') deleteVoiceover(id)
              else if (kind === 'marker') deleteMarker(id)
              setItemContextMenu(null)
            }}
            className="w-full px-3 py-1.5 hover:bg-red-500/20 text-red-300 disabled:opacity-40 flex items-center justify-between"
          >
            <span className="flex items-center gap-2">
              <Trash2 className="w-3.5 h-3.5" />
              <span>{itemContextMenu.locked ? '轨道已锁定' : '删除此项'}</span>
            </span>
            <span className="text-[10px] text-red-400/70 font-mono">Del</span>
          </button>
        </div>
      )}
    </section>
  )
}
