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
  Image as ImageIcon,
  PanelsTopLeft,
  Ratio,
  Slice,
  UnfoldHorizontal,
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
import { copyItems, linkLabels, linkedDeletion, selectedRanges, selectionRefs, sliceAudio, snapCandidates, snapPlacement, type ItemKind, type ItemRef, type TimelineClipboard } from '../utils/timelineEdits'
import type { TimelineClip, WaveformData } from '../types'
import { resolveApiUrl } from '../utils/nativeBridge'
import './Timeline.css'
import {
  audioDuration,
  clipDuration,
  frameTime,
  formatFrameTime,
  timelineOffsetToSourceInfo,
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
      ctx.fillStyle = dimmed ? '#555e69' : color + '58'
      ctx.fillRect(0, Math.floor(ch / 2), drawW, 1)
      return
    }

    const pps = waveform?.points_per_sec || 20
    const startIdx = Math.max(0, Math.floor(sourceStart * pps))
    const endIdx = Math.min(arr.length, Math.ceil(sourceEnd * pps))
    const span = Math.max(1, endIdx - startIdx)

    ctx.fillStyle = dimmed ? '#717e88' : color
    const bars = Math.max(1, Math.floor(drawW / 2))

    for (let i = 0; i < bars; i++) {
      const a = startIdx + Math.floor((i / bars) * span)
      const b = Math.max(a + 1, startIdx + Math.floor(((i + 1) / bars) * span))
      let peak = 0
      for (let j = a; j < b && j < arr.length; j++) {
        peak = Math.max(peak, Math.abs(arr[j]))
      }
      const barH = Math.max(1, Math.round(Math.min(1, peak) * (ch - 2)))
      ctx.fillRect(i * 2, Math.floor((ch - barH) / 2), 1.5, barH)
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
    linkEnabled, linkOptions, toggleLinkType, selectItems, editAtTime,
    clipboard, pasteClip, cutSelectedItems, closeGapAt,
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
    clearAllSelections,
    selectAllTimelineItems,
    selectTimelineDirection,
    deleteAllSelectedItems,
    moveSelectedItemsFromSnapshot,
    moveClipAcrossTracks,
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
    toggleTrackLock,
    toggleTrackHidden,
    toggleTrackSolo,
    undo,
    redo,
    pushUndoSnapshot,
    splitAtPlayhead, splitAllTracksAtPlayhead,
    trimLeftAtPlayhead,
    trimRightAtPlayhead,
    freezeFrameAtPlayhead,
    copySelectedClip,
    copiedAttributes,
    copyClipAttributes,
    setPasteAttributesModalOpen,
    autoBeatCutClips,
    duplicateClip,
    deleteClip,
    toggleClipDisabled,
    moveV1Clip,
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
    duplicateBgmClip,
    deleteBgm,
    updateBgmVolumeKeyframe,
    moveVoiceoverClip,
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
    duplicateSequence,
    switchSequence,
    renameSequence,
    deleteSequence,
    reloadCurrentProject,
    showToast,
  } = useEditorStore()

  const scrollRef = useRef<HTMLDivElement>(null)
  const sequenceStrip = useRef<HTMLDivElement>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const recChunksRef = useRef<Blob[]>([])
  const recStartTlRef = useRef<number>(0)

  const didDragRef = useRef<boolean>(false)
  const [blankMenu, setBlankMenu] = useState<{ x: number; y: number; at: number; track: string } | null>(null)
  const [copyDrag, setCopyDrag] = useState<{
    x: number; y: number; data: TimelineClipboard; duration: number; points: number[]
  } | null>(null)
  const [copyGuide, setCopyGuide] = useState<{ time: number; top: number; height: number } | null>(null)
  const [linkMenu, setLinkMenu] = useState<{ x: number; y: number } | null>(null)
  const [scrubbing, setScrubbing] = useState(false)
  const [razorHoverX, setRazorHoverX] = useState<number | null>(null)
  const [snapGuideX, setSnapGuideX] = useState<number | null>(null)
  const [dropTrackHighlight, setDropTrackHighlight] = useState<string | null>(null)
  const [showAddTrackMenu, setShowAddTrackMenu] = useState<{ left: number; top: number } | null>(null)
  const historyAnchor = useRef<HTMLButtonElement>(null)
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
  const [scrollWindow, setScrollWindow] = useState<{ left: number; width: number }>({ left: 0, width: 1200 })
  const additiveSelection = useRef<ItemRef[]>([])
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
  const linkedItems = useMemo(() => {
    const state = useEditorStore.getState()
    return project && linkEnabled && (selectedClipIds.length || selectedClipId)
      ? linkedDeletion(project, selectionRefs(state), trackLocks, linkOptions) : []
  }, [project, linkEnabled, linkOptions, trackLocks, selectedClipId, selectedClipIds, selectedBgmIds, selectedVoiceoverIds,
      selectedSubtitleIds, selectedOverlayIds, selectedEffectIds, selectedAdjustmentIds, selectedStickerIds])
  const linkedIds = useMemo(() => new Set(linkedItems.map(i => i.kind + ':' + i.id)), [linkedItems])
  const mappedSubs = useMemo(() => (project ? mapSubtitlesToTimeline(project) : []), [project])

  // Freeze references for a gesture. Rebuilding candidates on every mousemove used
  // to catch the dragged item's own edges and start another undo step on every pixel.
  const dragging = Boolean(copyDrag || trimState || videoClipDrag || groupDragState || bgmDragState || voDragState ||
    subTrimState || adjDragState || ovDragState || efDragState || stkDragState || fadeDrag || kfDrag || akfDrag || marquee)
  const snapPoints = useMemo(() => {
    const state = useEditorStore.getState()
    return state.project && dragging ? snapCandidates(state.project, state.playhead, selectionRefs(state)) : []
  }, [dragging])

  useEffect(() => {
    const strip = sequenceStrip.current
    const tab = strip?.querySelector<HTMLElement>('[aria-current]')
    if (!strip || !tab) return
    const bounds = strip.getBoundingClientRect()
    const active = tab.getBoundingClientRect()
    if (active.right > bounds.right) strip.scrollLeft += active.right - bounds.right
    else if (active.left < bounds.left) strip.scrollLeft -= bounds.left - active.left
  }, [project?.id, project?.active_sequence_id, project?.sequences?.length])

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
    if (!blankMenu && !linkMenu && !contextMenu && !itemContextMenu && !transitionPopover && !showAddTrackMenu && !toolMenuPos && !historyPanelOpen) return
    const close = () => {
      setContextMenu(null)
      setItemContextMenu(null)
      setTransitionPopover(null)
      setShowAddTrackMenu(null)
      setHistoryPanelOpen(false)
      setToolMenuPos(null)
      setLinkMenu(null)
      setBlankMenu(null)
    }
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [blankMenu, linkMenu, contextMenu, itemContextMenu, transitionPopover, showAddTrackMenu, toolMenuPos, historyPanelOpen, setHistoryPanelOpen])

  useEffect(() => {
    if (!copyDrag) return
    let target: { time: number; track: string } | undefined
    const clear = () => {
      setCopyGuide(null)
      setCopyDrag(null)
      setSnapGuideX(null)
      requestAnimationFrame(() => { didDragRef.current = false })
    }
    const onMove = (e: MouseEvent) => {
      const canvas = scrollRef.current
      const lane = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-track-key]')
      const track = lane?.dataset.trackKey
      const state = useEditorStore.getState()
      const dx = e.clientX - copyDrag.x
      if (!lane || !canvas?.contains(lane) || !track || !state.project || state.trackLocks[track] ||
          Math.hypot(dx, e.clientY - copyDrag.y) < 4 ||
          (copyDrag.data.tracks.length === 1 && copyDrag.data.tracks[0] !== track &&
            (!/^[VAT]\d+$/.test(track) || track[0] !== copyDrag.data.tracks[0][0]))) {
        target = undefined
        setCopyGuide(null)
        setSnapGuideX(null)
        return
      }
      const snap = snapPlacement(copyDrag.data.origin + dx / pxPerSec, copyDrag.duration,
        copyDrag.points, pxPerSec, state.project.fps)
      const bounds = lane.getBoundingClientRect()
      setCopyGuide({ time: snap.time, top: bounds.top - canvas.getBoundingClientRect().top, height: bounds.height })
      setSnapGuideX(snap.snappedTo !== null ? snap.snappedTo * pxPerSec : null)
      target = { track, time: snap.time }
      didDragRef.current = true
    }
    const onUp = () => {
      if (target) pasteClip(target.time, copyDrag.data, target.track)
      clear()
    }
    const cancel = (e: KeyboardEvent) => { if (e.key === 'Escape') clear() }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('keydown', cancel)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('keydown', cancel)
    }
  }, [copyDrag, pxPerSec, pasteClip])

  useEffect(() => {
    if (!trimState) return
    const state = useEditorStore.getState()
    const base = state.project
    const clip = base?.clips.find(c => c.id === trimState.clipId)
    if (!base || !clip || clip.is_compound) return
    const length = clipDuration(clip)
    const min = 1 / (base.fps || 30)
    const left = trimState.edge === 'left'
    const magnetic = clip.track === 'V1' && state.magnetEnabled
    let started = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - trimState.startX
      if (!started && Math.abs(dx) < 2) return
      const raw = clip.timeline_start + (left ? 0 : length) + dx / pxPerSec
      const snap = snapPlacement(raw, 0, snapEnabled ? snapPoints : [], pxPerSec, base.fps)
      setSnapGuideX(snap.snappedTo === null ? null : snap.snappedTo * pxPerSec)
      const local = snap.time - clip.timeline_start
      // The magnetic first shot can be extended left even though the ruler starts at zero.
      const offset = left ? Math.min(length - min, magnetic && raw < 0 ? raw - clip.timeline_start : local) : Math.max(min, local)
      const info = timelineOffsetToSourceInfo(clip, offset)
      const src = offset < 0 ? clip.source_start + offset * info.instantSpeed
        : offset > length ? clip.source_end + (offset - length) * info.instantSpeed
        : clip.source_start + info.sourceOffset
      if (!started) { pushUndoSnapshot(); started = true }
      trimClip(clip.id, left ? src : clip.source_start, left ? clip.source_end : src, true, clip, base)
      const changed = useEditorStore.getState().project?.clips.find(c => c.id === clip.id)
      if (changed) setPlayhead(changed.timeline_start + (left ? 0 : Math.max(0, clipDuration(changed) - min)))
    }
    const onUp = () => { setTrimState(null); setSnapGuideX(null) }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [trimState, pxPerSec, snapEnabled, snapPoints, trimClip, setPlayhead, pushUndoSnapshot])

  // 2. Unified Video Clip Drag: V1 ↔ V2..V8 bidirectional cross-track + magnetic V1 reorder + free V1 placement!
  useEffect(() => {
    if (!videoClipDrag) return
    const proj = useEditorStore.getState().project
    if (!proj) return
    const original = proj.clips.find(c => c.id === videoClipDrag.clipId)
    if (!original) return
    let snappedUndo = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - videoClipDrag.startX
      const dy = e.clientY - videoClipDrag.startY
      if (!snappedUndo && Math.abs(dx) < 3 && Math.abs(dy) < 6) return
      const st = useEditorStore.getState()
      const curClip = st.project?.clips.find(c => c.id === original.id)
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

      if (st.trackLocks[targetTrack]) return
      setDropTrackHighlight(targetTrack !== curClip.track ? targetTrack : null)

      const rawStart = Math.max(0, videoClipDrag.origTlStart + dx / pxPerSec)
      const snap = snapPlacement(rawStart, videoClipDrag.clipDur,
        snapEnabled && !(targetTrack === 'V1' && st.magnetEnabled) ? videoClipDrag.snapCandidates : [], pxPerSec, proj.fps)
      const finalStart = snap.time
      setSnapGuideX(snap.snappedTo === null ? null : snap.snappedTo * pxPerSec)

      const cursorTime = container ? Math.max(0, e.clientX - container.getBoundingClientRect().left + container.scrollLeft) / pxPerSec : finalStart
      if (targetTrack === curClip.track) {
        if (targetTrack === 'V1' && st.magnetEnabled) {
          const main = proj.clips.filter(c => c.track === 'V1' && c.id !== original.id)
          const targetIdx = main.filter(c => cursorTime > c.timeline_start + (c.disabled ? 0 : clipDuration(c) / 2)).length
          const currentIdx = st.project!.clips.filter(c => c.track === 'V1').findIndex(c => c.id === original.id)
          if (targetIdx === currentIdx) return
        } else if (Math.abs(finalStart - curClip.timeline_start) < 0.0001) return
      }
      if (!snappedUndo) {
        pushUndoSnapshot()
        snappedUndo = true
        didDragRef.current = true
      }
      moveClipAcrossTracks(original.id, targetTrack, finalStart, true, proj, cursorTime)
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
  }, [videoClipDrag, pxPerSec, snapEnabled, moveClipAcrossTracks, pushUndoSnapshot])

  // Music and narration have the same source/time mapping, including at non-unit speed.
  useEffect(() => {
    const drag = bgmDragState ?? voDragState
    if (!drag) return
    const base = useEditorStore.getState().project
    const item = bgmDragState ? base?.bgm_clips.find(b => b.id === bgmDragState.bgmId)
      : base?.voiceover_clips?.find(v => v.id === voDragState?.voId)
    if (!base || !item) return
    const duration = audioDuration(item)
    const frame = 1 / (base.fps || 30)
    const speed = item.speed || 1
    let started = false
    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - drag.startX
      if (!started && Math.abs(dx) < 3 && Math.abs(e.clientY - drag.startY) < 6) return
      const raw = item.timeline_start + dx / pxPerSec + (drag.mode === 'right' ? duration : 0)
      const snap = snapPlacement(raw, drag.mode === 'move' ? duration : 0, snapEnabled ? snapPoints : [], pxPerSec, base.fps)
      const st = useEditorStore.getState()
      const lane = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-track-key]')?.dataset.trackKey
      const index = lane && /^A[1-8]$/.test(lane) ? Number(lane.slice(1)) - 1 : drag.origTrackIdx
      if (drag.mode === 'move' && st.trackLocks['A' + (index + 1)]) return
      if (!started) { pushUndoSnapshot(); started = true }
      setSnapGuideX(snap.snappedTo === null ? null : snap.snappedTo * pxPerSec)
      if (drag.mode === 'move') {
        if (bgmDragState) moveBgmClip(item.id, snap.time, index, true)
        else moveVoiceoverClip(item.id, snap.time, index, true)
      } else {
        const local = snap.time - item.timeline_start
        const from = drag.mode === 'left' ? Math.max(-(item.source_start ?? 0) / speed, Math.min(duration - frame, local)) : 0
        const to = drag.mode === 'right' ? Math.min((item.duration - (item.source_start ?? 0)) / speed, Math.max(frame, local)) : duration
        const changes = sliceAudio(item, from, to)
        if (bgmDragState) st.updateBgm(item.id, changes, true)
        else st.updateVoiceover(item.id, changes, true)
      }
    }
    const onUp = () => { setBgmDragState(null); setVoDragState(null); setSnapGuideX(null) }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [bgmDragState, voDragState, pxPerSec, snapEnabled, snapPoints, moveBgmClip, moveVoiceoverClip, pushUndoSnapshot])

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
        const snapped = snapPlacement(raw, adjDragState.origDur, snapEnabled ? snapPoints : [], pxPerSec, useEditorStore.getState().project?.fps ?? 30)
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
        const dur = subTrimState.origEnd - subTrimState.origStart
        const rawStart = Math.max(0, subTrimState.origStart + dt)
        if (useEditorStore.getState().trackLocks['T' + (nextTrack + 1)]) return
        const snap = snapPlacement(rawStart, dur, snapEnabled ? snapPoints : [], pxPerSec, useEditorStore.getState().project?.fps ?? 30)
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
        const snap = snapPlacement(raw, ovDragState.origDur, snapEnabled ? snapPoints : [], pxPerSec, useEditorStore.getState().project?.fps ?? 30)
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
        const s = snapPlacement(raw, efDragState.origDur, snapEnabled ? snapPoints : [], pxPerSec, useEditorStore.getState().project?.fps ?? 30)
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
        const s = snapPlacement(raw, stkDragState.origDur, snapEnabled ? snapPoints : [], pxPerSec, useEditorStore.getState().project?.fps ?? 30)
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
      const el = scrollRef.current
      if (!el || Math.hypot(m.curX - m.startX, m.curY - m.startY) < 4) return
      didDragRef.current = true
      requestAnimationFrame(() => { didDragRef.current = false })
      const { left, top } = el.getBoundingClientRect()
      const hits = [...additiveSelection.current]
      for (const node of el.querySelectorAll<HTMLElement>('[data-item-kind]')) {
        const track = node.closest<HTMLElement>('[data-track-key]')?.dataset.trackKey
        if (!track || st.trackLocks[track] || node.dataset.disabled === 'true') continue
        const bounds = node.getBoundingClientRect()
        if (bounds.left - left + el.scrollLeft > Math.max(m.startX, m.curX) ||
            bounds.right - left + el.scrollLeft < Math.min(m.startX, m.curX) ||
            bounds.top - top > Math.max(m.startY, m.curY) || bounds.bottom - top < Math.min(m.startY, m.curY)) continue
        hits.push({ kind: node.dataset.itemKind as ItemKind, id: node.dataset.itemId! })
      }
      st.selectItems(hits)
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

  const v1All = project.clips.filter((c) => c.track === 'V1').sort((a, b) => a.timeline_start - b.timeline_start)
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
  for (const clip of v1Visible) {
    const w = clip.disabled ? 20 : Math.max(2, clipDuration(clip) * pxPerSec)
    v1Layout.push({ clip, x: clip.timeline_start * pxPerSec, w })
  }

  const maxSubEnd = mappedSubs.reduce((m, s) => Math.max(m, s.end), 0)
  const maxOvEnd = textOverlays.reduce((m, o) => Math.max(m, o.timeline_start + o.duration), 0)
  const maxAdjEnd = adjustmentClips.reduce((m, a) => Math.max(m, a.timeline_start + a.duration), 0)
  const maxEfEnd = effectClips.reduce((m, e) => Math.max(m, e.timeline_start + e.duration), 0)
  const maxStkEnd = stickerClips.reduce((m, s) => Math.max(m, s.timeline_start + s.duration), 0)

  const timelineWidth = Math.max(
    960,
    Math.max(totalDur, maxSubEnd, maxOvEnd, maxAdjEnd, maxEfEnd, maxStkEnd) * pxPerSec + 280,
  )
  const tickStep = pxPerSec >= 90 ? 1 : pxPerSec >= 35 ? 2 : pxPerSec >= 18 ? 5 : 10
  const maxTickSec = Math.ceil(Math.max(timelineWidth, scrollWindow.width) / pxPerSec)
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
  const clientXToTime = (clientX: number) => frameTime(clientXToPx(clientX) / pxPerSec, project.fps)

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
    if (e.button !== 0) return
    setSkimmerTime(null)
    useEditorStore.getState().setPreviewMode('timeline')
    setScrubbing(true)
    setPlayhead(clientXToTime(e.clientX))
  }

  const handleTrackMouseMove = (e: React.MouseEvent) => {
    const x = clientXToPx(e.clientX)
    if (toolMode === 'razor' || toolMode === 'select_forward' || toolMode === 'select_backward') setRazorHoverX(x)
    else if (razorHoverX !== null) setRazorHoverX(null)
    if (scrubbing) {
      setPlayhead(clientXToTime(e.clientX))
    } else if (!dragging && !isPlaying && skimmerEnabled && toolMode === 'select') {
      setSkimmerTime(x / pxPerSec <= totalDur ? clientXToTime(e.clientX) : null)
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
    const x = Math.min(e.clientX, window.innerWidth - 220)
    const y = Math.max(12, Math.min(e.clientY - 12, window.innerHeight - 190))
    setItemContextMenu({ x, y, kind, id, label, locked })
  }

  const handleDropAssetOnTrack = (e: React.DragEvent, track: string) => {
    e.preventDefault()
    e.stopPropagation()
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
    addAssetToTimeline(assetId, track, undefined, undefined, clientXToTime(e.clientX))
  }

  const openClipContextMenu = (e: React.MouseEvent, clipId: string) => {
    e.preventDefault()
    e.stopPropagation()
    setTransitionPopover(null)
    if (!selectedClipIds.includes(clipId)) {
      selectClip(clipId)
    }
    const menuW = 242
    const menuH = 630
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

  const buildClipSnapCandidates = (id: string) => snapCandidates(project, playhead, [{ kind: 'clip', id }])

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
      hasV1Clip: false, base: proj,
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
    if (snapshot.hasV1Clip && !st.magnetEnabled) {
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

    const snapCands = snapCandidates(proj, st.playhead, selectionRefs(st))
    setGroupDragState({
      startX,
      anchorOrigStart,
      minDelta,
      maxDelta,
      snapshot,
      snapCandidates: snapCands,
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
  const targetClip = totalSelectedCount ? selectedClip : activePlayheadV1Clip
  const toolbarTargetClip = targetClip && !trackLocks[targetClip.track] ? targetClip : null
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
      className="tl-stage h-full min-h-0 flex flex-col select-none relative"
      onMouseUp={() => setScrubbing(false)}
      onMouseLeave={() => {
        setScrubbing(false)
        setRazorHoverX(null)
        setSkimmerTime(null)
      }}
    >
      <div className="tl-sequence-bar">
        <div
          ref={sequenceStrip}
          className="tl-tabs"
          aria-label="时间线序列"
          onWheel={e => {
            if (!e.shiftKey && !e.ctrlKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
              e.currentTarget.scrollLeft += e.deltaY
            }
          }}
        >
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
              className="group tl-tab"
              aria-current={isAct ? 'page' : undefined}
              title="单击切换时间线，双击重命名"
            >
              <PanelsTopLeft size={15} />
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
                  className="tl-tab-input"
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
                  className="tl-tab-close"
                  title="关闭此时间线"
                >
                  <X size={13} />
                </button>
              )}
            </div>
          )
        })}
        </div>
        <button
          onClick={() => createSequence()}
          className="tl-tab-action"
          title="新建独立时间线"
        >
          <Plus size={15} />
          <span>新建</span>
        </button>
        <button
          onClick={() => duplicateSequence(activeSeqId, project.aspect_ratio === '9:16' ? '16:9' : '9:16')}
          className="tl-tab-action"
          title="复制为独立版本，分别保存画幅、字幕位置、音量和轨道开关"
        >
          <Ratio size={15} />
          <span>{project.aspect_ratio === '9:16' ? '另建横屏版' : '另建竖屏版'}</span>
        </button>
        <div className="tl-context">
          {totalSelectedCount > 1 && (
            <div className="tl-count">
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
              className="tl-compound"
              title="将已框选/多选的多个片段合并为复合片段"
            >
              <FolderArchive className="w-3 h-3" />
              <span>复合片段</span>
            </button>
          )}

          {selectedClip && (
            <>
              <button onClick={() => toggleClipDisabled(selectedClip.id)} className="p-1.5 rounded hover:bg-[#262A33] text-zinc-300" title="禁用/恢复 (V)">
                {selectedClip.disabled ? <Eye size={15} /> : <EyeOff size={15} />}
              </button>
              <button onClick={() => duplicateClip(selectedClip.id)} className="p-1.5 rounded hover:bg-[#262A33] text-zinc-300" title="克隆 (Ctrl+D)">
                <Copy className="w-3.5 h-3.5" />
              </button>
              {selectedClip.track === 'V1' && (
                <div className="tl-move">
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
          {disabledCount > 0 && (
            <button
              onClick={() => setShowDisabledClips(!showDisabledClips)}
              aria-pressed={showDisabledClips}
              title="显示或隐藏已禁用片段"
            >
              {showDisabledClips ? `隐藏已剪(${disabledCount})` : `已剪(${disabledCount})`}
            </button>
          )}
          <i className="tl-divider" />
          <div className="relative">
            <button
              onClick={(e) => {
                e.stopPropagation()
                setToolMenuPos(null)
                setShowAddTrackMenu(null)
                setHistoryPanelOpen(!historyPanelOpen)
              }}
              ref={historyAnchor}
              aria-expanded={historyPanelOpen}
              title={`可视历史记录面板 (${past.length} 步可回溯)`}
            >
              <History className="w-3 h-3" />
              <span>历史</span>
              {past.length > 0 && <span className="text-[11px] font-mono text-zinc-400">{past.length}</span>}
            </button>
            {historyPanelOpen && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="fixed z-50 w-64 max-h-64 overflow-y-auto bg-[#1B1D24] border border-[#323746] rounded-lg shadow-2xl p-2 text-xs space-y-1"
                style={{ right: 12, top: Math.max(6, Math.min(window.innerHeight - 256,
                  (historyAnchor.current?.getBoundingClientRect().bottom ?? 0) + 6)) }}
              >
                <div className="flex items-center justify-between pb-1 border-b border-[#2A2F3D]">
                  <span className="font-semibold text-zinc-100 text-[11px]">编辑历史</span>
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
        </div>
      </div>

      <div className="tl-toolbar" role="toolbar" aria-label="时间线工具">
        <div className="tl-tools">
          {/* + Add Track Menu (V / A / T / Adjustment) */}
          <div className="relative">
            <button
              onClick={(e) => {
                e.stopPropagation()
                const rect = e.currentTarget.getBoundingClientRect()
                setToolMenuPos(null)
                setHistoryPanelOpen(false)
                setShowAddTrackMenu(prev => prev ? null : {
                  left: rect.left, top: Math.max(6, rect.top > 185 ? rect.top - 177 : rect.bottom + 6),
                })
              }}
              className="tl-add-track"
              aria-expanded={!!showAddTrackMenu}
              title="新增视频轨 / 音频轨 / 字幕轨 / 调节层"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>加轨道</span>
            </button>
            {showAddTrackMenu && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="fixed z-50 mt-1 w-44 bg-[#1C1F27] border border-[#323846] rounded-lg shadow-2xl py-1 text-xs text-zinc-200"
                style={showAddTrackMenu}
              >
                <button
                  onClick={() => {
                    addVideoTrack()
                    setShowAddTrackMenu(null)
                  }}
                  className="w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between text-violet-300"
                >
                  <span className="flex items-center gap-2"><Film className="w-3.5 h-3.5" />新增视频轨</span>
                  <span className="text-[10px] font-mono text-zinc-400">V{videoTrackCount + 1}</span>
                </button>
                <button
                  onClick={() => {
                    addAudioTrack()
                    setShowAddTrackMenu(null)
                  }}
                  className="w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between text-sky-300"
                >
                  <span className="flex items-center gap-2"><Music className="w-3.5 h-3.5" />新增音频轨</span>
                  <span className="text-[10px] font-mono text-zinc-400">A{audioTrackCount + 1}</span>
                </button>
                <button
                  onClick={() => {
                    addSubtitleTrack()
                    setShowAddTrackMenu(null)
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
                    setShowAddTrackMenu(null)
                  }}
                  className="w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between text-yellow-300"
                >
                  <span className="flex items-center gap-2"><SlidersHorizontal className="w-3.5 h-3.5" />添加调节层</span>
                  <span className="text-[10px] text-zinc-400">全局调色</span>
                </button>
                <button
                  onClick={() => {
                    addEffectClip('cinema_bars')
                    setShowAddTrackMenu(null)
                  }}
                  className="w-full px-3 py-1.5 hover:bg-[#272B36] flex items-center justify-between text-indigo-300"
                >
                  <span className="flex items-center gap-2"><Wand2 className="w-3.5 h-3.5" />添加画面特效</span>
                  <span className="text-[10px] text-zinc-400">特效轨</span>
                </button>
              </div>
            )}
          </div>

          <i className="tl-divider" />
          <div className="tl-tools tl-tool-modes">
            <button
              onClick={() => setToolMode('select')}
              aria-pressed={toolMode !== 'razor'}
              title={toolMode === 'select_forward' ? '向右全选 (Shift+A)，单击返回选择'
                : toolMode === 'select_backward' ? '向左全选 (Alt+A)，单击返回选择' : '选择工具 (A)'}
            >
              {toolMode === 'select_forward' ? (
                <ArrowRightFromLine className="w-3 h-3" />
              ) : toolMode === 'select_backward' ? (
                <ArrowLeftFromLine className="w-3 h-3" />
              ) : (
                <MousePointer2 className="w-3 h-3" />
              )}
              <span className="tl-label">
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
                setHistoryPanelOpen(false)
                setShowAddTrackMenu(null)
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
              aria-expanded={!!toolMenuPos}
              className="tl-modes-menu"
              title="切换选择工具"
            >
              <ChevronDown className="w-3 h-3" />
            </button>
            <button
              onClick={() => setToolMode('razor')}
              aria-pressed={toolMode === 'razor'}
              title="剃刀分割工具 (B)"
            >
              <Slice size={16} />
              <span className="tl-label">剃刀</span>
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
                <span className="flex items-center gap-2"><Slice className="w-3.5 h-3.5" />剃刀分割工具</span>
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
                <span className="flex items-center gap-2"><ArrowRightFromLine className="w-3.5 h-3.5 text-[#00D4DA]" />向右全选</span>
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

          <i className="tl-divider" />

          <button onClick={splitAtPlayhead} className="tl-split" title="分割选中片段 (Ctrl+B) · 批量分割 (Ctrl+Shift+B)">
            <Scissors className="w-3.5 h-3.5 text-[#00D4DA]" />
            <span>分割</span>
          </button>

          <button onClick={splitAllTracksAtPlayhead} title="批量分割所有未锁定轨道 (Ctrl+Shift+B)" aria-label="批量分割">
            <Layers size={14} /><span className="tl-label">批量分割</span>
          </button>
          <button onClick={trimLeftAtPlayhead} className="p-1.5 rounded hover:bg-[#262A33] text-zinc-300 hover:text-[#00D4DA]" title="向左删 (Q)">
            <ArrowLeftToLine className="w-3.5 h-3.5" />
          </button>
          <button onClick={trimRightAtPlayhead} className="p-1.5 rounded hover:bg-[#262A33] text-zinc-300 hover:text-[#00D4DA]" title="向右删 (W)">
            <ArrowRightToLine className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={deleteAllSelectedItems}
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
            className="tl-delete"
            title={`删除已选 ${totalSelectedCount} 项，联动删除 ${linkedItems.length} 项 (Del)`}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>

          <i className="tl-divider" />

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
            aria-pressed={!!toolbarTargetClip?.transform.flip_horizontal}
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
            aria-pressed={!!toolbarTargetClip && Math.abs(toolbarTargetClip.transform.rotation || 0) > 0.5}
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
            aria-pressed={!!toolbarTargetClip && (toolbarTargetAsset?.media_type === 'image' || toolbarHasCrop)}
            title="画面裁剪、构图及拉直"
          >
            <Crop className="w-3.5 h-3.5" />
          </button>

          <i className="tl-divider" />

          {/* Quick Add Subtitle / Adjustment / Voiceover */}
          <button
            onClick={() => addStandaloneSubtitle()}
            title="在播放头处添加字幕 (T)"
          >
            <Subtitles size={16} />
            <span className="tl-main-label">加字幕</span>
          </button>

          <button
            onClick={() => addAdjustmentClip()}
            title="添加调节层"
          >
            <SlidersHorizontal className="w-3 h-3" />
            <span className="tl-label">调节层</span>
          </button>

          <button
            onClick={() => handleToggleVoiceover()}
            data-recording={recState}
            title="录制旁白"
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
                <span className="tl-main-label">录旁白</span>
              </>
            )}
          </button>

          <button onClick={() => addMarkerAtPlayhead()} className="p-1.5 rounded hover:bg-[#262A33] text-amber-300/90" title="添加踩点标记 (M)">
            <Bookmark className="w-3.5 h-3.5" />
          </button>

          <button onClick={() => removeAllSilences(0.15)} title="一键清理静音">
            <Sparkles className="w-3 h-3" />
            <span className="tl-label">去静音</span>
          </button>

        </div>

        <div className="tl-tools tl-view">
          <button
            onClick={toggleShowV1Stems}
            aria-pressed={showV1Stems}
            title="显示主轨人声与背景音波形"
          >
            <AudioWaveform className="w-3 h-3" />
            <span className="tl-label">分离轨</span>
          </button>
          <button
            onClick={toggleMagnet}
            aria-pressed={magnetEnabled}
            title="主轨磁吸 (P)"
          >
            <Magnet className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={toggleLink}
            aria-pressed={linkEnabled}
            title="联动 (反引号) · 移动主轨时跟随，删除时带走完整落在镜头内的联动项"
          >
            <Link2 className="w-3 h-3" />
            <span className="tl-label">联动</span>
          </button>
          <button className="tl-modes-menu" aria-label="联动设置" title="联动设置" aria-expanded={!!linkMenu}
            onClick={e => {
              e.stopPropagation()
              const box = e.currentTarget.getBoundingClientRect()
              setLinkMenu(linkMenu ? null : { x: Math.max(8, box.right - 202), y: Math.max(8, box.top - 344) })
            }}><ChevronDown size={13} /></button>
          {linkMenu && <div className="fixed tl-link-options" style={{ left: linkMenu.x, top: linkMenu.y }} onClick={e => e.stopPropagation()}>
            <strong>联动设置</strong>
            <p>勾选的素材跟随主轨移动。删除主轨片段时，完整落在该片段内的联动项也会删除。</p>
            {(Object.keys(linkLabels) as Array<keyof typeof linkLabels>).map(k => <label key={k}>
              <input type="checkbox" checked={linkOptions[k] !== false} onChange={() => toggleLinkType(k)} />
              {linkLabels[k]}
            </label>)}
          </div>}
          <button
            onClick={toggleSkimmer}
            aria-pressed={skimmerEnabled}
            title="预览轴 (S) · 悬停预览并定位剪切点"
          >
            <ScanLine className="w-3 h-3" />
            <span className="tl-label">预览轴</span>
          </button>
          <button
            onClick={toggleSnap}
            aria-pressed={snapEnabled}
            title="拖动时自动吸附 (N)"
          >
            <UnfoldHorizontal size={16} />
            <span className="tl-main-label">吸附</span>
          </button>
          <i className="tl-divider" />
          <button onClick={() => fitTimelineToWidth(scrollRef.current?.clientWidth || 960)} className="p-1 rounded hover:bg-[#262A33] hover:text-white" title="适配全片 (Shift+Z)">
            <Maximize className="w-3.5 h-3.5" />
          </button>
          <button onClick={() => zoomAnchoredAt(pxPerSec * 0.78, playhead)} className="p-1 rounded hover:bg-[#262A33] hover:text-white" title="缩小">
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <input type="range" min={8} max={200} value={pxPerSec} onChange={(e) => zoomAnchoredAt(parseFloat(e.target.value), playhead)} className="tl-zoom" aria-label="时间线缩放" />
          <button onClick={() => zoomAnchoredAt(pxPerSec * 1.25, playhead)} className="p-1 rounded hover:bg-[#262A33] hover:text-white" title="放大">
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div
        className="tl-workspace"
        onScroll={e => {
          // The canvas owns horizontal scrolling. Keep the ruler pinned when
          // its parent scrolls vertically without changing any track coordinates.
          e.currentTarget.style.setProperty('--tl-scroll-y', e.currentTarget.scrollTop + 'px')
        }}
      >
        <div className="tl-headers">
          <div className="tl-clock" title={`${videoTrackCount} 条视频轨 · ${audioTrackCount} 条音频轨 · ${subTrackCount} 条字幕轨`}>
            <span>{formatFrameTime(playhead, project.fps)}</span>
            {timelineIn !== null || timelineOut !== null
              ? <button onClick={clearTimelineInOut} title="清除入点和出点">清除 I/O</button>
              : <span className="tl-total">/ {formatTimecode(totalDur)}</span>}
          </div>

          {/* Adjustment Layer Track Header (shown when adjustment clips exist) */}
          {adjustmentClips.length > 0 && (
            <div className="tl-heading tl-short">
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
            <div className="tl-heading tl-short">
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
            <div className="tl-heading tl-short">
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
          <div className="tl-heading tl-short">
            <span className="flex items-center gap-1 truncate"><Type className="w-3 h-3 shrink-0" />贴片</span>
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
            const isMuted = trackMuted.T || trackMuted[`T${ti + 1}`]
            const lockKey = `T${ti + 1}`
            return (
              <div
                key={`sub_hdr_${ti}`}
                className="tl-heading tl-short"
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
                  <button onClick={() => toggleTrackMute(lockKey)} className="p-0.5 text-zinc-400 hover:text-white" title={`隐藏/显示 ${lockKey}（影响预览、成片和默认 SRT）`}>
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
                className="tl-heading tl-video"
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
          <div className="tl-heading tl-primary">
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
              <div className="tl-heading tl-stem">
                <span className="flex items-center gap-1 truncate"><AudioWaveform className="w-3 h-3" />主轨人声</span>
                <button onClick={() => toggleTrackMute('A1')} title="静音主轨人声" className="text-zinc-400 hover:text-white p-0.5">
                  {trackMuted.A1 ? <VolumeX className="w-3 h-3 text-red-400" /> : <Volume2 className="w-3 h-3" />}
                </button>
              </div>
              <div className="tl-heading tl-stem">
                <span className="flex items-center gap-1 truncate"><AudioWaveform className="w-3 h-3" />主轨背景</span>
                <button onClick={() => toggleTrackMute('A2')} title="静音主轨背景音" className="text-zinc-400 hover:text-white p-0.5">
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
                className="tl-heading tl-audio"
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
          onContextMenuCapture={e => {
            setSkimmerTime(null)
            setBlankMenu(null)
            const lane = (e.target as Element).closest<HTMLElement>('[data-track-key]')
            if (lane && trackLocks[lane.dataset.trackKey!]) {
              e.preventDefault()
              e.stopPropagation()
              showToast('轨道已锁定', 'info')
            } else if (lane && e.target === lane) {
              e.preventDefault()
              setContextMenu(null)
              setItemContextMenu(null)
              setBlankMenu({ x: Math.min(e.clientX, window.innerWidth - 190), y: Math.min(e.clientY, window.innerHeight - 128),
                at: clientXToTime(e.clientX), track: lane.dataset.trackKey! })
            }
          }}
          onMouseDownCapture={e => {
            if (e.button !== 0) return
            const state = useEditorStore.getState()
            state.setPreviewMode('timeline')
            state.setSkimmerTime(null)
            const target = e.target as Element
            const lane = target.closest<HTMLElement>('[data-track-key]')
            const node = target.closest<HTMLElement>('[data-item-kind]')
            if (lane && trackLocks[lane.dataset.trackKey!] && (node || lane.classList.contains('tl-stem'))) {
              e.stopPropagation()
              return
            }
            if (!node) return
            const ref = { kind: node.dataset.itemKind as ItemKind, id: node.dataset.itemId! }
            if (toolMode === 'razor') {
              e.stopPropagation()
              editAtTime('split', ref, clientXToTime(e.clientX))
            } else if (toolMode === 'select' && e.altKey) {
              e.preventDefault()
              e.stopPropagation()
              if (!selectionRefs(state).some(r => r.kind === ref.kind && r.id === ref.id)) selectItems([ref])
              const ranges = selectedRanges(project, useEditorStore.getState()).filter(r => !trackLocks[r.track])
              const data = copyItems(project, ranges)
              if (data) setCopyDrag({
                x: e.clientX, y: e.clientY, data, duration: Math.max(...ranges.map(r => r.end)) - data.origin,
                points: snapEnabled ? snapCandidates(project, playhead) : [],
              })
            } else if (toolMode === 'select' && (e.shiftKey || e.ctrlKey || e.metaKey)) {
              e.stopPropagation()
              const refs = selectionRefs(state)
              const found = refs.find(r => r.kind === ref.kind && r.id === ref.id)
              selectItems(found ? refs.filter(r => r !== found) : [ref, ...refs])
            }
          }}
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
              additiveSelection.current = e.ctrlKey || e.metaKey || e.shiftKey ? selectionRefs(useEditorStore.getState()) : []
              marqueeRef.current = initM
              setMarquee(initM)
            }
          }}
          onClick={(e) => {
            if (didDragRef.current) return
            if (toolMode !== 'select') return
            if ((e.target as HTMLElement).dataset.emptyTrack === '1') {
              if (!e.shiftKey && !e.ctrlKey && !e.metaKey) selectItems([])
              setPlayhead(clientXToTime(e.clientX))
            }
          }}
          className={`tl-scroll ${
            toolMode === 'razor'
              ? 'cursor-crosshair'
              : toolMode === 'select_forward' || toolMode === 'select_backward'
                ? 'cursor-pointer'
                : ''
          }`}
        >
          <div style={{ width: timelineWidth, minWidth: '100%' }} className="tl-canvas">
            <div onMouseDown={handleRulerMouseDown} className="tl-ruler"
              style={{ backgroundSize: (tickStep * pxPerSec / 5) + 'px 5px' }}>
              {ticks.map((s) => (
                <div key={s} style={{ left: s * pxPerSec }} className="tl-tick">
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
                  <Bookmark size={14} className="text-[#edba72] fill-current" />
                </div>
              ))}
            </div>

            {/* Adjustment Layer Track Lane (调节层 — Golden Amber Bar just like Jianying's 调节 7!) */}
            {adjustmentClips.length > 0 && (
              <div data-empty-track="1" data-track-key="ADJ" className="tl-lane tl-short">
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
                        style={{ left: adj.timeline_start * pxPerSec, width: Math.max(2, adj.duration * pxPerSec) }}
                        className="tl-clip tl-subclip group cursor-grab active:cursor-grabbing"
                        data-item-kind="adj" data-item-id={adj.id}
                        data-linked={linkedIds.has('adj:' + adj.id)} data-selected={isSel}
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
              <div data-empty-track="1" data-track-key="FX" className="tl-lane tl-short">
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
                        style={{ left: ef.timeline_start * pxPerSec, width: Math.max(2, ef.duration * pxPerSec) }}
                        className="tl-clip tl-subclip group cursor-grab active:cursor-grabbing"
                        data-item-kind="fx" data-item-id={ef.id}
                        data-linked={linkedIds.has('fx:' + ef.id)} data-selected={isSel}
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
              <div data-empty-track="1" data-track-key="STK" className="tl-lane tl-short">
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
                          if (trackLocks['STK']) return
                          setStkDragState({ stkId: stk.id, mode: 'move', startX: e.clientX, origStart: stk.timeline_start, origDur: stk.duration })
                        }}
                        onContextMenu={(e) => {
                          selectSticker(stk.id)
                          openItemContextMenu(e, 'stk', stk.id, stk.name, Boolean(trackLocks['STK']))
                        }}
                        style={{ left: stk.timeline_start * pxPerSec, width: Math.max(2, stk.duration * pxPerSec) }}
                        className="tl-clip tl-subclip group cursor-grab active:cursor-grabbing"
                        data-item-kind="stk" data-item-id={stk.id}
                        data-linked={linkedIds.has('stk:' + stk.id)} data-selected={isSel}
                        title={`贴纸: ${stk.name} — 拖动平移 · 拖左右边调时长 · 预览画面可直接拖放缩放旋转`}
                      >
                        <span className="truncate flex items-center gap-1 pointer-events-none">
                          {stk.kind === 'emoji' ? <span>{stk.content}</span> : <ImageIcon size={13} />}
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
            <div data-empty-track="1" data-track-key="OV" className="tl-lane tl-short">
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
                      style={{ left: ov.timeline_start * pxPerSec, width: Math.max(2, ov.duration * pxPerSec) }}
                      className="tl-clip tl-subclip group cursor-grab active:cursor-grabbing"
                      data-item-kind="ov" data-item-id={ov.id}
                      data-linked={linkedIds.has('ov:' + ov.id)} data-selected={isOvSel}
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
              const isMuted = trackMuted.T || trackMuted[`T${ti + 1}`]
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
                  className="tl-lane tl-short"
                >
                  {!trackSubs.length && !isLocked && !isMuted && <span className="tl-hint">双击添加字幕</span>}
                  {!isMuted &&
                    trackSubs.map((sub) => {
                      const rawSub = project.subtitles.find((s) => s.id === sub.id)
                      const x = sub.start * pxPerSec
                      const w = Math.max(2, (sub.end - sub.start) * pxPerSec)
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
                          className="tl-clip tl-subclip group cursor-grab active:cursor-grabbing"
                          data-item-kind="sub" data-item-id={sub.id}
                          data-linked={linkedIds.has('sub:' + sub.id)} data-selected={isSel}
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
                  className="tl-lane tl-video"
                  data-drop={dropTrackHighlight === tr}
                >
                  {!trackClips.length && !isLocked && !isHidden &&
                    <span className="tl-hint">拖入叠加画面</span>}
                  {trackClips.map((c) => {
                    const asset = project.assets.find((a) => a.id === c.asset_id)
                    const dur = clipDuration(c)
                    const x = c.timeline_start * pxPerSec
                    const w = Math.max(2, dur * pxPerSec)
                    const isSel = selectedClipId === c.id || selectedClipIds.includes(c.id)
                    const stripUrl = asset?.filmstrip_url ? resolveApiUrl(asset.filmstrip_url) : null
                    return (
                      <div
                        key={c.id}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return
                          if (handleDirectionalMouseDown(e, c.timeline_start, c.timeline_start + dur, tr)) return
                          e.stopPropagation()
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
                        className={`tl-clip group ${
                          toolMode === 'razor'
                            ? 'cursor-crosshair'
                            : toolMode === 'select_forward' || toolMode === 'select_backward'
                              ? 'cursor-pointer'
                              : 'cursor-grab active:cursor-grabbing'
                        } ${isHidden ? 'opacity-40' : ''}`}
                        data-item-kind="clip" data-item-id={c.id}
                        data-linked={linkedIds.has('clip:' + c.id)} data-selected={isSel}
                        title={`${asset?.name || '画中画'} (${dur.toFixed(1)}s) — 左右拖平移 · 上下拖跨视频轨(可拖回 V1 主轨或拖到顶建新轨) · 拖左右边裁剪`}
                      >
                        {stripUrl && (
                          <div
                            className="tl-filmstrip"
                            style={{
                              backgroundImage: `url(${stripUrl})`,
                              backgroundSize: 'auto 100%',
                              backgroundRepeat: 'repeat-x',
                            }}
                          />
                        )}
                        {asset?.has_audio && asset.media_type !== 'image' && !c.sync_master_id && (c.overlay_audio_enabled ?? true) && (
                          <div className="tl-wave">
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
                              color="#94d5c8"
                              dimmed={isHidden}
                            />
                          </div>
                        )}
                        <div className="tl-clip-title">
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
                              c.sync_master_id || !(c.overlay_audio_enabled ?? true) ? (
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
              className="tl-lane tl-primary"
              data-drop={dropTrackHighlight === 'V1'}
            >
              {!v1Layout.length && !trackLocks.V1 && <div className="tl-empty-primary">
                <Film size={16} /> 拖入视频或图片
              </div>}
              {v1Layout.map(({ clip, x, w }, idx) => {
                const asset = project.assets.find((a) => a.id === clip.asset_id)
                const isSel = selectedClipId === clip.id || selectedClipIds.includes(clip.id)
                const isLocked = Boolean(trackLocks['V1'])
                const stripUrl = asset?.filmstrip_url ? resolveApiUrl(asset.filmstrip_url) : null
                const prev = v1Layout[idx - 1]?.clip
                const prevActive = prev && !prev.disabled && !clip.disabled && prev.timeline_start + clipDuration(prev) >= clip.timeline_start - 0.002
                const hasTrans = Boolean(clip.transition_in && clip.transition_in.type !== 'none')
                const dur = clipDuration(clip)
                const v1AudioMuted = Boolean(trackHidden['V1_AUDIO']) || (anySoloAudio && !trackSolo['V1_AUDIO'])
                return (
                  <React.Fragment key={clip.id}>
                    <div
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
                      onClick={e => {
                        e.stopPropagation()
                        if (clip.disabled && !isLocked && toolMode === 'select' && !e.ctrlKey && !e.metaKey && !e.shiftKey) selectClip(clip.id)
                      }}
                      onContextMenu={(e) => openClipContextMenu(e, clip.id)}
                      style={{ left: x, width: w }}
                      className={`tl-clip group ${
                        toolMode === 'razor'
                          ? 'cursor-crosshair'
                          : toolMode === 'select_forward' || toolMode === 'select_backward'
                            ? 'cursor-pointer'
                            : 'cursor-grab active:cursor-grabbing'
                      }`}
                      data-item-kind="clip" data-item-id={clip.id}
                      data-linked={linkedIds.has('clip:' + clip.id)} data-selected={isSel}
                      data-disabled={!!clip.disabled}
                      data-compound={!!clip.is_compound}
                      title={`${asset?.name || '主轨片段'} (${dur.toFixed(1)}s) — 左右拖排序/平移 · 向上拖可直接移至 V2~V8 画中画轨`}
                    >
                      {stripUrl && !clip.disabled && (
                        <div
                          className="tl-filmstrip"
                          style={{
                            backgroundImage: `url(${stripUrl})`,
                            backgroundSize: 'auto 100%',
                            backgroundRepeat: 'repeat-x',
                          }}
                        />
                      )}
                      <div className="tl-clip-title">
                        <div className="flex items-center gap-1 flex-1 min-w-0">
                          <span className="truncate font-medium text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                            {clip.is_compound && clip.compound_label ? clip.compound_label : asset?.name || '片段'}
                          </span>
                        </div>
                        <div className="tl-badges">
                          {asset?.source_missing && (
                            <span className="tl-offline">脱机</span>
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
                          <span className="tl-duration">{dur.toFixed(1)}s</span>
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
                        <div className="tl-wave">
                          <ClipWaveformCanvas
                            waveform={waveforms[clip.asset_id]}
                            channel="original"
                            sourceStart={clip.source_start}
                            sourceEnd={clip.source_end}
                            width={w}
                            height={17}
                            color="#9bdad4"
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
                            x: Math.min(e.clientX, window.innerWidth - 265),
                            y: Math.min(e.clientY - 190, window.innerHeight - 282),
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
                <div data-empty-track="1" data-track-key="V1" className="tl-lane tl-stem">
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
                            color="#84cebe"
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
                <div data-empty-track="1" data-track-key="V1" className="tl-lane tl-stem">
                  {v1Layout.map(({ clip, x, w }) => {
                    if (clip.disabled) return null
                    const dimmed = trackMuted.A2 || clip.audio.mode === 'vocals_only' || clip.audio.background_volume <= 0.01
                    return (
                      <div
                        key={`v1a2_${clip.id}`}
                        onClick={() => selectClip(clip.id)}
                        style={{ left: x, width: w }}
                        className={`absolute top-1 bottom-1 rounded overflow-hidden border cursor-pointer ${
                          dimmed ? 'bg-zinc-900/60 border-zinc-800' : 'bg-slate-700/40 border-slate-500/35'
                        }`}
                      >
                        <ClipWaveformCanvas
                          waveform={waveforms[clip.asset_id]}
                          channel="background"
                          sourceStart={clip.source_start}
                          sourceEnd={clip.source_end}
                          width={w}
                          height={26}
                          color="#98acc8"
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
                  className="tl-lane tl-audio"
                >
                  {!laneBgms.length && !laneVos.length && !isLocked &&
                    <span className="tl-hint">音频与旁白</span>}

                  {/* BGM / SFX / Extracted Audio Clips */}
                  {laneBgms.map((bgm) => {
                    const s0 = bgm.source_start || 0
                    const s1 = bgm.source_end > s0 ? bgm.source_end : bgm.duration
                    const spd = Math.max(0.5, bgm.speed || 1)
                    const dur = audioDuration(bgm)
                    const x = bgm.timeline_start * pxPerSec
                    const w = Math.max(2, dur * pxPerSec)
                    const isSel = selectedBgmId === bgm.id || selectedBgmIds.includes(bgm.id)
                    const isExtracted = bgm.kind === 'extracted'
                    return (
                      <div
                        key={bgm.id}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return
                          if (handleDirectionalMouseDown(e, bgm.timeline_start, bgm.timeline_start + dur, aKey)) return
                          e.stopPropagation()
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
                        className={`tl-clip group ${
                          toolMode === 'razor' ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'
                        } ${isMuted || bgm.disabled ? 'opacity-40' : ''}`}
                        data-item-kind="bgm" data-item-id={bgm.id}
                        data-linked={linkedIds.has('bgm:' + bgm.id)} data-selected={isSel}
                        data-extracted={isExtracted}
                        title={`${bgm.name} (${dur.toFixed(1)}s) — 左右拖平移 · 上下拖跨音频轨(A1..A8) · 拖左右边裁剪 · 剃刀/Ctrl+B分割`}
                      >
                        <div className="tl-audio-wave">
                          <ClipWaveformCanvas
                            waveform={waveforms[bgm.id]}
                            channel="original"
                            sourceStart={s0}
                            sourceEnd={s1}
                            width={w}
                            height={30}
                            color={isExtracted ? '#88cbc3' : '#98d4ba'}
                            dimmed={isMuted || Boolean(bgm.disabled)}
                          />
                        </div>
                        <div className="tl-audio-title">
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
                              className="absolute bottom-0.5 w-1.5 h-1.5 rounded-full bg-[#edba72] pointer-events-none z-20"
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
                    const effDur = audioDuration(vo)
                    const isSel = selectedVoiceoverId === vo.id || selectedVoiceoverIds.includes(vo.id)
                    return (
                      <div
                        key={vo.id}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return
                          if (handleDirectionalMouseDown(e, vo.timeline_start, vo.timeline_start + effDur, aKey)) return
                          e.stopPropagation()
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
                        style={{ left: vo.timeline_start * pxPerSec, width: Math.max(2, effDur * pxPerSec) }}
                        className={`tl-clip tl-narration group ${
                          toolMode === 'razor' ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'
                        } ${isMuted || vo.disabled ? 'opacity-40' : ''}`}
                        data-item-kind="vo" data-item-id={vo.id}
                        data-linked={linkedIds.has('vo:' + vo.id)} data-selected={isSel}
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
            {marquee && Math.hypot(marquee.curX - marquee.startX, marquee.curY - marquee.startY) > 4 && (
              <div
                style={{
                  left: Math.min(marquee.startX, marquee.curX),
                  top: Math.min(marquee.startY, marquee.curY),
                  width: Math.abs(marquee.curX - marquee.startX),
                  height: Math.max(1, Math.abs(marquee.curY - marquee.startY)),
                }}
                className="absolute bg-[#00D4DA]/15 border border-[#00D4DA] rounded-sm pointer-events-none z-40"
              />
            )}

            {/* Skimmer Hover Preview Hairline (预览轴) */}
            {skimmerEnabled && skimmerTime !== null && !scrubbing && !isPlaying && !dragging && (
              <div
                style={{ left: skimmerTime * pxPerSec }}
                className="absolute top-6 bottom-0 w-px border-l border-dashed border-cyan-300/75 pointer-events-none z-30"
              />
            )}

            {copyDrag && copyGuide && <div className="absolute pointer-events-none z-40 rounded border border-dashed border-[#00D4DA] bg-[#00D4DA]/20 text-xs px-1 py-0.5 text-white overflow-hidden"
              style={{ left: copyGuide.time * pxPerSec, top: copyGuide.top, height: copyGuide.height, width: copyDrag.duration * pxPerSec }}>
              复制 · {formatFrameTime(copyGuide.time, project.fps)}
            </div>}
            {/* Magnetic Snap Alignment Guide Line */}
            {snapGuideX !== null && (
              <div
                style={{ left: snapGuideX }}
                className="absolute top-0 bottom-0 w-px bg-[#edba72] pointer-events-none z-40"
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
                    {toolMode === 'select_forward' ? '向右全选' : '向左全选'}
                  </div>
                </div>
              </>
            )}

            <div
              style={{ left: playhead * pxPerSec }}
              className="tl-playhead"
            >
              <div />
            </div>
          </div>
        </div>
      </div>

      {blankMenu && <div className="fixed z-50 w-44 rounded-lg p-1 flex flex-col text-xs" style={{ left: blankMenu.x, top: blankMenu.y }}>
        <button className="text-left px-2 disabled:opacity-40" disabled={!clipboard}
          onClick={() => pasteClip(blankMenu.at, undefined, blankMenu.track)}>粘贴到此处</button>
        {blankMenu.track === 'V1' && !magnetEnabled && v1All.some(c => !c.disabled && c.timeline_start > blankMenu.at) &&
          <button className="text-left px-2" onClick={() => closeGapAt(blankMenu.at)}>删除主轨空隙</button>}
        <button className="text-left px-2" onClick={() => { setPlayhead(blankMenu.at); addMarkerAtPlayhead() }}>添加标记</button>
      </div>}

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
          style={{ left: contextMenu.x, top: contextMenu.y, maxHeight: window.innerHeight - contextMenu.y - 12 }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-[242px] overflow-y-auto rounded-lg py-1"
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

          <button onClick={() => { cutSelectedItems(); setContextMenu(null) }} className="w-full px-3 py-1.5 flex items-center justify-between">
            <span>剪切选中项</span><span>Ctrl+X</span>
          </button>
          <button disabled={!clipboard} onClick={() => { pasteClip(); setContextMenu(null) }} className="w-full px-3 py-1.5 flex items-center justify-between disabled:opacity-40">
            <span>粘贴到播放头</span><span>Ctrl+V</span>
          </button>
          <button onClick={() => { copySelectedClip(); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] flex items-center justify-between">
            <span className="flex items-center gap-2"><Copy className="w-3.5 h-3.5 text-zinc-400" />复制片段</span>
            <span className="text-[10px] text-zinc-500 font-mono">Ctrl+C</span>
          </button>
          <button onClick={() => { copyClipAttributes(ctxClip.id); setContextMenu(null) }} className="w-full px-3 py-1.5 hover:bg-[#292D38] text-cyan-200 flex items-center justify-between">
            <span className="flex items-center gap-2"><Copy size={15} />复制片段属性</span>
            <span className="text-[10px] text-zinc-500 font-mono">Ctrl+Shift+C</span>
          </button>
          <button
            disabled={!copiedAttributes}
            onClick={() => {
              setPasteAttributesModalOpen(true)
              setContextMenu(null)
            }}
            className="w-full px-3 py-1.5 hover:bg-[#292D38] disabled:opacity-40 text-cyan-200 flex items-center justify-between"
          >
            <span className="flex items-center gap-2"><Copy size={15} />选择性粘贴属性…</span>
            <span className="text-[10px] text-zinc-500 font-mono">Ctrl+Shift+V</span>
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
          {itemContextMenu.kind !== 'marker' && !itemContextMenu.locked && (
            <button
              onClick={() => {
                if (itemContextMenu.kind !== 'marker') editAtTime('split', { kind: itemContextMenu.kind, id: itemContextMenu.id }, playhead)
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
          {itemContextMenu.kind === 'bgm' &&
            ((project.bgm_clips || []).find((b) => b.id === itemContextMenu.id)?.beat_markers?.length || 0) >= 2 && (
              <button
                onClick={() => {
                  autoBeatCutClips(itemContextMenu.id, 2, 'v1')
                  setItemContextMenu(null)
                }}
                className="w-full px-3 py-1.5 hover:bg-[#292D38] text-yellow-200 flex items-center gap-2"
              >
                <Sparkles className="w-3.5 h-3.5 text-yellow-400" />
                <span>按鼓点自动卡点 (每 2 拍)</span>
              </button>
            )}
          <button
            disabled={Boolean(itemContextMenu.locked)}
            onClick={() => {
              const { kind, id } = itemContextMenu
              if (kind === 'marker') deleteMarker(id)
              else useEditorStore.getState().removeItems([{ kind, id }])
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
