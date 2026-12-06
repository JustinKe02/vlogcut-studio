import { create } from 'zustand'
import { api } from '../api/client'
import { resolveApiUrl } from '../utils/nativeBridge'
import type {
  AdjustmentClip,
  AgentActionLog,
  AgentSyncEvent,
  AspectRatio,
  AudioClipSettings,
  AudioKeyframe,
  BgmClip,
  BlendMode,
  ChromaKeySettings,
  ClipAnimation,
  ClipKeyframe,
  ColorSettings,
  CropSettings,
  EffectClip,
  EffectType,
  HighlightShot,
  HslChannel,
  LocalFontInfo,
  LutPreset,
  MaskSettings,
  ProjectState,
  ProjectSummary,
  SfxItem,
  SpeedCurvePoint,
  SpeedCurvePreset,
  StickerClip,
  SubtitleStyle,
  SystemInfo,
  TaskInfo,
  TextOverlay,
  TimelineClip,
  ToneCurvePoint,
  TransformSettings,
  TransitionSettings,
  TtsVoice,
  UserPresets,
  VlogChapter,
  VoiceoverClip,
  WaveformData,
} from '../types'
import {
  clipDuration,
  clipHasSpeedCurve,
  cutSourceIntervalOnV1,
  EFFECT_CATALOG,
  evaluateClipTransform,
  evaluateSpeedCurveAt,
  findActiveV1AtTime,
  getAudioTrackCount,
  getSubtitleTrackCount,
  getTimelineDuration,
  getVideoTrackCount,
  mapSubtitlesToTimeline,
  recomputeV1,
  restoreSourceIntervalOnV1,
  timelineOffsetToSourceInfo,
  videoTrackRank,
} from '../utils/timeline'

export type LeftTab = 'media' | 'transcript' | 'audio' | 'lut' | 'subtitle' | 'bgm' | 'effects' | 'stickers' | 'ai'
export type InspectorTab = 'video' | 'color' | 'audio' | 'subtitle'
export type ToolMode = 'select' | 'razor' | 'select_forward' | 'select_backward'
export type PreviewMode = 'timeline' | 'source'

export interface MultiTrackDragSnapshot {
  clipStarts: Record<string, number>
  bgmStarts: Record<string, number>
  voStarts: Record<string, number>
  subRanges: Record<string, { start: number; end: number }>
  overlayStarts: Record<string, number>
  adjStarts: Record<string, number>
  effectStarts: Record<string, number>
  stickerStarts: Record<string, number>
  hasV1Clip: boolean
}

const EMPTY_MULTI_SELECTION = {
  selectedClipIds: [] as string[],
  selectedBgmIds: [] as string[],
  selectedVoiceoverIds: [] as string[],
  selectedSubtitleIds: [] as string[],
  selectedOverlayIds: [] as string[],
  selectedAdjustmentIds: [] as string[],
  selectedEffectIds: [] as string[],
  selectedStickerIds: [] as string[],
}

interface EditorStore {
  systemInfo: SystemInfo | null
  projects: ProjectSummary[]
  project: ProjectState | null
  luts: LutPreset[]
  localFonts: LocalFontInfo[]
  ttsVoices: TtsVoice[]
  sfxLibrary: SfxItem[]
  userPresets: UserPresets | null
  waveforms: Record<string, WaveformData>
  tasks: TaskInfo[]
  agentLogs: AgentActionLog[]

  // UI & Jianying Pro interaction state
  leftTab: LeftTab
  inspectorTab: InspectorTab
  toolMode: ToolMode
  magnetEnabled: boolean
  linkEnabled: boolean
  skimmerEnabled: boolean
  skimmerTime: number | null
  previewMode: PreviewMode
  previewProxyMode: 'proxy' | 'original'
  sourcePreviewAssetId: string | null
  sourcePlayhead: number
  sourceIn: number
  sourceOut: number
  timelineIn: number | null
  timelineOut: number | null
  shuttleSpeed: number // -4, -2, -1, 0, 1, 2, 4, 8
  clipboardClip: TimelineClip | null

  selectedClipId: string | null
  selectedClipIds: string[]
  selectedSubtitleId: string | null
  selectedSubtitleIds: string[]
  selectedBgmId: string | null
  selectedBgmIds: string[]
  selectedVoiceoverId: string | null
  selectedVoiceoverIds: string[]
  selectedAdjustmentId: string | null
  selectedAdjustmentIds: string[]
  selectedEffectId: string | null
  selectedEffectIds: string[]
  selectedStickerId: string | null
  selectedStickerIds: string[]
  selectedOverlayId: string | null
  selectedOverlayIds: string[]
  playhead: number
  isPlaying: boolean
  pxPerSec: number
  showDisabledClips: boolean
  snapEnabled: boolean
  showV1Stems: boolean
  globalLutBypass: boolean
  audioAbBypass: boolean
  stabilizeCropPreview: number | null
  splitCompare: boolean
  splitPos: number
  previewFullscreen: boolean
  trackMuted: { V2: boolean; A1: boolean; A2: boolean; A3: boolean; T: boolean; OV: boolean; [key: string]: boolean }
  mutedSubTracks: Record<number, boolean>
  trackLocks: Record<string, boolean>
  trackHidden: Record<string, boolean>
  trackSolo: Record<string, boolean>
  saveStatus: 'saved' | 'saving' | 'dirty' | 'error'
  exportModalOpen: boolean
  exportModalTab: 'mp4' | 'jianying' | 'package'
  cropModalClipId: string | null
  projectModalOpen: boolean
  shortcutsModalOpen: boolean
  cacheModalOpen: boolean
  coverModalOpen: boolean
  historyPanelOpen: boolean
  audioMixerOpen: boolean
  trackPointPickMode: { target: 'subject_track' | 'privacy_blur'; clipId: string } | null
  pickedTrackPoint: { x: number; y: number }
  coverFrameDataUrl: string | null
  toast: { text: string; type: 'info' | 'success' | 'error' } | null

  // Undo/Redo history
  past: ProjectState[]
  historyLabels: string[]
  future: ProjectState[]
  futureLabels: string[]

  // Initialization & Persistence
  bootstrap: () => Promise<void>
  refreshProjects: () => Promise<void>
  refreshLuts: () => Promise<void>
  refreshPresets: () => Promise<void>
  flushPendingSave: () => Promise<void>
  openProject: (id: string) => Promise<void>
  reloadCurrentProject: () => Promise<void>
  createProject: (name: string, aspectRatio?: AspectRatio) => Promise<void>
  duplicateProject: (id: string, newName?: string) => Promise<void>
  deleteProject: (id: string) => Promise<void>
  deleteAsset: (assetId: string) => Promise<void>
  renameAsset: (assetId: string, newName: string) => Promise<void>
  rebuildProjectProxies: (assetIds?: string[], force?: boolean) => Promise<void>
  deleteLut: (lutId: string) => Promise<void>
  loadWaveform: (assetId: string, url: string) => Promise<void>
  pushTaskUpdate: (task: TaskInfo) => void
  handleAgentSyncEvent: (evt: AgentSyncEvent) => Promise<void>
  refreshAgentLogs: () => Promise<void>
  showToast: (text: string, type?: 'info' | 'success' | 'error') => void

  // UI controls
  setLeftTab: (tab: LeftTab) => void
  setInspectorTab: (tab: InspectorTab) => void
  setToolMode: (mode: ToolMode) => void
  toggleMagnet: () => void
  setPreviewMode: (mode: PreviewMode) => void
  togglePreviewProxyMode: () => void
  setAudioMixerOpen: (open: boolean) => void
  setTrackPointPickMode: (mode: { target: 'subject_track' | 'privacy_blur'; clipId: string } | null) => void
  setPickedTrackPoint: (pt: { x: number; y: number }) => void
  setTrackVolume: (trackKey: string, volume: number, skipHistory?: boolean) => void
  setTrackPan: (trackKey: string, pan: number, skipHistory?: boolean) => void
  setMasterVolume: (volume: number, skipHistory?: boolean) => void
  openSourcePreview: (assetId: string) => void
  setSourcePlayhead: (t: number) => void
  setSourceIn: (t: number) => void
  setSourceOut: (t: number) => void
  setTimelineIn: (t: number | null) => void
  setTimelineOut: (t: number | null) => void
  clearTimelineInOut: () => void
  selectClip: (id: string | null) => void
  setSelectedClipIds: (ids: string[]) => void
  toggleClipInSelection: (id: string) => void
  clearAllSelections: () => void
  selectAllTimelineItems: () => void
  selectTimelineDirection: (anchorTime: number, direction: 'forward' | 'backward', singleTrackKey?: string | null) => number
  deleteSelectedClips: () => void
  deleteAllSelectedItems: () => void
  moveSelectedClipsBy: (deltaSec: number, skipHistory?: boolean) => void
  moveSelectedItemsFromSnapshot: (snap: MultiTrackDragSnapshot, deltaSec: number, skipHistory?: boolean) => void
  moveClipAcrossTracks: (clipId: string, targetTrack: string, newStart: number, skipHistory?: boolean) => void
  reorderV1ClipToIndex: (clipId: string, targetIndex: number, skipHistory?: boolean) => void
  selectSubtitle: (id: string | null) => void
  selectBgm: (id: string | null) => void
  selectVoiceover: (id: string | null) => void
  selectAdjustment: (id: string | null) => void
  selectEffect: (id: string | null) => void
  selectSticker: (id: string | null) => void
  selectOverlay: (id: string | null) => void
  toggleLink: () => void
  toggleSkimmer: () => void
  setSkimmerTime: (t: number | null) => void
  setHistoryPanelOpen: (v: boolean) => void
  jumpToHistoryIndex: (idx: number) => void
  moveV1ClipFree: (clipId: string, newStart: number, skipHistory?: boolean) => void
  createCompoundClip: (clipIds?: string[]) => void
  uncompoundClip: (clipId: string) => void
  updateClipCrop: (clipId: string, patch: Partial<CropSettings>) => void
  updateClipBlendMode: (clipId: string, blend_mode: BlendMode) => void
  updateClipAnimation: (clipId: string, patch: Partial<ClipAnimation>) => void
  toggleClipOverlayAudio: (clipId: string) => void
  updateClipKeyframeTime: (clipId: string, kfId: string, newTime: number, skipHistory?: boolean) => void
  addEffectClip: (effectType: EffectType, startTime?: number, duration?: number) => string
  updateEffectClip: (id: string, patch: Partial<EffectClip>, skipHistory?: boolean) => void
  deleteEffectClip: (id: string) => void
  addEmojiSticker: (emoji: string, name: string, startTime?: number) => string
  uploadImageSticker: (file: File, startTime?: number) => Promise<void>
  updateStickerClip: (id: string, patch: Partial<StickerClip>, skipHistory?: boolean) => void
  deleteStickerClip: (id: string) => void
  addBgmVolumeKeyframe: (bgmId: string, localTime: number, volume: number) => void
  updateBgmVolumeKeyframe: (bgmId: string, kfId: string, patch: Partial<AudioKeyframe>, skipHistory?: boolean) => void
  deleteBgmVolumeKeyframe: (bgmId: string, kfId: string) => void
  addVoiceoverVolumeKeyframe: (voId: string, localTime: number, volume: number) => void
  updateVoiceoverVolumeKeyframe: (voId: string, kfId: string, patch: Partial<AudioKeyframe>, skipHistory?: boolean) => void
  deleteVoiceoverVolumeKeyframe: (voId: string, kfId: string) => void
  toggleTrackMute: (track: string) => void
  loadSfxLibrary: () => Promise<void>
  addBuiltinSfx: (sfxId: string, timelineStart?: number, trackIndex?: number) => Promise<void>
  detectBgmBeats: (bgmId: string, sensitivity?: number) => Promise<void>
  setPlayhead: (t: number) => void
  setIsPlaying: (playing: boolean) => void
  togglePlay: () => void
  shuttleBackward: () => void
  shuttleStopToggle: () => void
  shuttleForward: () => void
  setPxPerSec: (v: number) => void
  fitTimelineToWidth: (viewportPx?: number) => void
  setShowDisabledClips: (v: boolean) => void
  toggleSnap: () => void
  toggleShowV1Stems: () => void
  setGlobalLutBypass: (v: boolean) => void
  setAudioAbBypass: (v: boolean) => void
  setStabilizeCropPreview: (cropPct: number | null) => void
  setSplitCompare: (v: boolean) => void
  setSplitPos: (v: number) => void
  setPreviewFullscreen: (v: boolean) => void
  toggleSubTrackMute: (trackIndex: number) => void
  toggleTrackLock: (trackKey: string) => void
  toggleTrackHidden: (trackKey: string) => void
  toggleTrackSolo: (trackKey: string) => void
  setExportModalOpen: (open: boolean) => void
  openExportModal: (tab?: 'mp4' | 'jianying' | 'package') => void
  openCropModal: (clipId: string) => void
  closeCropModal: () => void
  setProjectFromServer: (project: ProjectState) => void
  setProjectModalOpen: (open: boolean) => void
  setShortcutsModalOpen: (open: boolean) => void
  setCacheModalOpen: (open: boolean) => void
  openCoverMaker: (dataUrl: string) => void
  closeCoverMaker: () => void

  // Project mutations & History
  pushUndoSnapshot: () => void
  mutateProject: (mutator: (draft: ProjectState) => ProjectState, skipHistory?: boolean) => void
  undo: () => void
  redo: () => void

  // Editing actions (Full Jianying Pro workflow)
  setProjectName: (name: string) => void
  setAspectRatio: (ratio: AspectRatio) => void
  setProjectFps: (fps: number) => void
  setNormalizeLoudness: (v: boolean) => void
  createMediaFolder: (name: string) => void
  setAssetFolder: (assetId: string, folder: string) => void
  addAssetToTimeline: (
    assetId: string,
    track?: string,
    customStart?: number,
    customEnd?: number,
    customTimelineStart?: number,
  ) => void
  addVideoTrack: () => string
  removeVideoTrack: (trackName: string) => void
  moveOverlayClip: (clipId: string, newStart: number, newTrack?: string, skipHistory?: boolean) => void
  addAudioTrack: () => number
  removeAudioTrack: (trackIndex: number) => void
  moveBgmClip: (bgmId: string, newStart: number, newTrackIndex?: number, skipHistory?: boolean) => void
  trimBgmClip: (
    bgmId: string,
    sourceStart: number,
    sourceEnd: number,
    timelineStart?: number,
    skipHistory?: boolean,
  ) => void
  splitBgmAtTime: (bgmId: string, timelineTime: number) => void
  duplicateBgmClip: (bgmId: string) => void
  moveVoiceoverClip: (voId: string, newStart: number, newTrackIndex?: number, skipHistory?: boolean) => void
  splitVoiceoverAtTime: (voId: string, timelineTime: number) => void
  extractClipAudioToTrack: (clipId: string, kind?: 'original' | 'vocals' | 'background') => Promise<void>
  addAdjustmentClip: (startTime?: number, duration?: number) => string
  updateAdjustmentClip: (id: string, patch: Partial<AdjustmentClip>, skipHistory?: boolean) => void
  updateAdjustmentColor: (id: string, patch: Partial<ColorSettings>, skipHistory?: boolean) => void
  deleteAdjustmentClip: (id: string) => void
  createSequence: (name?: string) => void
  switchSequence: (seqId: string) => void
  renameSequence: (seqId: string, name: string) => void
  duplicateSequence: (seqId: string) => void
  deleteSequence: (seqId: string) => void
  setAssetTag: (assetId: string, tag: 'none' | 'highlight' | 'maybe' | 'reject') => void
  toggleAssetAmbientProtected: (assetId: string) => void
  toggleClipAmbientProtected: (clipId: string) => void
  updateAssetCreationTime: (assetId: string, creationTime: string) => void
  buildRoughCutFromKept: (inNewSequence?: boolean) => void
  buildHighlightRoughCut: (shots: HighlightShot[], inNewSequence?: boolean) => void
  replaceClipAsset: (clipId: string, newAssetId: string) => void
  updateClipToneCurve: (clipId: string, points: ToneCurvePoint[], skipHistory?: boolean) => void
  updateClipToneCurveChannel: (
    clipId: string,
    channel: 'master' | 'r' | 'g' | 'b',
    points: ToneCurvePoint[],
    skipHistory?: boolean,
  ) => void
  addOverlayFromPreset: (preset: Partial<TextOverlay>) => void
  restoreBackupForCurrentProject: (filename?: string) => Promise<void>
  sortClipsByCreationTime: () => void
  splitAtPlayhead: () => void
  splitAllTracksAtPlayhead: () => void
  splitClipAtTimelineTime: (clipId: string, timelineTime: number) => void
  trimLeftAtPlayhead: () => void // Jianying 'Q' key
  trimRightAtPlayhead: () => void // Jianying 'W' key
  jumpToCutPoint: (direction: -1 | 1) => void // Jianying Up / Down arrow
  copySelectedClip: () => void
  pasteClip: () => void
  duplicateClip: (clipId: string) => void
  deleteClip: (clipId: string) => void
  toggleClipDisabled: (clipId: string) => void
  moveV1Clip: (clipId: string, direction: -1 | 1) => void
  reorderV1Clips: (fromId: string, toId: string) => void
  trimClip: (clipId: string, sourceStart: number, sourceEnd: number, skipHistory?: boolean) => void
  updateClipSpeed: (clipId: string, speed: number) => void
  updateClipSpeedCurve: (
    clipId: string,
    preset: SpeedCurvePreset,
    points: SpeedCurvePoint[],
    skipHistory?: boolean,
  ) => void
  updateClipAudio: (clipId: string, patch: Partial<AudioClipSettings>, skipHistory?: boolean) => void
  applyAudioModeToAll: (patch: Partial<AudioClipSettings>) => void
  updateClipColor: (clipId: string, patch: Partial<ColorSettings>, skipHistory?: boolean) => void
  updateClipHsl: (clipId: string, channel: string, patch: Partial<HslChannel>, skipHistory?: boolean) => void
  updateClipMask: (clipId: string, patch: Partial<MaskSettings>, skipHistory?: boolean) => void
  updateClipChromaKey: (clipId: string, patch: Partial<ChromaKeySettings>, skipHistory?: boolean) => void
  updateClipOpticalFlow: (clipId: string, enabled: boolean) => void
  addKeyframeAtPlayhead: (clipId: string) => void
  updateClipKeyframe: (clipId: string, kfId: string, patch: Partial<ClipKeyframe>, skipHistory?: boolean) => void
  applySlowZoomKeyframes: (clipId: string) => void
  applyPhotoKenBurns: (
    clipId: string,
    preset: 'none' | 'zoom_in' | 'zoom_out' | 'pan_left' | 'pan_right' | 'pan_down',
  ) => void
  updateImageClipDuration: (clipId: string, durSec: number) => void
  deleteKeyframe: (clipId: string, kfId: string) => void
  clearKeyframes: (clipId: string) => void
  applyColorToSameDevice: (clipId: string) => void
  updateClipTransform: (clipId: string, patch: Partial<TransformSettings>, skipHistory?: boolean) => void
  updateClipTrack: (clipId: string, track: string) => void
  updateClipTransition: (clipId: string, patch: Partial<TransitionSettings>) => void
  freezeFrameAtPlayhead: () => Promise<void>
  separateSelectedClipAudio: () => Promise<void>
  updateDeviceLutRule: (deviceType: string, lutId: string | null) => void

  // Markers
  addMarkerAtPlayhead: (label?: string) => void
  deleteMarker: (markerId: string) => void

  // Transcript / Subtitle actions
  addStandaloneSubtitle: (text?: string, startTime?: number, duration?: number, trackIndex?: number) => string
  addSubtitleTrack: () => number
  removeSubtitleTrack: (trackIndex: number) => void
  moveSubtitleOnTimeline: (
    subId: string,
    newStart: number,
    newEnd: number,
    newTrackIndex?: number,
    skipHistory?: boolean,
  ) => void
  duplicateSubtitle: (subId: string) => void
  deleteSubtitleOnly: (subId: string) => void
  importSrtToTrack: (srtContent: string, trackIndex?: number) => number
  updateSubtitleText: (subId: string, text: string) => void
  updateSubtitleSecondaryText: (subId: string, secondary_text: string) => void
  toggleTranscriptWordDeleted: (subId: string, wordIndex: number) => void
  updateSubtitleStyleOverride: (subId: string, patch: Partial<SubtitleStyle> | null) => void
  updateSubtitleTrackStyle: (trackIndex: number, patch: Partial<SubtitleStyle> | null) => void
  removeFillerWords: () => number
  updateSubtitleRange: (subId: string, sourceStart: number, sourceEnd: number, skipHistory?: boolean) => void
  splitSubtitleAtCursor: (subId: string, cursorPos: number) => void
  mergeSubtitleWithNext: (subId: string) => void
  smartResegmentSubtitles: (maxChars?: number) => void
  applyGlossaryReplacements: () => number
  batchReplaceSubtitles: (find: string, replace: string) => number
  toggleSubtitleDeleted: (subId: string) => void
  deleteMultipleSubtitles: (subIds: string[]) => number
  applyChaptersAsMarkers: (chapters: VlogChapter[]) => void
  applyChaptersAsOverlays: (chapters: VlogChapter[]) => void
  removeAllSilences: (paddingSec?: number, onlyAssetId?: string | null) => void
  restoreAllDisabledClips: () => void
  updateSubtitleStyle: (patch: Partial<SubtitleStyle>) => void

  // Text Overlays (Location Badges & Chapter Titles)
  addTextOverlay: (style: TextOverlay['style']) => void
  updateTextOverlay: (id: string, patch: Partial<TextOverlay>, skipHistory?: boolean) => void
  deleteTextOverlay: (id: string) => void

  // BGM & Voiceover actions
  updateBgm: (bgmId: string, patch: Partial<BgmClip>, skipHistory?: boolean) => void
  deleteBgm: (bgmId: string) => void
  updateVoiceover: (voId: string, patch: Partial<VoiceoverClip>, skipHistory?: boolean) => void
  deleteVoiceover: (voId: string) => void
}

let saveTimer: number | null = null
let toastTimer: number | null = null

function cloneState(p: ProjectState): ProjectState {
  return JSON.parse(JSON.stringify(p)) as ProjectState
}

function splitSpeedCurveAt(
  curve: SpeedCurvePoint[] | undefined,
  uSplit: number,
): [SpeedCurvePoint[], SpeedCurvePoint[]] {
  if (!curve || curve.length < 2) return [[], []]
  const u = Math.max(0.02, Math.min(0.98, uSplit))
  const midY = evaluateSpeedCurveAt(curve, u)
  const left: SpeedCurvePoint[] = []
  const right: SpeedCurvePoint[] = []
  for (const pt of [...curve].sort((a, b) => a.x - b.x)) {
    if (pt.x < u - 0.005) {
      left.push({ x: Math.round((pt.x / u) * 1000) / 1000, y: pt.y })
    } else if (pt.x > u + 0.005) {
      right.push({ x: Math.round(((pt.x - u) / (1 - u)) * 1000) / 1000, y: pt.y })
    }
  }
  if (!left.length || left[0].x > 0.005) left.unshift({ x: 0, y: evaluateSpeedCurveAt(curve, 0) })
  left.push({ x: 1, y: midY })
  right.unshift({ x: 0, y: midY })
  if (right[right.length - 1].x < 0.995) right.push({ x: 1, y: evaluateSpeedCurveAt(curve, 1) })
  return [left, right]
}

function defaultTrackMuted(saved?: Record<string, boolean>) {
  return {
    V2: false,
    A1: false,
    A2: false,
    A3: false,
    T: false,
    OV: false,
    ...(saved || {}),
  }
}

export const useEditorStore = create<EditorStore>((set, get) => ({
  systemInfo: null,
  projects: [],
  project: null,
  luts: [],
  localFonts: [],
  ttsVoices: [],
  sfxLibrary: [],
  userPresets: null,
  waveforms: {},
  tasks: [],
  agentLogs: [],

  leftTab: 'media',
  inspectorTab: 'audio',
  toolMode: 'select',
  magnetEnabled: true,
  linkEnabled: true,
  skimmerEnabled: true,
  skimmerTime: null,
  previewMode: 'timeline',
  previewProxyMode: 'proxy',
  sourcePreviewAssetId: null,
  sourcePlayhead: 0,
  sourceIn: 0,
  sourceOut: 0,
  timelineIn: null,
  timelineOut: null,
  shuttleSpeed: 1,
  clipboardClip: null,

  selectedClipId: null,
  ...EMPTY_MULTI_SELECTION,
  selectedSubtitleId: null,
  selectedBgmId: null,
  selectedVoiceoverId: null,
  selectedAdjustmentId: null,
  selectedEffectId: null,
  selectedStickerId: null,
  selectedOverlayId: null,
  playhead: 0,
  isPlaying: false,
  pxPerSec: 42,
  showDisabledClips: false,
  snapEnabled: true,
  showV1Stems: false,
  globalLutBypass: false,
  audioAbBypass: false,
  stabilizeCropPreview: null,
  splitCompare: false,
  splitPos: 0.5,
  previewFullscreen: false,
  trackMuted: defaultTrackMuted(),
  mutedSubTracks: {},
  trackLocks: {},
  trackHidden: {},
  trackSolo: {},
  saveStatus: 'saved',
  exportModalOpen: false,
  exportModalTab: 'mp4',
  cropModalClipId: null,
  projectModalOpen: false,
  shortcutsModalOpen: false,
  cacheModalOpen: false,
  coverModalOpen: false,
  historyPanelOpen: false,
  audioMixerOpen: false,
  trackPointPickMode: null,
  pickedTrackPoint: { x: 0.5, y: 0.35 },
  coverFrameDataUrl: null,
  toast: null,

  past: [],
  historyLabels: [],
  future: [],
  futureLabels: [],

  showToast: (text, type = 'info') => {
    if (toastTimer) window.clearTimeout(toastTimer)
    set({ toast: { text, type } })
    toastTimer = window.setTimeout(() => set({ toast: null }), 3200)
  },

  bootstrap: async () => {
    // Retry briefly while Tauri native sidecar backend starts up
    let lastErr: unknown = null
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const [sys, luts, projs, voices, presets, sfxRes, fontsRes] = await Promise.all([
          api.getSystemInfo(),
          api.listLuts(),
          api.listProjects(),
          api.listTtsVoices().catch(() => [] as TtsVoice[]),
          api.getPresets().catch(() => null),
          api.listSfx().catch(() => ({ items: [] as SfxItem[] })),
          api.listFonts().catch(() => ({ fonts: [] as LocalFontInfo[] })),
        ])
        set({
          systemInfo: sys,
          luts,
          localFonts: fontsRes.fonts || [],
          projects: projs,
          ttsVoices: voices,
          userPresets: presets,
          sfxLibrary: sfxRes.items || [],
        })
        if (projs.length > 0) {
          await get().openProject(projs[0].id)
        } else {
          await get().createProject('我的第一个 Vlog 粗剪', '16:9')
        }
        return
      } catch (e) {
        lastErr = e
        await new Promise((r) => setTimeout(r, 650))
      }
    }
    get().showToast(`连接本地引擎超时: ${String(lastErr)}`, 'error')
  },

  refreshProjects: async () => {
    const projs = await api.listProjects()
    set({ projects: projs })
  },

  refreshLuts: async () => {
    const luts = await api.listLuts()
    set({ luts })
  },

  refreshPresets: async () => {
    try {
      const presets = await api.getPresets()
      set({ userPresets: presets })
    } catch {
      // ignore
    }
  },

  flushPendingSave: async () => {
    if (saveTimer) {
      window.clearTimeout(saveTimer)
      saveTimer = null
    }
    const latest = get().project
    if (!latest || get().saveStatus === 'saved') return
    set({ saveStatus: 'saving' })
    try {
      await api.saveProject(latest)
      set({ saveStatus: 'saved' })
    } catch {
      set({ saveStatus: 'error' })
    }
  },

  openProject: async (id: string) => {
    await get().flushPendingSave()
    if (saveTimer) {
      window.clearTimeout(saveTimer)
      saveTimer = null
    }
    const proj = await api.getProject(id)
    const mag = proj.magnet_enabled ?? true
    proj.clips = recomputeV1(proj.clips, mag)
    if (!proj.markers) proj.markers = []
    const tasks = await api.listTasks(id)
    const firstId = proj.clips[0]?.id ?? null
    set({
      project: proj,
      tasks,
      magnetEnabled: mag,
      trackLocks: { ...(proj.track_locks || {}) },
      trackHidden: { ...(proj.track_hidden || {}) },
      trackMuted: defaultTrackMuted(proj.track_muted),
      trackSolo: { ...(proj.track_solo || {}) },
      ...EMPTY_MULTI_SELECTION,
      selectedClipId: firstId,
      selectedClipIds: firstId ? [firstId] : [],
      selectedSubtitleId: null,
      selectedBgmId: null,
      selectedVoiceoverId: null,
      selectedAdjustmentId: null,
      selectedEffectId: null,
      selectedStickerId: null,
      selectedOverlayId: null,
      previewMode: 'timeline',
      sourcePreviewAssetId: proj.assets[0]?.id ?? null,
      playhead: 0,
      isPlaying: false,
      shuttleSpeed: 1,
      timelineIn: null,
      timelineOut: null,
      trackPointPickMode: null,
      past: [],
      historyLabels: [],
      future: [],
      futureLabels: [],
      saveStatus: 'saved',
    })
    for (const a of proj.assets) {
      if (a.waveform_url) {
        get().loadWaveform(a.id, a.waveform_url)
      }
    }
    for (const b of proj.bgm_clips || []) {
      if (b.waveform_url) {
        get().loadWaveform(b.id, b.waveform_url)
      }
    }
  },

  reloadCurrentProject: async () => {
    const cur = get().project
    if (!cur) return
    if (saveTimer) {
      window.clearTimeout(saveTimer)
      saveTimer = null
    }
    const fresh = await api.getProject(cur.id)
    const mag = fresh.magnet_enabled ?? get().magnetEnabled
    fresh.clips = recomputeV1(fresh.clips, mag)
    if (!fresh.markers) fresh.markers = []
    set((s) => ({
      project: fresh,
      magnetEnabled: mag,
      trackLocks: { ...(fresh.track_locks || s.trackLocks) },
      trackHidden: { ...(fresh.track_hidden || s.trackHidden) },
      trackMuted: fresh.track_muted ? defaultTrackMuted(fresh.track_muted) : s.trackMuted,
      trackSolo: { ...(fresh.track_solo || s.trackSolo) },
      saveStatus: 'saved',
      selectedClipId:
        s.selectedClipId && fresh.clips.some((c) => c.id === s.selectedClipId)
          ? s.selectedClipId
          : fresh.clips[0]?.id ?? null,
      selectedClipIds: s.selectedClipIds.filter((cid) => fresh.clips.some((c) => c.id === cid)),
    }))
    for (const a of fresh.assets) {
      if (a.waveform_url) {
        get().loadWaveform(a.id, `${a.waveform_url}?t=${Date.now()}`)
      }
    }
    for (const b of fresh.bgm_clips || []) {
      if (b.waveform_url) {
        get().loadWaveform(b.id, `${b.waveform_url}?t=${Date.now()}`)
      }
    }
  },

  createProject: async (name, aspectRatio = '16:9') => {
    await get().flushPendingSave()
    if (saveTimer) {
      window.clearTimeout(saveTimer)
      saveTimer = null
    }
    const proj = await api.createProject(name, aspectRatio)
    if (!proj.markers) proj.markers = []
    await get().refreshProjects()
    set({
      project: proj,
      tasks: [],
      magnetEnabled: true,
      trackLocks: {},
      trackHidden: {},
      trackMuted: defaultTrackMuted(),
      trackSolo: {},
      ...EMPTY_MULTI_SELECTION,
      selectedClipId: null,
      selectedSubtitleId: null,
      selectedBgmId: null,
      selectedVoiceoverId: null,
      selectedAdjustmentId: null,
      selectedEffectId: null,
      selectedStickerId: null,
      selectedOverlayId: null,
      previewMode: 'timeline',
      sourcePreviewAssetId: null,
      playhead: 0,
      isPlaying: false,
      shuttleSpeed: 1,
      timelineIn: null,
      timelineOut: null,
      trackPointPickMode: null,
      past: [],
      historyLabels: [],
      future: [],
      futureLabels: [],
      saveStatus: 'saved',
      projectModalOpen: false,
    })
    get().showToast(`已创建工程「${proj.name}」`, 'success')
  },

  duplicateProject: async (id, newName) => {
    await get().flushPendingSave()
    try {
      const copy = await api.duplicateProject(id, newName)
      await get().refreshProjects()
      await get().openProject(copy.id)
      get().showToast(`已另存工程副本「${copy.name}」`, 'success')
    } catch (e) {
      get().showToast(`复制工程失败: ${String(e)}`, 'error')
    }
  },

  deleteProject: async (id) => {
    await api.deleteProject(id)
    const projs = await api.listProjects()
    set({ projects: projs })
    if (get().project?.id === id) {
      if (projs.length > 0) {
        await get().openProject(projs[0].id)
      } else {
        await get().createProject('未命名 Vlog 草稿', '16:9')
      }
    }
    get().showToast('已删除工程草稿', 'info')
  },

  deleteAsset: async (assetId) => {
    const cur = get().project
    if (!cur) return
    await get().flushPendingSave()
    try {
      get().pushUndoSnapshot()
      const res = await api.deleteAsset(cur.id, assetId)
      const mag = res.project.magnet_enabled ?? get().magnetEnabled
      res.project.clips = recomputeV1(res.project.clips, mag)
      set((s) => ({
        project: res.project,
        saveStatus: 'saved',
        selectedClipId:
          s.selectedClipId && res.project.clips.some((c) => c.id === s.selectedClipId)
            ? s.selectedClipId
            : null,
        selectedClipIds: s.selectedClipIds.filter((cid) => res.project.clips.some((c) => c.id === cid)),
      }))
      get().showToast('已从工程移除素材及其关联镜头（硬盘原片不受影响，Ctrl+Z 可恢复时间轴）', 'info')
      window.dispatchEvent(new CustomEvent('vlogcut:inspection-refresh', { detail: cur.id }))
    } catch (e) {
      get().showToast(`删除素材失败: ${String(e)}`, 'error')
    }
  },

  renameAsset: async (assetId, newName) => {
    const cur = get().project
    const clean = newName.trim()
    if (!cur || !clean) return
    try {
      const res = await api.updateAsset(cur.id, assetId, { name: clean })
      const mag = res.project.magnet_enabled ?? get().magnetEnabled
      res.project.clips = recomputeV1(res.project.clips, mag)
      set({ project: res.project, saveStatus: 'saved' })
      get().showToast(`已重命名素材为「${clean}」`, 'success')
    } catch (e) {
      get().showToast(`重命名失败: ${String(e)}`, 'error')
    }
  },

  rebuildProjectProxies: async (assetIds = [], force = false) => {
    const cur = get().project
    if (!cur) return
    await get().flushPendingSave()
    try {
      const res = await api.rebuildProxies(cur.id, assetIds, force)
      const mag = res.project.magnet_enabled ?? get().magnetEnabled
      res.project.clips = recomputeV1(res.project.clips, mag)
      set({ project: res.project, saveStatus: 'saved' })
      for (const t of res.tasks || []) {
        get().pushTaskUpdate(t)
      }
      get().showToast(
        res.rebuilt > 0 ? `已提交 ${res.rebuilt} 个素材的代理/缩略图重建任务` : '所有素材代理均已就绪',
        res.rebuilt > 0 ? 'success' : 'info',
      )
    } catch (e) {
      get().showToast(`重建代理失败: ${String(e)}`, 'error')
    }
  },

  deleteLut: async (lutId) => {
    try {
      const res = await api.deleteLut(lutId)
      set({ luts: res.luts })
      get().showToast('已删除自定义 LUT 文件', 'info')
    } catch (e) {
      get().showToast(`删除 LUT 失败: ${String(e)}`, 'error')
    }
  },

  loadWaveform: async (assetId, url) => {
    try {
      const wf = await api.getWaveform(url)
      set((s) => ({ waveforms: { ...s.waveforms, [assetId]: wf } }))
    } catch {
      // ignore if still generating
    }
  },

  pushTaskUpdate: (task) => {
    set((s) => {
      const exists = s.tasks.some((t) => t.id === task.id)
      const next = exists
        ? s.tasks.map((t) => (t.id === task.id ? task : t))
        : [task, ...s.tasks].slice(0, 40)
      return { tasks: next }
    })
    if (task.status === 'done') {
      if (
        [
          'proxy',
          'separate',
          'transcribe',
          'translate',
          'stabilize',
          'reverse',
          'matting',
          'vision',
          'privacy_blur',
        ].includes(task.kind)
      ) {
        get().reloadCurrentProject()
      }
      if (task.message) {
        get().showToast(task.message, 'success')
      }
    } else if (task.status === 'error') {
      get().showToast(task.error || task.message || '后台任务出错', 'error')
    }
  },

  refreshAgentLogs: async () => {
    try {
      const res = await api.getAgentLogs()
      set({ agentLogs: res.logs || [] })
    } catch {
      // ignore
    }
  },

  handleAgentSyncEvent: async (evt) => {
    if (evt.log_entry) {
      set((s) => ({
        agentLogs: [evt.log_entry!, ...s.agentLogs.filter((x) => x.id !== evt.log_entry!.id)].slice(0, 60),
      }))
    }
    const cur = get().project
    const switchCmd = (evt.ui_commands || []).find((c) => c.type === 'switch_project' && c.project_id)
    if (switchCmd?.project_id && switchCmd.project_id !== cur?.id) {
      await get().openProject(switchCmd.project_id)
    } else if (evt.mutated && cur && evt.project_id === cur.id) {
      // Push pre-AI snapshot onto undo history so Ctrl+Z cleanly reverts external AI edits!
      const snap = cloneState(cur)
      const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      set((s) => ({
        past: [...s.past.slice(-39), snap],
        historyLabels: [...s.historyLabels.slice(-39), `AI 操控前快照 · ${ts}`],
        future: [],
      }))
      await get().reloadCurrentProject()
    }
    for (const cmd of evt.ui_commands || []) {
      if (cmd.type === 'select_clip' && cmd.clip_id) {
        get().selectClip(cmd.clip_id)
      } else if (cmd.type === 'seek_playhead' && typeof cmd.time === 'number') {
        get().setPlayhead(cmd.time)
      } else if (cmd.type === 'open_crop_modal' && cmd.clip_id) {
        get().openCropModal(cmd.clip_id)
      }
    }
    if (evt.summary) {
      get().showToast(`🤖 本地 AI 已执行：${evt.summary}`, 'success')
    }
  },

  setLeftTab: (tab) => set({ leftTab: tab }),
  setInspectorTab: (tab) => set({ inspectorTab: tab }),
  setToolMode: (toolMode) => {
    set({ toolMode })
    const msg =
      toolMode === 'razor'
        ? '已切换：分割剃刀工具 (B) — 点击轨道即切'
        : toolMode === 'select_forward'
          ? '已切换：向右全选工具 (Shift+A) — 点击轨道选中右侧全部（按住 Shift 仅选单轨）'
          : toolMode === 'select_backward'
            ? '已切换：向左全选工具 (Alt+A) — 点击轨道选中左侧全部（按住 Shift 仅选单轨）'
            : '已切换：选择工具 (A)'
    get().showToast(msg, 'info')
  },
  toggleMagnet: () => {
    const next = !get().magnetEnabled
    set({ magnetEnabled: next })
    if (get().project) {
      get().mutateProject((p) => ({ ...p, magnet_enabled: next }), true)
    }
    get().showToast(
      next ? '已开启主轨磁吸 (P) — V1 片段自动紧密贴合' : '已关闭主轨磁吸 (P) — V1 允许自由留空黑场',
      'info',
    )
  },
  toggleLink: () => {
    const next = !get().linkEnabled
    set({ linkEnabled: next })
    get().showToast(
      next ? '已开启主轨联动 — 删减主轨时附着轨道同步跟随' : '已关闭主轨联动 — 各轨道独立保持位置',
      'info',
    )
  },
  toggleSkimmer: () => {
    const next = !get().skimmerEnabled
    set({ skimmerEnabled: next, skimmerTime: next ? get().skimmerTime : null })
    get().showToast(next ? '已开启预览轴 — 鼠标悬停轨道实时预览画面' : '已关闭预览轴', 'info')
  },
  setSkimmerTime: (skimmerTime) => set({ skimmerTime }),
  setHistoryPanelOpen: (historyPanelOpen) => set({ historyPanelOpen }),

  setPreviewMode: (previewMode) => {
    if (previewMode === 'source' && !get().sourcePreviewAssetId) {
      const first = get().project?.assets[0]
      if (first) {
        get().openSourcePreview(first.id)
        return
      }
    }
    set({ previewMode, isPlaying: false, shuttleSpeed: 1 })
  },
  togglePreviewProxyMode: () => {
    const next = get().previewProxyMode === 'proxy' ? 'original' : 'proxy'
    set({ previewProxyMode: next })
    get().showToast(
      next === 'original' ? '预览画质：优先原片（高清晰度，4K/10-bit）' : '预览画质：流畅代理（推荐长视频剪辑）',
      'info',
    )
  },
  setAudioMixerOpen: (audioMixerOpen) => set({ audioMixerOpen }),
  setTrackPointPickMode: (trackPointPickMode) => {
    set({ trackPointPickMode })
    if (trackPointPickMode) {
      get().showToast('请在上方视频预览画面中直接点击要跟踪/打码的位置', 'info')
    }
  },
  setPickedTrackPoint: (pickedTrackPoint) => set({ pickedTrackPoint }),
  setTrackVolume: (trackKey, volume, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        track_volumes: {
          ...(p.track_volumes || {}),
          [trackKey]: Math.round(Math.max(0, Math.min(2, volume)) * 100) / 100,
        },
      }),
      skipHistory,
    ),
  setTrackPan: (trackKey, pan, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        track_pans: {
          ...(p.track_pans || {}),
          [trackKey]: Math.round(Math.max(-1, Math.min(1, pan)) * 100) / 100,
        },
      }),
      skipHistory,
    ),
  setMasterVolume: (volume, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        master_volume: Math.round(Math.max(0, Math.min(2, volume)) * 100) / 100,
      }),
      skipHistory,
    ),

  openSourcePreview: (assetId) => {
    const asset = get().project?.assets.find((a) => a.id === assetId)
    if (!asset) return
    set({
      previewMode: 'source',
      sourcePreviewAssetId: asset.id,
      sourcePlayhead: 0,
      sourceIn: 0,
      sourceOut: Math.max(0.5, asset.duration),
      isPlaying: false,
      shuttleSpeed: 1,
    })
  },

  setSourcePlayhead: (t) => {
    const asset = get().project?.assets.find((a) => a.id === get().sourcePreviewAssetId)
    const maxD = asset?.duration ?? 0
    set({ sourcePlayhead: Math.max(0, Math.min(maxD, t)) })
  },

  setSourceIn: (t) => {
    const { sourceOut, sourcePlayhead } = get()
    const v = Math.max(0, Math.min(t, sourceOut - 0.1))
    set({
      sourceIn: Math.round(v * 1000) / 1000,
      sourcePlayhead: sourcePlayhead < v ? v : sourcePlayhead,
    })
  },

  setSourceOut: (t) => {
    const asset = get().project?.assets.find((a) => a.id === get().sourcePreviewAssetId)
    const maxD = asset?.duration ?? t
    const { sourceIn, sourcePlayhead } = get()
    const v = Math.min(maxD, Math.max(t, sourceIn + 0.1))
    set({
      sourceOut: Math.round(v * 1000) / 1000,
      sourcePlayhead: sourcePlayhead > v ? v : sourcePlayhead,
    })
  },

  setTimelineIn: (t) => {
    if (t === null) {
      set({ timelineIn: null })
      return
    }
    const out = get().timelineOut
    set({
      timelineIn: Math.round(t * 1000) / 1000,
      timelineOut: out !== null && out <= t ? null : out,
    })
  },

  setTimelineOut: (t) => {
    if (t === null) {
      set({ timelineOut: null })
      return
    }
    const inp = get().timelineIn
    set({
      timelineOut: Math.round(t * 1000) / 1000,
      timelineIn: inp !== null && inp >= t ? null : inp,
    })
  },

  clearTimelineInOut: () => set({ timelineIn: null, timelineOut: null }),

  selectClip: (id) =>
    set((s) => {
      let nextTab = s.inspectorTab
      if (id && s.project) {
        const c = s.project.clips.find((x) => x.id === id)
        const a = c ? s.project.assets.find((x) => x.id === c.asset_id) : null
        if (a?.media_type === 'image' && (s.inspectorTab === 'audio' || s.inspectorTab === 'subtitle')) {
          nextTab = 'video'
        }
      }
      return {
        ...EMPTY_MULTI_SELECTION,
        selectedClipId: id,
        selectedClipIds: id ? [id] : [],
        selectedSubtitleId: null,
        selectedBgmId: null,
        selectedVoiceoverId: null,
        selectedAdjustmentId: null,
        selectedEffectId: null,
        selectedStickerId: null,
        selectedOverlayId: null,
        inspectorTab: nextTab,
        previewMode: 'timeline',
      }
    }),
  setSelectedClipIds: (ids) => {
    const uniq = Array.from(new Set(ids))
    set({
      ...EMPTY_MULTI_SELECTION,
      selectedClipIds: uniq,
      selectedClipId: uniq[0] ?? null,
      selectedSubtitleId: null,
      selectedBgmId: null,
      selectedVoiceoverId: null,
      selectedAdjustmentId: null,
      selectedEffectId: null,
      selectedStickerId: null,
      selectedOverlayId: null,
      previewMode: 'timeline',
    })
  },
  toggleClipInSelection: (id) =>
    set((s) => {
      const exists = s.selectedClipIds.includes(id)
      const next = exists ? s.selectedClipIds.filter((x) => x !== id) : [...s.selectedClipIds, id]
      return {
        ...EMPTY_MULTI_SELECTION,
        selectedClipIds: next,
        selectedClipId: next[0] ?? null,
        selectedSubtitleId: null,
        selectedBgmId: null,
        selectedVoiceoverId: null,
        selectedAdjustmentId: null,
        selectedEffectId: null,
        selectedStickerId: null,
        selectedOverlayId: null,
      }
    }),
  clearAllSelections: () =>
    set({
      ...EMPTY_MULTI_SELECTION,
      selectedClipId: null,
      selectedSubtitleId: null,
      selectedBgmId: null,
      selectedVoiceoverId: null,
      selectedAdjustmentId: null,
      selectedEffectId: null,
      selectedStickerId: null,
      selectedOverlayId: null,
    }),
  selectAllTimelineItems: () => {
    const { project, trackLocks } = get()
    if (!project) return
    const clipIds = project.clips.filter((c) => !c.disabled && !trackLocks[c.track]).map((c) => c.id)
    const bgmIds = (project.bgm_clips || [])
      .filter((b) => !b.disabled && !trackLocks[`A${(b.track_index ?? 0) + 1}`])
      .map((b) => b.id)
    const voIds = (project.voiceover_clips || [])
      .filter((v) => !v.disabled && !trackLocks[`A${(v.track_index ?? 1) + 1}`])
      .map((v) => v.id)
    const mappedSubs = mapSubtitlesToTimeline(project)
    const subIds = Array.from(
      new Set(
        mappedSubs
          .filter((s) => !trackLocks[`T${(s.track_index ?? 0) + 1}`])
          .map((s) => s.id),
      ),
    )
    const ovIds = trackLocks['OV'] ? [] : (project.text_overlays || []).map((o) => o.id)
    const adjIds = trackLocks['ADJ'] ? [] : (project.adjustment_clips || []).map((a) => a.id)
    const fxIds = trackLocks['FX'] ? [] : (project.effect_clips || []).filter((e) => !e.disabled).map((e) => e.id)
    const stkIds = trackLocks['STK'] ? [] : (project.sticker_clips || []).filter((s) => !s.disabled).map((s) => s.id)
    const total = clipIds.length + bgmIds.length + voIds.length + subIds.length + ovIds.length + adjIds.length + fxIds.length + stkIds.length
    set({
      selectedClipId: clipIds[0] ?? null,
      selectedClipIds: clipIds,
      selectedBgmId: clipIds.length ? null : (bgmIds[0] ?? null),
      selectedBgmIds: bgmIds,
      selectedVoiceoverId: clipIds.length || bgmIds.length ? null : (voIds[0] ?? null),
      selectedVoiceoverIds: voIds,
      selectedSubtitleId: clipIds.length || bgmIds.length || voIds.length ? null : (subIds[0] ?? null),
      selectedSubtitleIds: subIds,
      selectedOverlayId: null,
      selectedOverlayIds: ovIds,
      selectedAdjustmentId: null,
      selectedAdjustmentIds: adjIds,
      selectedEffectId: null,
      selectedEffectIds: fxIds,
      selectedStickerId: null,
      selectedStickerIds: stkIds,
      previewMode: 'timeline',
    })
    get().showToast(total > 0 ? `已全选时间轴 ${total} 个未锁定片段（拖动可整组平移，Del 可批量删除）` : '当前时间轴没有可选片段', 'info')
  },
  selectTimelineDirection: (anchorTime, direction, singleTrackKey = null) => {
    const { project, trackLocks } = get()
    if (!project) return 0
    const eps = 0.025
    const matchRange = (start: number, end: number) =>
      direction === 'forward' ? start >= anchorTime - eps : end <= anchorTime + eps
    const allowTrack = (tr: string) => !trackLocks[tr] && (!singleTrackKey || singleTrackKey === tr)

    const clipIds = project.clips
      .filter((c) => !c.disabled && allowTrack(c.track) && matchRange(c.timeline_start, c.timeline_start + clipDuration(c)))
      .map((c) => c.id)

    const bgmIds = (project.bgm_clips || [])
      .filter((b) => {
        if (b.disabled) return false
        const tr = `A${(b.track_index ?? 0) + 1}`
        if (!allowTrack(tr)) return false
        const s0 = b.source_start || 0
        const s1 = b.source_end > s0 ? b.source_end : b.duration
        const dur = Math.max(0.1, (s1 - s0) / Math.max(0.2, b.speed || 1))
        return matchRange(b.timeline_start, b.timeline_start + dur)
      })
      .map((b) => b.id)

    const voIds = (project.voiceover_clips || [])
      .filter((v) => {
        if (v.disabled) return false
        const tr = `A${(v.track_index ?? 1) + 1}`
        if (!allowTrack(tr)) return false
        const s0 = v.source_start ?? 0
        const s1 = v.source_end && v.source_end > s0 ? v.source_end : v.duration
        const dur = Math.max(0.1, (s1 - s0) / Math.max(0.2, v.speed || 1))
        return matchRange(v.timeline_start, v.timeline_start + dur)
      })
      .map((v) => v.id)

    const mappedSubs = mapSubtitlesToTimeline(project)
    const subIds = Array.from(
      new Set(
        mappedSubs
          .filter((s) => allowTrack(`T${(s.track_index ?? 0) + 1}`) && matchRange(s.start, s.end))
          .map((s) => s.id),
      ),
    )

    const ovIds = allowTrack('OV')
      ? (project.text_overlays || []).filter((o) => matchRange(o.timeline_start, o.timeline_start + o.duration)).map((o) => o.id)
      : []

    const adjIds = allowTrack('ADJ')
      ? (project.adjustment_clips || []).filter((a) => matchRange(a.timeline_start, a.timeline_start + a.duration)).map((a) => a.id)
      : []

    const fxIds = allowTrack('FX')
      ? (project.effect_clips || [])
          .filter((e) => !e.disabled && matchRange(e.timeline_start, e.timeline_start + e.duration))
          .map((e) => e.id)
      : []

    const stkIds = allowTrack('STK')
      ? (project.sticker_clips || [])
          .filter((s) => !s.disabled && matchRange(s.timeline_start, s.timeline_start + s.duration))
          .map((s) => s.id)
      : []

    const total = clipIds.length + bgmIds.length + voIds.length + subIds.length + ovIds.length + adjIds.length + fxIds.length + stkIds.length
    set({
      selectedClipId: clipIds[0] ?? null,
      selectedClipIds: clipIds,
      selectedBgmId: clipIds.length ? null : (bgmIds[0] ?? null),
      selectedBgmIds: bgmIds,
      selectedVoiceoverId: clipIds.length || bgmIds.length ? null : (voIds[0] ?? null),
      selectedVoiceoverIds: voIds,
      selectedSubtitleId: clipIds.length || bgmIds.length || voIds.length ? null : (subIds[0] ?? null),
      selectedSubtitleIds: subIds,
      selectedOverlayId: clipIds.length || bgmIds.length || voIds.length || subIds.length ? null : (ovIds[0] ?? null),
      selectedOverlayIds: ovIds,
      selectedAdjustmentId:
        clipIds.length || bgmIds.length || voIds.length || subIds.length || ovIds.length ? null : (adjIds[0] ?? null),
      selectedAdjustmentIds: adjIds,
      selectedEffectId:
        clipIds.length || bgmIds.length || voIds.length || subIds.length || ovIds.length || adjIds.length ? null : (fxIds[0] ?? null),
      selectedEffectIds: fxIds,
      selectedStickerId:
        clipIds.length || bgmIds.length || voIds.length || subIds.length || ovIds.length || adjIds.length || fxIds.length
          ? null
          : (stkIds[0] ?? null),
      selectedStickerIds: stkIds,
      previewMode: 'timeline',
    })
    const dirLabel = direction === 'forward' ? '向右' : '向左'
    const scopeLabel = singleTrackKey ? `（仅 ${singleTrackKey} 轨）` : '（全轨道）'
    get().showToast(
      total > 0
        ? `已${dirLabel}全选 ${total} 个片段${scopeLabel} — 拖动任意选中项可整组平移，Del 批量删除`
        : `${dirLabel}方向${scopeLabel}没有可选片段`,
      'info',
    )
    return total
  },
  selectSubtitle: (id) =>
    set((s) => ({
      ...(id ? EMPTY_MULTI_SELECTION : {}),
      selectedSubtitleId: id,
      selectedSubtitleIds: id ? [id] : [],
      selectedClipId: id ? null : s.selectedClipId,
      selectedClipIds: id ? [] : s.selectedClipIds,
      selectedBgmId: id ? null : s.selectedBgmId,
      selectedVoiceoverId: id ? null : s.selectedVoiceoverId,
      selectedAdjustmentId: id ? null : s.selectedAdjustmentId,
      selectedEffectId: id ? null : s.selectedEffectId,
      selectedStickerId: id ? null : s.selectedStickerId,
      selectedOverlayId: id ? null : s.selectedOverlayId,
      inspectorTab: id ? 'subtitle' : s.inspectorTab,
    })),
  selectBgm: (id) =>
    set((s) => ({
      ...(id ? EMPTY_MULTI_SELECTION : {}),
      selectedBgmId: id,
      selectedBgmIds: id ? [id] : [],
      selectedClipId: id ? null : s.selectedClipId,
      selectedClipIds: id ? [] : s.selectedClipIds,
      selectedSubtitleId: id ? null : s.selectedSubtitleId,
      selectedVoiceoverId: id ? null : s.selectedVoiceoverId,
      selectedAdjustmentId: id ? null : s.selectedAdjustmentId,
      selectedEffectId: id ? null : s.selectedEffectId,
      selectedStickerId: id ? null : s.selectedStickerId,
      selectedOverlayId: id ? null : s.selectedOverlayId,
      inspectorTab: id ? 'audio' : s.inspectorTab,
    })),
  selectVoiceover: (id) =>
    set((s) => ({
      ...(id ? EMPTY_MULTI_SELECTION : {}),
      selectedVoiceoverId: id,
      selectedVoiceoverIds: id ? [id] : [],
      selectedClipId: id ? null : s.selectedClipId,
      selectedClipIds: id ? [] : s.selectedClipIds,
      selectedSubtitleId: id ? null : s.selectedSubtitleId,
      selectedBgmId: id ? null : s.selectedBgmId,
      selectedAdjustmentId: id ? null : s.selectedAdjustmentId,
      selectedEffectId: id ? null : s.selectedEffectId,
      selectedStickerId: id ? null : s.selectedStickerId,
      selectedOverlayId: id ? null : s.selectedOverlayId,
      inspectorTab: id ? 'audio' : s.inspectorTab,
    })),
  selectAdjustment: (id) =>
    set((s) => ({
      ...(id ? EMPTY_MULTI_SELECTION : {}),
      selectedAdjustmentId: id,
      selectedAdjustmentIds: id ? [id] : [],
      selectedClipId: id ? null : s.selectedClipId,
      selectedClipIds: id ? [] : s.selectedClipIds,
      selectedSubtitleId: id ? null : s.selectedSubtitleId,
      selectedBgmId: id ? null : s.selectedBgmId,
      selectedVoiceoverId: id ? null : s.selectedVoiceoverId,
      selectedEffectId: id ? null : s.selectedEffectId,
      selectedStickerId: id ? null : s.selectedStickerId,
      selectedOverlayId: id ? null : s.selectedOverlayId,
      inspectorTab: id ? 'color' : s.inspectorTab,
    })),
  selectEffect: (id) =>
    set((s) => ({
      ...(id ? EMPTY_MULTI_SELECTION : {}),
      selectedEffectId: id,
      selectedEffectIds: id ? [id] : [],
      selectedClipId: id ? null : s.selectedClipId,
      selectedClipIds: id ? [] : s.selectedClipIds,
      selectedSubtitleId: id ? null : s.selectedSubtitleId,
      selectedBgmId: id ? null : s.selectedBgmId,
      selectedVoiceoverId: id ? null : s.selectedVoiceoverId,
      selectedAdjustmentId: id ? null : s.selectedAdjustmentId,
      selectedStickerId: id ? null : s.selectedStickerId,
      selectedOverlayId: id ? null : s.selectedOverlayId,
      inspectorTab: id ? 'video' : s.inspectorTab,
    })),
  selectSticker: (id) =>
    set((s) => ({
      ...(id ? EMPTY_MULTI_SELECTION : {}),
      selectedStickerId: id,
      selectedStickerIds: id ? [id] : [],
      selectedClipId: id ? null : s.selectedClipId,
      selectedClipIds: id ? [] : s.selectedClipIds,
      selectedSubtitleId: id ? null : s.selectedSubtitleId,
      selectedBgmId: id ? null : s.selectedBgmId,
      selectedVoiceoverId: id ? null : s.selectedVoiceoverId,
      selectedAdjustmentId: id ? null : s.selectedAdjustmentId,
      selectedEffectId: id ? null : s.selectedEffectId,
      selectedOverlayId: id ? null : s.selectedOverlayId,
      inspectorTab: id ? 'video' : s.inspectorTab,
    })),
  selectOverlay: (id) =>
    set((s) => ({
      ...(id ? EMPTY_MULTI_SELECTION : {}),
      selectedOverlayId: id,
      selectedOverlayIds: id ? [id] : [],
      selectedClipId: id ? null : s.selectedClipId,
      selectedClipIds: id ? [] : s.selectedClipIds,
      selectedSubtitleId: id ? null : s.selectedSubtitleId,
      selectedBgmId: id ? null : s.selectedBgmId,
      selectedVoiceoverId: id ? null : s.selectedVoiceoverId,
      selectedAdjustmentId: id ? null : s.selectedAdjustmentId,
      selectedEffectId: id ? null : s.selectedEffectId,
      selectedStickerId: id ? null : s.selectedStickerId,
      inspectorTab: id ? 'subtitle' : s.inspectorTab,
    })),
  setPlayhead: (t) => {
    const p = get().project
    const dur = p ? getTimelineDuration(p.clips, p) : 0
    set({ playhead: Math.max(0, Math.min(dur, t)) })
  },
  setIsPlaying: (playing) => set({ isPlaying: playing, shuttleSpeed: playing ? get().shuttleSpeed || 1 : 1 }),

  togglePlay: () => {
    const st = get()
    if (st.previewMode === 'source') {
      const asset = st.project?.assets.find((a) => a.id === st.sourcePreviewAssetId)
      if (!asset) return
      if (!st.isPlaying && st.sourcePlayhead >= st.sourceOut - 0.05) {
        set({ sourcePlayhead: st.sourceIn, isPlaying: true, shuttleSpeed: 1 })
      } else {
        set({ isPlaying: !st.isPlaying, shuttleSpeed: 1 })
      }
      return
    }
    if (!st.project) return
    const dur = getTimelineDuration(st.project.clips, st.project)
    if (dur <= 0) return
    if (!st.isPlaying && st.playhead >= dur - 0.05) {
      set({ playhead: 0, isPlaying: true, shuttleSpeed: 1 })
    } else {
      set({ isPlaying: !st.isPlaying, shuttleSpeed: 1 })
    }
  },

  // Jianying J / K / L shuttle speed controls
  shuttleBackward: () => {
    const { isPlaying, shuttleSpeed } = get()
    let next = -1
    if (isPlaying && shuttleSpeed < 0) {
      next = shuttleSpeed === -1 ? -2 : -4
    }
    set({ isPlaying: true, shuttleSpeed: next })
    get().showToast(`倒放预览 ${next}x (J)`, 'info')
  },

  shuttleStopToggle: () => {
    const { isPlaying } = get()
    if (isPlaying) {
      set({ isPlaying: false, shuttleSpeed: 1 })
    } else {
      get().togglePlay()
    }
  },

  shuttleForward: () => {
    const { isPlaying, shuttleSpeed } = get()
    let next = 1
    if (isPlaying && shuttleSpeed > 0) {
      next = shuttleSpeed === 1 ? 2 : shuttleSpeed === 2 ? 4 : shuttleSpeed === 4 ? 8 : 1
    }
    set({ isPlaying: true, shuttleSpeed: next })
    get().showToast(`加速预览 ${next}x (L)`, 'info')
  },

  setPxPerSec: (v) => set({ pxPerSec: Math.max(8, Math.min(200, v)) }),

  fitTimelineToWidth: (viewportPx = 960) => {
    const proj = get().project
    if (!proj) return
    const dur = getTimelineDuration(proj.clips, proj)
    if (dur <= 0.5) return
    const target = Math.max(10, Math.min(180, (viewportPx - 80) / dur))
    set({ pxPerSec: target })
    get().showToast('时间轴已缩放适配全片长度 (Shift+Z)', 'info')
  },

  setShowDisabledClips: (v) => set({ showDisabledClips: v }),
  toggleSnap: () => {
    const next = !get().snapEnabled
    set({ snapEnabled: next })
    get().showToast(next ? '已开启自动吸附对齐 (N)' : '已关闭自动吸附对齐 (N)', 'info')
  },
  toggleShowV1Stems: () => set((s) => ({ showV1Stems: !s.showV1Stems })),
  setGlobalLutBypass: (v) => set({ globalLutBypass: v }),
  setAudioAbBypass: (v) => set({ audioAbBypass: v }),
  setStabilizeCropPreview: (stabilizeCropPreview) => set({ stabilizeCropPreview }),
  setSplitCompare: (v) => set({ splitCompare: v }),
  setSplitPos: (v) => set({ splitPos: Math.max(0.05, Math.min(0.95, v)) }),
  setPreviewFullscreen: (v) => set({ previewFullscreen: v }),
  toggleTrackMute: (track) => {
    const next = { ...get().trackMuted, [track]: !get().trackMuted[track] }
    set({ trackMuted: next })
    if (get().project) {
      get().mutateProject((p) => ({ ...p, track_muted: next }), true)
    }
  },
  toggleSubTrackMute: (trackIndex) =>
    set((s) => ({
      mutedSubTracks: { ...s.mutedSubTracks, [trackIndex]: !s.mutedSubTracks[trackIndex] },
    })),
  toggleTrackLock: (trackKey) => {
    const next = { ...get().trackLocks, [trackKey]: !get().trackLocks[trackKey] }
    set({ trackLocks: next })
    if (get().project) {
      get().mutateProject((p) => ({ ...p, track_locks: next }), true)
    }
  },
  toggleTrackHidden: (trackKey) => {
    const next = { ...get().trackHidden, [trackKey]: !get().trackHidden[trackKey] }
    set({ trackHidden: next })
    if (get().project) {
      get().mutateProject((p) => ({ ...p, track_hidden: next }), true)
    }
  },
  toggleTrackSolo: (trackKey) => {
    const next = { ...get().trackSolo, [trackKey]: !get().trackSolo[trackKey] }
    set({ trackSolo: next })
    if (get().project) {
      get().mutateProject((p) => ({ ...p, track_solo: next }), true)
    }
  },
  setExportModalOpen: (open) => set({ exportModalOpen: open }),
  openExportModal: (tab = 'mp4') => set({ exportModalOpen: true, exportModalTab: tab }),
  openCropModal: (clipId) => set({ cropModalClipId: clipId, isPlaying: false }),
  closeCropModal: () => set({ cropModalClipId: null }),
  setProjectFromServer: (project) => {
    const mag = project.magnet_enabled ?? get().magnetEnabled
    project.clips = recomputeV1(project.clips, mag)
    set({ project, saveStatus: 'saved' })
  },
  setProjectModalOpen: (open) => set({ projectModalOpen: open }),
  setShortcutsModalOpen: (open) => set({ shortcutsModalOpen: open }),
  setCacheModalOpen: (open) => set({ cacheModalOpen: open }),
  openCoverMaker: (dataUrl) => set({ coverModalOpen: true, coverFrameDataUrl: dataUrl }),
  closeCoverMaker: () => set({ coverModalOpen: false, coverFrameDataUrl: null }),

  pushUndoSnapshot: () => {
    const current = get().project
    if (!current) return
    const snap = cloneState(current)
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false })
    set((s) => ({
      past: [...s.past.slice(-39), snap],
      historyLabels: [...s.historyLabels.slice(-39), `编辑快照 · ${ts}`],
      future: [],
    }))
  },

  mutateProject: (mutator, skipHistory = false) => {
    const current = get().project
    if (!current) return
    const snapshot = cloneState(current)
    const next = mutator(cloneState(current))
    const mag = next.magnet_enabled ?? get().magnetEnabled
    next.clips = recomputeV1(next.clips, mag)
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false })
    const summaryLabel = (() => {
      if (next.clips.length !== current.clips.length) return `轨道片段变更 (${next.clips.length}) · ${ts}`
      if ((next.effect_clips?.length || 0) !== (current.effect_clips?.length || 0)) return `特效轨变更 · ${ts}`
      if ((next.sticker_clips?.length || 0) !== (current.sticker_clips?.length || 0)) return `贴纸轨变更 · ${ts}`
      if (next.bgm_clips.length !== current.bgm_clips.length) return `音频轨变更 · ${ts}`
      if (next.subtitles.length !== current.subtitles.length) return `字幕轨变更 · ${ts}`
      return `参数 / 画面编辑 · ${ts}`
    })()

    set((s) => ({
      project: next,
      past: skipHistory ? s.past : [...s.past.slice(-39), snapshot],
      historyLabels: skipHistory ? s.historyLabels : [...s.historyLabels.slice(-39), summaryLabel],
      future: skipHistory ? s.future : [],
      futureLabels: skipHistory ? s.futureLabels : [],
      saveStatus: 'dirty',
    }))

    if (saveTimer) window.clearTimeout(saveTimer)
    saveTimer = window.setTimeout(async () => {
      saveTimer = null
      const latest = get().project
      if (!latest) return
      set({ saveStatus: 'saving' })
      try {
        await api.saveProject(latest)
        set({ saveStatus: 'saved' })
      } catch {
        set({ saveStatus: 'error' })
      }
    }, 600)
  },

  undo: () => {
    const { past, historyLabels, project, future, futureLabels } = get()
    if (!past.length || !project) return
    if (saveTimer) {
      window.clearTimeout(saveTimer)
      saveTimer = null
    }
    const prev = past[past.length - 1]
    const poppedLabel = historyLabels[historyLabels.length - 1] || '历史操作'
    set({
      project: prev,
      magnetEnabled: prev.magnet_enabled ?? true,
      past: past.slice(0, -1),
      historyLabels: historyLabels.slice(0, -1),
      future: [cloneState(project), ...future.slice(0, 39)],
      futureLabels: [poppedLabel, ...futureLabels.slice(0, 39)],
      saveStatus: 'dirty',
    })
    api.saveProject(prev).then(() => set({ saveStatus: 'saved' })).catch(() => set({ saveStatus: 'error' }))
    get().showToast('已撤销 (Ctrl+Z)', 'info')
  },

  redo: () => {
    const { past, historyLabels, project, future, futureLabels } = get()
    if (!future.length || !project) return
    if (saveTimer) {
      window.clearTimeout(saveTimer)
      saveTimer = null
    }
    const nxt = future[0]
    const restoredLabel = futureLabels[0] || `重做恢复 · ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`
    set({
      project: nxt,
      magnetEnabled: nxt.magnet_enabled ?? true,
      past: [...past.slice(-39), cloneState(project)],
      historyLabels: [...historyLabels.slice(-39), restoredLabel],
      future: future.slice(1),
      futureLabels: futureLabels.slice(1),
      saveStatus: 'dirty',
    })
    api.saveProject(nxt).then(() => set({ saveStatus: 'saved' })).catch(() => set({ saveStatus: 'error' }))
    get().showToast('已重做 (Ctrl+Shift+Z)', 'info')
  },

  jumpToHistoryIndex: (idx) => {
    const { past, historyLabels, project } = get()
    if (!project || idx < 0 || idx >= past.length) return
    if (saveTimer) {
      window.clearTimeout(saveTimer)
      saveTimer = null
    }
    const target = cloneState(past[idx])
    const skipped = past.slice(idx + 1).concat([cloneState(project)])
    const skippedLabels = historyLabels.slice(idx)
    set({
      project: target,
      magnetEnabled: target.magnet_enabled ?? true,
      past: past.slice(0, idx),
      historyLabels: historyLabels.slice(0, idx),
      future: skipped,
      futureLabels: skippedLabels,
      saveStatus: 'dirty',
    })
    api.saveProject(target).then(() => set({ saveStatus: 'saved' })).catch(() => set({ saveStatus: 'error' }))
    get().showToast(`已跳转到历史快照 #${idx + 1}`, 'success')
  },

  setProjectName: (name) => get().mutateProject((p) => ({ ...p, name }), true),
  setAspectRatio: (aspect_ratio) => get().mutateProject((p) => ({ ...p, aspect_ratio })),
  setProjectFps: (fps) => get().mutateProject((p) => ({ ...p, fps })),
  setNormalizeLoudness: (normalize_loudness) =>
    get().mutateProject((p) => ({ ...p, normalize_loudness })),

  createMediaFolder: (name) => {
    const clean = name.trim()
    if (!clean) return
    get().mutateProject((p) => {
      const folders = p.media_folders || []
      if (folders.includes(clean)) return p
      return { ...p, media_folders: [...folders, clean] }
    })
    get().showToast(`已创建素材文件夹「${clean}」`, 'success')
  },

  setAssetFolder: (assetId, folder) =>
    get().mutateProject((p) => ({
      ...p,
      assets: p.assets.map((a) => (a.id === assetId ? { ...a, folder } : a)),
    })),

  addAssetToTimeline: (assetId, track = 'V1', customStart, customEnd, customTimelineStart) => {
    const cur = get().project
    if (!cur) return
    const asset = cur.assets.find((a) => a.id === assetId)
    if (!asset) return
    const lutId = asset.default_lut_id ?? cur.device_lut_rules[asset.device_type] ?? null
    const newId = `clip_${Math.random().toString(36).slice(2, 10)}`
    const isOverlay = track !== 'V1'
    const tlStart =
      customTimelineStart !== undefined
        ? Math.max(0, Math.round(customTimelineStart * 1000) / 1000)
        : isOverlay
          ? get().playhead
          : getTimelineDuration(cur.clips)
    const sStart = customStart !== undefined ? Math.max(0, customStart) : 0
    const defaultDur = asset.media_type === 'image' ? 4.0 : Math.max(0.5, asset.duration)
    const sEnd =
      customEnd !== undefined
        ? Math.min(Math.max(asset.duration, defaultDur), Math.max(sStart + 0.1, customEnd))
        : defaultDur

    const clip: TimelineClip = {
      id: newId,
      asset_id: asset.id,
      track,
      source_start: Math.round(sStart * 1000) / 1000,
      source_end: Math.round(sEnd * 1000) / 1000,
      timeline_start: tlStart,
      speed: 1.0,
      disabled: false,
      is_silence: false,
      audio: {
        mode: 'original',
        vocals_volume: 1.0,
        background_volume: 1.0,
        fade_in: 0,
        fade_out: 0,
        mute_on_speedup: true,
      },
      color: {
        lut_id: lutId,
        lut_enabled: Boolean(lutId),
        lut_intensity: 1.0,
        brightness: 0,
        contrast: 1.0,
        saturation: 1.0,
        temperature: 0,
      },
      transform: {
        scale: isOverlay ? 0.52 : 1.0,
        pos_x: isOverlay ? 0 : 0,
        pos_y: isOverlay ? 0 : 0,
        rotation: 0,
        flip_horizontal: false,
        fit_mode: 'contain',
      },
    }
    const rank = videoTrackRank(track)
    get().mutateProject((p) => ({
      ...p,
      video_track_count: Math.max(getVideoTrackCount(p), rank),
      clips: [...p.clips, clip],
    }))
    set({
      ...EMPTY_MULTI_SELECTION,
      selectedClipId: newId,
      selectedClipIds: [newId],
      selectedSubtitleId: null,
      selectedBgmId: null,
      selectedVoiceoverId: null,
      selectedAdjustmentId: null,
      selectedEffectId: null,
      selectedStickerId: null,
      selectedOverlayId: null,
      previewMode: 'timeline',
      playhead: tlStart,
      isPlaying: false,
      inspectorTab: asset.media_type === 'image' ? 'video' : get().inspectorTab,
    })
    const rangeTxt =
      customStart !== undefined || customEnd !== undefined
        ? ` (${(sEnd - sStart).toFixed(1)}s 选区)`
        : ''
    get().showToast(`已添加到 ${track === 'V1' ? 'V1 主轨' : `${track} 画中画轨`}${rangeTxt}`, 'success')
  },

  addVideoTrack: () => {
    const cur = get().project
    if (!cur) return 'V2'
    const count = getVideoTrackCount(cur)
    if (count >= 8) {
      get().showToast('最多支持 8 条视频轨道 (V1-V8)', 'info')
      return `V${count}`
    }
    const nextName = `V${count + 1}`
    get().mutateProject((p) => ({ ...p, video_track_count: count + 1 }))
    get().showToast(`已新增独立视频轨 ${nextName}`, 'success')
    return nextName
  },

  removeVideoTrack: (trackName) => {
    const cur = get().project
    if (!cur || trackName === 'V1') return
    const targetRank = videoTrackRank(trackName)
    const curCount = getVideoTrackCount(cur)
    if (curCount <= 1) return
    get().mutateProject((p) => ({
      ...p,
      video_track_count: Math.max(1, curCount - 1),
      clips: p.clips
        .filter((c) => c.track !== trackName)
        .map((c) => {
          const r = videoTrackRank(c.track)
          return r > targetRank ? { ...c, track: `V${r - 1}` } : c
        }),
    }))
    get().showToast(`已移除视频轨 ${trackName}`, 'info')
  },

  moveOverlayClip: (clipId, newStart, newTrack, skipHistory = false) => {
    const ns = Math.round(Math.max(0, newStart) * 1000) / 1000
    get().mutateProject(
      (p) => {
        const rank = newTrack ? videoTrackRank(newTrack) : 2
        const nextCount = newTrack ? Math.max(getVideoTrackCount(p), Math.min(8, rank)) : p.video_track_count
        return {
          ...p,
          video_track_count: nextCount,
          clips: p.clips.map((c) => {
            if (c.id !== clipId) return c
            const targetTr = newTrack || c.track
            return {
              ...c,
              track: targetTr,
              timeline_start: targetTr === 'V1' ? c.timeline_start : ns,
            }
          }),
        }
      },
      skipHistory,
    )
  },

  addAudioTrack: () => {
    const cur = get().project
    if (!cur) return 0
    const count = getAudioTrackCount(cur)
    if (count >= 8) {
      get().showToast('最多支持 8 条独立音频轨道 (A1-A8)', 'info')
      return count - 1
    }
    get().mutateProject((p) => ({ ...p, audio_track_count: count + 1 }))
    get().showToast(`已新增独立音频轨 A${count + 1}`, 'success')
    return count
  },

  removeAudioTrack: (trackIndex) => {
    const cur = get().project
    if (!cur || trackIndex <= 0) return
    const curCount = getAudioTrackCount(cur)
    get().mutateProject((p) => ({
      ...p,
      audio_track_count: Math.max(1, curCount - 1),
      bgm_clips: p.bgm_clips
        .filter((b) => (b.track_index ?? 0) !== trackIndex)
        .map((b) => ((b.track_index ?? 0) > trackIndex ? { ...b, track_index: (b.track_index ?? 0) - 1 } : b)),
      voiceover_clips: (p.voiceover_clips || [])
        .filter((v) => (v.track_index ?? 1) !== trackIndex)
        .map((v) => ((v.track_index ?? 1) > trackIndex ? { ...v, track_index: (v.track_index ?? 1) - 1 } : v)),
    }))
    get().showToast(`已移除音频轨 A${trackIndex + 1}`, 'info')
  },

  moveBgmClip: (bgmId, newStart, newTrackIndex, skipHistory = false) => {
    const ns = Math.round(Math.max(0, newStart) * 1000) / 1000
    get().mutateProject(
      (p) => {
        const ti = newTrackIndex !== undefined ? Math.max(0, Math.min(7, newTrackIndex)) : undefined
        const nextCount = ti !== undefined ? Math.max(getAudioTrackCount(p), ti + 1) : p.audio_track_count
        return {
          ...p,
          audio_track_count: nextCount,
          bgm_clips: p.bgm_clips.map((b) =>
            b.id === bgmId
              ? { ...b, timeline_start: ns, track_index: ti !== undefined ? ti : (b.track_index ?? 0) }
              : b,
          ),
        }
      },
      skipHistory,
    )
  },

  trimBgmClip: (bgmId, sourceStart, sourceEnd, timelineStart, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        bgm_clips: p.bgm_clips.map((b) => {
          if (b.id !== bgmId) return b
          const ss = Math.round(Math.max(0, Math.min(sourceStart, b.duration - 0.15)) * 1000) / 1000
          const se = Math.round(Math.max(ss + 0.15, Math.min(b.duration, sourceEnd)) * 1000) / 1000
          return {
            ...b,
            source_start: ss,
            source_end: se,
            timeline_start: timelineStart !== undefined ? Math.round(Math.max(0, timelineStart) * 1000) / 1000 : b.timeline_start,
          }
        }),
      }),
      skipHistory,
    ),

  splitBgmAtTime: (bgmId, timelineTime) => {
    const cur = get().project
    if (!cur) return
    const bgm = cur.bgm_clips.find((b) => b.id === bgmId)
    if (!bgm) return
    if (get().trackLocks[`A${(bgm.track_index ?? 0) + 1}`]) {
      get().showToast('该音频轨道已锁定', 'info')
      return
    }
    const spd = Math.max(0.2, bgm.speed ?? 1)
    const sStart = bgm.source_start || 0
    const sEnd = bgm.source_end > sStart ? bgm.source_end : bgm.duration
    const local = timelineTime - bgm.timeline_start
    const tlDur = (sEnd - sStart) / spd
    if (local < 0.1 || tlDur - local < 0.1) {
      get().showToast('切点过于靠近音频边缘，无法分割', 'info')
      return
    }
    const splitSrc = Math.round((sStart + local * spd) * 1000) / 1000
    const rightId = `bgm_${Math.random().toString(36).slice(2, 10)}`
    get().mutateProject((p) => {
      const idx = p.bgm_clips.findIndex((b) => b.id === bgmId)
      if (idx < 0) return p
      const left = { ...p.bgm_clips[idx], source_end: splitSrc, fade_out: 0 }
      const right = {
        ...JSON.parse(JSON.stringify(p.bgm_clips[idx])),
        id: rightId,
        source_start: splitSrc,
        source_end: sEnd,
        timeline_start: Math.round(timelineTime * 1000) / 1000,
        fade_in: 0,
      }
      const arr = [...p.bgm_clips]
      arr.splice(idx, 1, left, right)
      return { ...p, bgm_clips: arr }
    })
    const wf = get().waveforms[bgmId]
    if (wf) {
      set((s) => ({ waveforms: { ...s.waveforms, [rightId]: wf } }))
    }
    get().selectBgm(rightId)
    get().showToast('已分割音频片段', 'success')
  },

  duplicateBgmClip: (bgmId) => {
    const cur = get().project
    if (!cur) return
    const bgm = cur.bgm_clips.find((b) => b.id === bgmId)
    if (!bgm) return
    const spd = Math.max(0.2, bgm.speed ?? 1)
    const sStart = bgm.source_start || 0
    const sEnd = bgm.source_end > sStart ? bgm.source_end : bgm.duration
    const dur = Math.max(0.2, (sEnd - sStart) / spd)
    const newId = `bgm_${Math.random().toString(36).slice(2, 10)}`
    get().mutateProject((p) => ({
      ...p,
      bgm_clips: [
        ...p.bgm_clips,
        {
          ...JSON.parse(JSON.stringify(bgm)),
          id: newId,
          timeline_start: Math.round((bgm.timeline_start + dur + 0.1) * 1000) / 1000,
        },
      ],
    }))
    const wf = get().waveforms[bgmId]
    if (wf) set((s) => ({ waveforms: { ...s.waveforms, [newId]: wf } }))
    get().selectBgm(newId)
    get().showToast('已复制音频片段', 'success')
  },

  moveVoiceoverClip: (voId, newStart, newTrackIndex, skipHistory = false) => {
    const ns = Math.round(Math.max(0, newStart) * 1000) / 1000
    get().mutateProject(
      (p) => {
        const ti = newTrackIndex !== undefined ? Math.max(0, Math.min(7, newTrackIndex)) : undefined
        const nextCount = ti !== undefined ? Math.max(getAudioTrackCount(p), ti + 1) : p.audio_track_count
        return {
          ...p,
          audio_track_count: nextCount,
          voiceover_clips: (p.voiceover_clips || []).map((v) =>
            v.id === voId
              ? { ...v, timeline_start: ns, track_index: ti !== undefined ? ti : (v.track_index ?? 1) }
              : v,
          ),
        }
      },
      skipHistory,
    )
  },

  splitVoiceoverAtTime: (voId, timelineTime) => {
    const cur = get().project
    if (!cur) return
    const vo = (cur.voiceover_clips || []).find((v) => v.id === voId)
    if (!vo) return
    if (get().trackLocks[`A${(vo.track_index ?? 1) + 1}`]) {
      get().showToast('该旁白轨道已锁定', 'info')
      return
    }
    const spd = Math.max(0.2, vo.speed ?? 1)
    const sStart = vo.source_start ?? 0
    const sEnd = vo.source_end && vo.source_end > sStart ? vo.source_end : vo.duration
    const local = timelineTime - vo.timeline_start
    const tlDur = (sEnd - sStart) / spd
    if (local < 0.1 || tlDur - local < 0.1) {
      get().showToast('切点过于靠近旁白边缘，无法分割', 'info')
      return
    }
    const splitSrc = Math.round((sStart + local * spd) * 1000) / 1000
    const rightId = `vo_${Math.random().toString(36).slice(2, 10)}`
    get().mutateProject((p) => {
      const list = [...(p.voiceover_clips || [])]
      const idx = list.findIndex((v) => v.id === voId)
      if (idx < 0) return p
      const left = { ...list[idx], source_start: sStart, source_end: splitSrc }
      const right = {
        ...JSON.parse(JSON.stringify(list[idx])),
        id: rightId,
        source_start: splitSrc,
        source_end: sEnd,
        timeline_start: Math.round(timelineTime * 1000) / 1000,
      }
      list.splice(idx, 1, left, right)
      return { ...p, voiceover_clips: list }
    })
    get().selectVoiceover(rightId)
    get().showToast('已分割旁白音频', 'success')
  },

  extractClipAudioToTrack: async (clipId, kind = 'original') => {
    const cur = get().project
    if (!cur) return
    try {
      await api.saveProject(cur)
      get().showToast('正在从视频片段分离音频到独立音频轨...', 'info')
      // Find first available track index (prefer A1 if empty, else next free)
      const count = getAudioTrackCount(cur)
      const targetTrack = Math.min(7, count > 1 ? 1 : 0)
      const res = await api.extractClipAudio(cur.id, clipId, kind, targetTrack)
      get().pushUndoSnapshot()
      res.project.clips = recomputeV1(res.project.clips)
      set({ project: res.project, saveStatus: 'saved' })
      for (const b of res.project.bgm_clips || []) {
        if (b.waveform_url && !get().waveforms[b.id]) {
          get().loadWaveform(b.id, b.waveform_url)
        }
      }
      get().showToast(`已分离音频到独立音频轨 A${targetTrack + 1}（原视频片段已自动静音）`, 'success')
    } catch (e) {
      get().showToast(`分离音频失败: ${String(e)}`, 'error')
    }
  },

  addAdjustmentClip: (startTime, duration = 6.0) => {
    const st = get()
    const proj = st.project
    if (!proj) return ''
    const s = Math.round(Math.max(0, startTime !== undefined ? startTime : st.playhead) * 1000) / 1000
    const id = `adj_${Math.random().toString(36).slice(2, 8)}`
    const idx = (proj.adjustment_clips || []).length + 1
    const adj: AdjustmentClip = {
      id,
      name: `调节 ${idx}`,
      timeline_start: s,
      duration: Math.max(0.5, duration),
      track_index: 0,
      color: {
        lut_id: null,
        lut_enabled: false,
        lut_intensity: 1.0,
        brightness: 0,
        contrast: 1.0,
        saturation: 1.0,
        temperature: 0,
        filter_preset: 'none',
      },
      disabled: false,
    }
    get().mutateProject((p) => ({
      ...p,
      adjustment_clips: [...(p.adjustment_clips || []), adj],
    }))
    get().selectAdjustment(id)
    get().showToast(`已在 ${s.toFixed(1)}s 添加调节层「${adj.name}」（右侧可统一调色/套 LUT）`, 'success')
    return id
  },

  updateAdjustmentClip: (id, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        adjustment_clips: (p.adjustment_clips || []).map((a) => (a.id === id ? { ...a, ...patch } : a)),
      }),
      skipHistory,
    ),

  updateAdjustmentColor: (id, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        adjustment_clips: (p.adjustment_clips || []).map((a) =>
          a.id === id ? { ...a, color: { ...a.color, ...patch } } : a,
        ),
      }),
      skipHistory,
    ),

  deleteAdjustmentClip: (id) => {
    get().mutateProject((p) => ({
      ...p,
      adjustment_clips: (p.adjustment_clips || []).filter((a) => a.id !== id),
    }))
    if (get().selectedAdjustmentId === id) set({ selectedAdjustmentId: null })
    get().showToast('已删除调节层', 'info')
  },

  createSequence: (name) => {
    const cur = get().project
    if (!cur) return
    const curSeqId = cur.active_sequence_id || 'seq_main'
    const curSeqName = cur.active_sequence_name || '时间线01'
    const existing = cur.sequences || []
    const snapCur = cloneState(cur)
    const currentSnapshot = {
      id: curSeqId,
      name: curSeqName,
      clips: snapCur.clips,
      bgm_clips: snapCur.bgm_clips,
      voiceover_clips: snapCur.voiceover_clips || [],
      text_overlays: snapCur.text_overlays || [],
      adjustment_clips: snapCur.adjustment_clips || [],
      effect_clips: snapCur.effect_clips || [],
      sticker_clips: snapCur.sticker_clips || [],
      markers: snapCur.markers || [],
      subtitles: snapCur.subtitles,
      video_track_count: getVideoTrackCount(cur),
      audio_track_count: getAudioTrackCount(cur),
      subtitle_track_count: getSubtitleTrackCount(cur),
    }
    const mergedSeqs = existing.some((s) => s.id === curSeqId)
      ? existing.map((s) => (s.id === curSeqId ? currentSnapshot : s))
      : [currentSnapshot, ...existing]
    const nextNum = mergedSeqs.length + 1
    const newId = `seq_${Math.random().toString(36).slice(2, 8)}`
    const newName = (name || '').trim() || `时间线${String(nextNum).padStart(2, '0')}`
    const newSeq = {
      id: newId,
      name: newName,
      clips: [],
      bgm_clips: [],
      voiceover_clips: [],
      text_overlays: [],
      adjustment_clips: [],
      effect_clips: [],
      sticker_clips: [],
      markers: [],
      subtitles: [],
      video_track_count: 2,
      audio_track_count: 2,
      subtitle_track_count: 1,
    }
    get().mutateProject((p) => ({
      ...p,
      active_sequence_id: newId,
      active_sequence_name: newName,
      sequences: [...mergedSeqs, newSeq],
      clips: [],
      bgm_clips: [],
      voiceover_clips: [],
      text_overlays: [],
      adjustment_clips: [],
      effect_clips: [],
      sticker_clips: [],
      markers: [],
      subtitles: [],
      video_track_count: 2,
      audio_track_count: 2,
      subtitle_track_count: 1,
    }))
    set({
      ...EMPTY_MULTI_SELECTION,
      playhead: 0,
      isPlaying: false,
      timelineIn: null,
      timelineOut: null,
      selectedClipId: null,
      selectedSubtitleId: null,
      selectedBgmId: null,
      selectedVoiceoverId: null,
      selectedAdjustmentId: null,
      selectedEffectId: null,
      selectedStickerId: null,
      selectedOverlayId: null,
    })
    get().showToast(`已新建并切换到「${newName}」`, 'success')
  },

  switchSequence: (seqId) => {
    const cur = get().project
    if (!cur) return
    const curSeqId = cur.active_sequence_id || 'seq_main'
    if (curSeqId === seqId) return
    const existing = cur.sequences || []
    const target = existing.find((s) => s.id === seqId)
    if (!target) return
    const snapCur = cloneState(cur)
    const curSnap = {
      id: curSeqId,
      name: cur.active_sequence_name || '时间线01',
      clips: snapCur.clips,
      bgm_clips: snapCur.bgm_clips,
      voiceover_clips: snapCur.voiceover_clips || [],
      text_overlays: snapCur.text_overlays || [],
      adjustment_clips: snapCur.adjustment_clips || [],
      effect_clips: snapCur.effect_clips || [],
      sticker_clips: snapCur.sticker_clips || [],
      markers: snapCur.markers || [],
      subtitles: snapCur.subtitles,
      video_track_count: getVideoTrackCount(cur),
      audio_track_count: getAudioTrackCount(cur),
      subtitle_track_count: getSubtitleTrackCount(cur),
    }
    const updatedSeqs = existing.some((s) => s.id === curSeqId)
      ? existing.map((s) => (s.id === curSeqId ? curSnap : s))
      : [curSnap, ...existing]
    const loaded = JSON.parse(JSON.stringify(target))
    const firstClipId = loaded.clips?.[0]?.id ?? null
    get().mutateProject((p) => ({
      ...p,
      active_sequence_id: loaded.id,
      active_sequence_name: loaded.name,
      sequences: updatedSeqs,
      clips: loaded.clips || [],
      bgm_clips: loaded.bgm_clips || [],
      voiceover_clips: loaded.voiceover_clips || [],
      text_overlays: loaded.text_overlays || [],
      adjustment_clips: loaded.adjustment_clips || [],
      effect_clips: loaded.effect_clips || [],
      sticker_clips: loaded.sticker_clips || [],
      markers: loaded.markers || [],
      subtitles: loaded.subtitles || [],
      video_track_count: loaded.video_track_count || 2,
      audio_track_count: loaded.audio_track_count || 2,
      subtitle_track_count: loaded.subtitle_track_count || 1,
    }))
    set({
      ...EMPTY_MULTI_SELECTION,
      playhead: 0,
      isPlaying: false,
      timelineIn: null,
      timelineOut: null,
      selectedClipId: firstClipId,
      selectedClipIds: firstClipId ? [firstClipId] : [],
      selectedSubtitleId: null,
      selectedBgmId: null,
      selectedVoiceoverId: null,
      selectedAdjustmentId: null,
      selectedEffectId: null,
      selectedStickerId: null,
      selectedOverlayId: null,
    })
    get().showToast(`已切换到「${loaded.name}」`, 'info')
  },

  renameSequence: (seqId, name) => {
    const clean = name.trim()
    if (!clean) return
    get().mutateProject((p) => {
      const curId = p.active_sequence_id || 'seq_main'
      return {
        ...p,
        active_sequence_name: curId === seqId ? clean : p.active_sequence_name,
        sequences: (p.sequences || []).map((s) => (s.id === seqId ? { ...s, name: clean } : s)),
      }
    })
  },

  duplicateSequence: (seqId) => {
    const cur = get().project
    if (!cur) return
    const curId = cur.active_sequence_id || 'seq_main'
    const existing = cur.sequences || []
    const src =
      seqId === curId
        ? {
            id: curId,
            name: cur.active_sequence_name || '时间线01',
            clips: cur.clips,
            bgm_clips: cur.bgm_clips,
            voiceover_clips: cur.voiceover_clips || [],
            text_overlays: cur.text_overlays || [],
            adjustment_clips: cur.adjustment_clips || [],
            effect_clips: cur.effect_clips || [],
            sticker_clips: cur.sticker_clips || [],
            markers: cur.markers || [],
            subtitles: cur.subtitles,
            video_track_count: getVideoTrackCount(cur),
            audio_track_count: getAudioTrackCount(cur),
            subtitle_track_count: getSubtitleTrackCount(cur),
          }
        : existing.find((s) => s.id === seqId)
    if (!src) return
    const copyId = `seq_${Math.random().toString(36).slice(2, 8)}`
    const copySeq = { ...JSON.parse(JSON.stringify(src)), id: copyId, name: `${src.name} 副本` }
    const baseList = existing.some((s) => s.id === curId) ? existing : [src, ...existing.filter((s) => s.id !== curId)]
    get().mutateProject((p) => ({
      ...p,
      sequences: [...baseList, copySeq],
    }))
    get().switchSequence(copyId)
  },

  deleteSequence: (seqId) => {
    const cur = get().project
    if (!cur) return
    const existing = cur.sequences || []
    if (existing.length <= 1) {
      get().showToast('至少保留一条主时间线', 'info')
      return
    }
    const remaining = existing.filter((s) => s.id !== seqId)
    if (!remaining.length) return
    if ((cur.active_sequence_id || 'seq_main') === seqId) {
      get().switchSequence(remaining[0].id)
    }
    get().mutateProject((p) => ({
      ...p,
      sequences: (p.sequences || []).filter((s) => s.id !== seqId),
    }))
    get().showToast('已删除时间线标签', 'info')
  },

  setAssetTag: (assetId, tag) =>
    get().mutateProject((p) => ({
      ...p,
      assets: p.assets.map((a) => (a.id === assetId ? { ...a, tag } : a)),
    })),

  toggleAssetAmbientProtected: (assetId) => {
    let nextVal = false
    get().mutateProject((p) => ({
      ...p,
      assets: p.assets.map((a) => {
        if (a.id !== assetId) return a
        nextVal = !a.ambient_protected
        return { ...a, ambient_protected: nextVal }
      }),
      clips: p.clips.map((c) => (c.asset_id === assetId ? { ...c, ambient_protected: nextVal } : c)),
    }))
    get().showToast(
      nextVal ? '已开启环境声/空镜保护（自动去静音和查NG将跳过此素材）' : '已取消环境声保护',
      'info',
    )
  },

  toggleClipAmbientProtected: (clipId) => {
    let nextVal = false
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        if (c.id !== clipId) return c
        nextVal = !c.ambient_protected
        return { ...c, ambient_protected: nextVal }
      }),
    }))
    get().showToast(
      nextVal ? '已保护此片段原声/空镜（避免被口播自动清理误删）' : '已取消片段环境声保护',
      'info',
    )
  },

  updateAssetCreationTime: (assetId, creationTime) =>
    get().mutateProject((p) => ({
      ...p,
      assets: p.assets.map((a) => (a.id === assetId ? { ...a, creation_time: creationTime } : a)),
    })),

  buildRoughCutFromKept: (inNewSequence = false) => {
    const cur = get().project
    if (!cur) return
    const kept = cur.assets
      .filter((a) => a.tag !== 'reject' && !a.source_missing)
      .sort((a, b) => (a.creation_time || a.name).localeCompare(b.creation_time || b.name))
    if (!kept.length) {
      get().showToast('没有可编排的非废片素材', 'info')
      return
    }
    if (inNewSequence) {
      get().createSequence('粗剪序列')
    }
    get().mutateProject((p) => {
      const others = p.clips.filter((c) => c.track !== 'V1')
      const v1: TimelineClip[] = kept.map((a) => {
        const lutId = a.default_lut_id ?? p.device_lut_rules[a.device_type] ?? null
        return {
          id: `clip_${Math.random().toString(36).slice(2, 10)}`,
          asset_id: a.id,
          track: 'V1',
          source_start: 0,
          source_end: a.media_type === 'image' ? 4.0 : Math.max(0.5, a.duration),
          timeline_start: 0,
          speed: 1.0,
          disabled: false,
          is_silence: false,
          ambient_protected: Boolean(a.ambient_protected),
          audio: {
            mode: 'original',
            vocals_volume: 1.0,
            background_volume: 1.0,
            fade_in: 0,
            fade_out: 0,
            mute_on_speedup: true,
          },
          color: {
            lut_id: lutId,
            lut_enabled: Boolean(lutId),
            lut_intensity: 1.0,
            brightness: 0,
            contrast: 1,
            saturation: 1,
            temperature: 0,
          },
          transform: {
            scale: 1,
            pos_x: 0,
            pos_y: 0,
            rotation: 0,
            flip_horizontal: false,
            fit_mode: 'contain',
          },
        }
      })
      return { ...p, clips: [...v1, ...others] }
    })
    get().showToast(`已按拍摄时间由 ${kept.length} 段保留素材搭建初版粗剪时间线（可 Ctrl+Z 撤销）`, 'success')
  },

  buildHighlightRoughCut: (shots, inNewSequence = false) => {
    const cur = get().project
    if (!cur || !shots.length) return
    if (inNewSequence) {
      get().createSequence('高光快剪序列')
    }
    get().mutateProject((p) => {
      const others = p.clips.filter((c) => c.track !== 'V1')
      const v1: TimelineClip[] = []
      for (const sh of shots) {
        const a = p.assets.find((x) => x.id === sh.asset_id)
        if (!a) continue
        const lutId = a.default_lut_id ?? p.device_lut_rules[a.device_type] ?? null
        v1.push({
          id: `clip_hl_${Math.random().toString(36).slice(2, 9)}`,
          asset_id: a.id,
          track: 'V1',
          source_start: Math.max(0, sh.source_start),
          source_end: Math.min(a.duration, Math.max(sh.source_start + 0.5, sh.source_end)),
          timeline_start: 0,
          speed: 1.0,
          disabled: false,
          is_silence: false,
          ambient_protected: Boolean(a.ambient_protected),
          audio: {
            mode: 'original',
            vocals_volume: 1.0,
            background_volume: 1.0,
            fade_in: 0,
            fade_out: 0,
            mute_on_speedup: true,
          },
          color: {
            lut_id: lutId,
            lut_enabled: Boolean(lutId),
            lut_intensity: 1.0,
            brightness: 0,
            contrast: 1,
            saturation: 1,
            temperature: 0,
          },
          transform: {
            scale: 1,
            pos_x: 0,
            pos_y: 0,
            rotation: 0,
            flip_horizontal: false,
            fit_mode: 'contain',
          },
        })
      }
      return { ...p, clips: [...v1, ...others] }
    })
    get().showToast(`已用 ${shots.length} 段 AI 精彩镜头生成高光粗剪（可 Ctrl+Z 撤回）`, 'success')
  },

  replaceClipAsset: (clipId, newAssetId) => {
    const cur = get().project
    if (!cur) return
    const asset = cur.assets.find((a) => a.id === newAssetId)
    if (!asset) return
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        if (c.id !== clipId) return c
        const origDur = Math.max(0.4, c.source_end - c.source_start)
        return {
          ...c,
          asset_id: asset.id,
          source_start: 0,
          source_end: Math.min(asset.duration, origDur),
        }
      }),
    }))
    get().showToast(`已替换为素材「${asset.name}」（完整保留原调色、变速与位置）`, 'success')
  },

  updateClipToneCurve: (clipId, points, skipHistory = false) =>
    get().updateClipToneCurveChannel(clipId, 'master', points, skipHistory),

  updateClipToneCurveChannel: (clipId, channel, points, skipHistory = false) => {
    const field =
      channel === 'r'
        ? 'tone_curve_r'
        : channel === 'g'
          ? 'tone_curve_g'
          : channel === 'b'
            ? 'tone_curve_b'
            : 'tone_curve'
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) =>
          c.id === clipId ? { ...c, color: { ...c.color, [field]: points } } : c,
        ),
      }),
      skipHistory,
    )
  },

  addOverlayFromPreset: (preset) => {
    const t = Math.round(get().playhead * 100) / 100
    const overlay: TextOverlay = {
      id: `ov_${Math.random().toString(36).slice(2, 8)}`,
      style: preset.style || 'location_badge',
      text: preset.text || '个人包装标题',
      subtext: preset.subtext || '',
      timeline_start: t,
      duration: preset.duration || 4.0,
      pos_x: preset.pos_x ?? 0.06,
      pos_y: preset.pos_y ?? 0.08,
      color: preset.color || '#FFFFFF',
      bg_color: preset.bg_color || 'rgba(0,0,0,0.62)',
      font_size: preset.font_size || 34,
    }
    get().mutateProject((p) => ({
      ...p,
      text_overlays: [...(p.text_overlays || []), overlay],
    }))
    get().showToast('已套用个人包装贴片预设', 'success')
  },

  restoreBackupForCurrentProject: async (filename?: string) => {
    const cur = get().project
    if (!cur) return
    if (saveTimer) {
      window.clearTimeout(saveTimer)
      saveTimer = null
    }
    try {
      const res = filename
        ? await api.restoreBackupFile(cur.id, filename)
        : await api.restoreProjectBackup(cur.id)
      const proj = res.project
      const mag = proj.magnet_enabled ?? true
      proj.clips = recomputeV1(proj.clips, mag)
      set({ project: proj, magnetEnabled: mag, saveStatus: 'saved' })
      get().showToast('已恢复选定的工程历史备份快照', 'success')
    } catch (e) {
      get().showToast(`恢复备份失败: ${String(e)}`, 'error')
    }
  },

  sortClipsByCreationTime: () => {
    get().mutateProject((p) => {
      const assetOrder = new Map<string, string>()
      p.assets.forEach((a) => assetOrder.set(a.id, a.creation_time || a.name))
      const v1 = p.clips.filter((c) => c.track === 'V1')
      const others = p.clips.filter((c) => c.track !== 'V1')
      v1.sort((a, b) => {
        const ta = assetOrder.get(a.asset_id) || ''
        const tb = assetOrder.get(b.asset_id) || ''
        if (ta !== tb) return ta.localeCompare(tb)
        return a.source_start - b.source_start
      })
      return { ...p, clips: [...v1, ...others] }
    })
    get().showToast('已按拍摄时间重新排序主轨片段', 'success')
  },

  splitClipAtTimelineTime: (clipId, timelineTime) => {
    const { project, trackLocks } = get()
    if (!project) return
    const clip = project.clips.find((c) => c.id === clipId && !c.disabled)
    if (!clip) return
    if (trackLocks[clip.track]) {
      get().showToast(`轨道 ${clip.track} 已锁定，无法分割`, 'info')
      return
    }
    const local = timelineTime - clip.timeline_start
    const dur = clipDuration(clip)
    if (local < 0.08 || dur - local < 0.08) {
      get().showToast('切点过于靠近片段边缘，无法分割', 'info')
      return
    }
    const info = timelineOffsetToSourceInfo(clip, local)
    const splitPt = Math.round((clip.source_start + info.sourceOffset) * 1000) / 1000
    const rightId = `clip_${Math.random().toString(36).slice(2, 10)}`
    const hasCurve = clipHasSpeedCurve(clip)
    const [leftCurve, rightCurve] = hasCurve ? splitSpeedCurveAt(clip.speed_curve, info.progressU) : [[], []]
    get().mutateProject((p) => {
      const idx = p.clips.findIndex((c) => c.id === clip.id)
      if (idx < 0) return p
      const srcClip = p.clips[idx]
      const left: TimelineClip = {
        ...srcClip,
        source_end: splitPt,
        ...(hasCurve ? { speed_curve_preset: 'custom', speed_curve: leftCurve } : {}),
      }
      const right: TimelineClip = {
        ...JSON.parse(JSON.stringify(srcClip)),
        id: rightId,
        source_start: splitPt,
        timeline_start: srcClip.track !== 'V1' ? Math.round(timelineTime * 1000) / 1000 : Math.round(timelineTime * 1000) / 1000,
        transition_in: undefined,
        ...(hasCurve ? { speed_curve_preset: 'custom', speed_curve: rightCurve } : {}),
      }
      const nextClips = [...p.clips]
      nextClips.splice(idx, 1, left, right)
      return { ...p, clips: nextClips }
    })
    set({ selectedClipId: rightId, selectedClipIds: [rightId] })
  },

  splitAtPlayhead: () => {
    const { project, playhead, selectedClipId, selectedBgmId, selectedVoiceoverId, trackLocks } = get()
    if (!project) return
    if (selectedBgmId) {
      const bgm = project.bgm_clips.find((b) => b.id === selectedBgmId)
      if (bgm && !trackLocks[`A${(bgm.track_index ?? 0) + 1}`]) {
        get().splitBgmAtTime(bgm.id, playhead)
        return
      }
    }
    if (selectedVoiceoverId) {
      const vo = (project.voiceover_clips || []).find((v) => v.id === selectedVoiceoverId)
      if (vo && !trackLocks[`A${(vo.track_index ?? 1) + 1}`]) {
        get().splitVoiceoverAtTime(vo.id, playhead)
        return
      }
    }
    if (selectedClipId) {
      const sel = project.clips.find((c) => c.id === selectedClipId && !c.disabled)
      if (sel && !trackLocks[sel.track]) {
        const dur = clipDuration(sel)
        if (playhead > sel.timeline_start + 0.08 && playhead < sel.timeline_start + dur - 0.08) {
          get().splitClipAtTimelineTime(sel.id, playhead)
          return
        }
      }
    }
    const hit = findActiveV1AtTime(project.clips, playhead)
    if (hit && !trackLocks['V1']) {
      get().splitClipAtTimelineTime(hit.clip.id, playhead)
    }
  },

  splitAllTracksAtPlayhead: () => {
    const { project, playhead, trackLocks } = get()
    if (!project) return
    let count = 0
    get().mutateProject((p) => {
      const next: TimelineClip[] = []
      for (const c of p.clips) {
        if (c.disabled || trackLocks[c.track]) {
          next.push(c)
          continue
        }
        const dur = clipDuration(c)
        const local = playhead - c.timeline_start
        if (local > 0.08 && dur - local > 0.08) {
          const info = timelineOffsetToSourceInfo(c, local)
          const splitPt = Math.round((c.source_start + info.sourceOffset) * 1000) / 1000
          const hasCurve = clipHasSpeedCurve(c)
          const [leftCurve, rightCurve] = hasCurve ? splitSpeedCurveAt(c.speed_curve, info.progressU) : [[], []]
          next.push({
            ...c,
            source_end: splitPt,
            ...(hasCurve ? { speed_curve_preset: 'custom', speed_curve: leftCurve } : {}),
          })
          next.push({
            ...JSON.parse(JSON.stringify(c)),
            id: `clip_${Math.random().toString(36).slice(2, 10)}`,
            source_start: splitPt,
            timeline_start: Math.round(playhead * 1000) / 1000,
            transition_in: undefined,
            ...(hasCurve ? { speed_curve_preset: 'custom', speed_curve: rightCurve } : {}),
          })
          count++
        } else {
          next.push(c)
        }
      }
      const nextBgms = []
      for (const b of p.bgm_clips) {
        const tKey = `A${(b.track_index ?? 0) + 1}`
        const spd = Math.max(0.2, b.speed ?? 1)
        const s0 = b.source_start || 0
        const s1 = b.source_end > s0 ? b.source_end : b.duration
        const tlDur = (s1 - s0) / spd
        const local = playhead - b.timeline_start
        if (!trackLocks[tKey] && local > 0.1 && tlDur - local > 0.1) {
          const mid = Math.round((s0 + local * spd) * 1000) / 1000
          nextBgms.push({ ...b, source_end: mid, fade_out: 0 })
          nextBgms.push({
            ...JSON.parse(JSON.stringify(b)),
            id: `bgm_${Math.random().toString(36).slice(2, 10)}`,
            source_start: mid,
            source_end: s1,
            timeline_start: Math.round(playhead * 1000) / 1000,
            fade_in: 0,
          })
          count++
        } else {
          nextBgms.push(b)
        }
      }
      const nextVos = []
      for (const v of p.voiceover_clips || []) {
        const tKey = `A${(v.track_index ?? 1) + 1}`
        const spd = Math.max(0.2, v.speed ?? 1)
        const s0 = v.source_start ?? 0
        const s1 = v.source_end && v.source_end > s0 ? v.source_end : v.duration
        const tlDur = (s1 - s0) / spd
        const local = playhead - v.timeline_start
        if (!trackLocks[tKey] && local > 0.1 && tlDur - local > 0.1) {
          const mid = Math.round((s0 + local * spd) * 1000) / 1000
          nextVos.push({ ...v, source_start: s0, source_end: mid })
          nextVos.push({
            ...JSON.parse(JSON.stringify(v)),
            id: `vo_${Math.random().toString(36).slice(2, 10)}`,
            source_start: mid,
            source_end: s1,
            timeline_start: Math.round(playhead * 1000) / 1000,
          })
          count++
        } else {
          nextVos.push(v)
        }
      }
      return { ...p, clips: next, bgm_clips: nextBgms, voiceover_clips: nextVos }
    })
    if (count > 0) {
      get().showToast(`已在播放头位置批量分割 ${count} 个轨道片段 (Ctrl+Shift+B)`, 'success')
    }
  },

  // Jianying 'Q' key: Trim everything to the LEFT of playhead on active clip & ripple!
  trimLeftAtPlayhead: () => {
    const { project, playhead, trackLocks, linkEnabled, magnetEnabled } = get()
    if (!project) return
    if (trackLocks['V1']) {
      get().showToast('V1 主轨已锁定，无法裁剪', 'info')
      return
    }
    const hit = findActiveV1AtTime(project.clips, playhead)
    if (!hit) return
    const { clip, sourceTime, clipLocalTime } = hit
    if (sourceTime - clip.source_start < 0.06 || clip.source_end - sourceTime < 0.08) {
      get().showToast('播放头过近边缘，无法向左裁剪', 'info')
      return
    }
    const newTlPos = clip.timeline_start
    get().mutateProject((p) => {
      const nextClips = p.clips.map((c) =>
        c.id === clip.id ? { ...c, source_start: Math.round(sourceTime * 1000) / 1000 } : c,
      )
      if (linkEnabled && magnetEnabled && clipLocalTime > 0.04) {
        const cutAfter = clip.timeline_start + 0.02
        const shiftT = (t: number) => (t >= cutAfter ? Math.max(0, Math.round((t - clipLocalTime) * 1000) / 1000) : t)
        return {
          ...p,
          clips: nextClips.map((c) => (c.track !== 'V1' ? { ...c, timeline_start: shiftT(c.timeline_start) } : c)),
          bgm_clips: p.bgm_clips.map((b) => ({ ...b, timeline_start: shiftT(b.timeline_start) })),
          voiceover_clips: (p.voiceover_clips || []).map((v) => ({ ...v, timeline_start: shiftT(v.timeline_start) })),
          adjustment_clips: (p.adjustment_clips || []).map((a) => ({ ...a, timeline_start: shiftT(a.timeline_start) })),
          effect_clips: (p.effect_clips || []).map((e) => ({ ...e, timeline_start: shiftT(e.timeline_start) })),
          sticker_clips: (p.sticker_clips || []).map((s) => ({ ...s, timeline_start: shiftT(s.timeline_start) })),
          text_overlays: (p.text_overlays || []).map((o) => ({ ...o, timeline_start: shiftT(o.timeline_start) })),
        }
      }
      return { ...p, clips: nextClips }
    })
    set({ playhead: newTlPos, selectedClipId: clip.id, selectedClipIds: [clip.id] })
    get().showToast('已向左裁剪删除并磁吸闭合 (Q)', 'success')
  },

  // Jianying 'W' key: Trim everything to the RIGHT of playhead on active clip & ripple!
  trimRightAtPlayhead: () => {
    const { project, playhead, trackLocks, linkEnabled, magnetEnabled } = get()
    if (!project) return
    if (trackLocks['V1']) {
      get().showToast('V1 主轨已锁定，无法裁剪', 'info')
      return
    }
    const hit = findActiveV1AtTime(project.clips, playhead)
    if (!hit) return
    const { clip, sourceTime, clipLocalTime } = hit
    const remDur = Math.max(0, clipDuration(clip) - clipLocalTime)
    if (sourceTime - clip.source_start < 0.08 || clip.source_end - sourceTime < 0.06) {
      get().showToast('播放头过近边缘，无法向右裁剪', 'info')
      return
    }
    get().mutateProject((p) => {
      const nextClips = p.clips.map((c) =>
        c.id === clip.id ? { ...c, source_end: Math.round(sourceTime * 1000) / 1000 } : c,
      )
      if (linkEnabled && magnetEnabled && remDur > 0.04) {
        const cutAfter = playhead + 0.02
        const shiftT = (t: number) => (t >= cutAfter ? Math.max(0, Math.round((t - remDur) * 1000) / 1000) : t)
        return {
          ...p,
          clips: nextClips.map((c) => (c.track !== 'V1' ? { ...c, timeline_start: shiftT(c.timeline_start) } : c)),
          bgm_clips: p.bgm_clips.map((b) => ({ ...b, timeline_start: shiftT(b.timeline_start) })),
          voiceover_clips: (p.voiceover_clips || []).map((v) => ({ ...v, timeline_start: shiftT(v.timeline_start) })),
          adjustment_clips: (p.adjustment_clips || []).map((a) => ({ ...a, timeline_start: shiftT(a.timeline_start) })),
          effect_clips: (p.effect_clips || []).map((e) => ({ ...e, timeline_start: shiftT(e.timeline_start) })),
          sticker_clips: (p.sticker_clips || []).map((s) => ({ ...s, timeline_start: shiftT(s.timeline_start) })),
          text_overlays: (p.text_overlays || []).map((o) => ({ ...o, timeline_start: shiftT(o.timeline_start) })),
        }
      }
      return { ...p, clips: nextClips }
    })
    set({ selectedClipId: clip.id, selectedClipIds: [clip.id] })
    get().showToast('已向右裁剪删除并磁吸闭合 (W)', 'success')
  },

  // Jianying Up/Down arrow: jump to previous / next cut boundary or marker
  jumpToCutPoint: (direction) => {
    const { project, playhead } = get()
    if (!project) return
    const pts = new Set<number>([0, getTimelineDuration(project.clips, project)])
    for (const c of project.clips) {
      if (c.track === 'V1' && !c.disabled) {
        pts.add(Math.round(c.timeline_start * 1000) / 1000)
        pts.add(Math.round((c.timeline_start + clipDuration(c)) * 1000) / 1000)
      }
    }
    for (const m of project.markers || []) {
      pts.add(Math.round(m.time * 1000) / 1000)
    }
    const sorted = Array.from(pts).sort((a, b) => a - b)
    if (direction < 0) {
      const prev = [...sorted].reverse().find((t) => t < playhead - 0.04)
      if (prev !== undefined) set({ playhead: prev, isPlaying: false })
    } else {
      const next = sorted.find((t) => t > playhead + 0.04)
      if (next !== undefined) set({ playhead: next, isPlaying: false })
    }
  },

  copySelectedClip: () => {
    const { project, selectedClipId } = get()
    if (!project || !selectedClipId) return
    const clip = project.clips.find((c) => c.id === selectedClipId)
    if (!clip) return
    set({ clipboardClip: JSON.parse(JSON.stringify(clip)) })
    get().showToast('已复制选中片段 (Ctrl+C)', 'info')
  },

  pasteClip: () => {
    const { clipboardClip, selectedClipId, trackLocks } = get()
    if (!clipboardClip) return
    if (trackLocks[clipboardClip.track]) {
      get().showToast(`轨道 ${clipboardClip.track} 已锁定`, 'info')
      return
    }
    const newId = `clip_${Math.random().toString(36).slice(2, 10)}`
    const copy: TimelineClip = {
      ...JSON.parse(JSON.stringify(clipboardClip)),
      id: newId,
      disabled: false,
      timeline_start: clipboardClip.track !== 'V1' ? get().playhead : 0,
    }
    get().mutateProject((p) => {
      const next = [...p.clips]
      const selIdx = selectedClipId ? next.findIndex((c) => c.id === selectedClipId) : -1
      if (selIdx >= 0 && copy.track === 'V1') {
        next.splice(selIdx + 1, 0, copy)
      } else {
        next.push(copy)
      }
      return { ...p, clips: next }
    })
    set({ selectedClipId: newId, selectedClipIds: [newId] })
    get().showToast('已粘贴片段 (Ctrl+V)', 'success')
  },

  duplicateClip: (clipId) => {
    const cur = get().project
    if (!cur) return
    const idx = cur.clips.findIndex((c) => c.id === clipId)
    if (idx < 0) return
    const orig = cur.clips[idx]
    if (get().trackLocks[orig.track]) {
      get().showToast(`轨道 ${orig.track} 已锁定`, 'info')
      return
    }
    const newId = `clip_${Math.random().toString(36).slice(2, 10)}`
    const clone: TimelineClip = {
      ...JSON.parse(JSON.stringify(orig)),
      id: newId,
      timeline_start: orig.track !== 'V1' ? orig.timeline_start + clipDuration(orig) : 0,
    }
    get().mutateProject((p) => {
      const arr = [...p.clips]
      arr.splice(idx + 1, 0, clone)
      return { ...p, clips: arr }
    })
    set({ selectedClipId: newId, selectedClipIds: [newId] })
    get().showToast('已克隆一份片段 (Ctrl+D)', 'success')
  },

  deleteClip: (clipId) => {
    const { linkEnabled, magnetEnabled, trackLocks, project } = get()
    const victimPre = project?.clips.find((c) => c.id === clipId)
    if (victimPre && trackLocks[victimPre.track]) {
      get().showToast(`轨道 ${victimPre.track} 已锁定，无法删除`, 'info')
      return
    }
    get().mutateProject((p) => {
      const victim = p.clips.find((c) => c.id === clipId)
      const nextClipsRaw = p.clips.filter((c) => c.id !== clipId)
      if (victim && victim.track === 'V1' && !victim.disabled && linkEnabled && magnetEnabled) {
        const shift = clipDuration(victim)
        const cutAfter = victim.timeline_start + 0.02
        const shiftT = (t: number) => (t >= cutAfter ? Math.max(0, Math.round((t - shift) * 1000) / 1000) : t)
        return {
          ...p,
          clips: nextClipsRaw.map((c) =>
            c.track !== 'V1' ? { ...c, timeline_start: shiftT(c.timeline_start) } : c,
          ),
          bgm_clips: p.bgm_clips.map((b) => ({ ...b, timeline_start: shiftT(b.timeline_start) })),
          voiceover_clips: (p.voiceover_clips || []).map((v) => ({ ...v, timeline_start: shiftT(v.timeline_start) })),
          adjustment_clips: (p.adjustment_clips || []).map((a) => ({ ...a, timeline_start: shiftT(a.timeline_start) })),
          effect_clips: (p.effect_clips || []).map((e) => ({ ...e, timeline_start: shiftT(e.timeline_start) })),
          sticker_clips: (p.sticker_clips || []).map((s) => ({ ...s, timeline_start: shiftT(s.timeline_start) })),
          text_overlays: (p.text_overlays || []).map((o) => ({ ...o, timeline_start: shiftT(o.timeline_start) })),
          subtitles: p.subtitles.map((sub) =>
            sub.timeline_start != null && sub.timeline_end != null && sub.timeline_start >= cutAfter
              ? {
                  ...sub,
                  timeline_start: shiftT(sub.timeline_start),
                  timeline_end: Math.max(shiftT(sub.timeline_start) + 0.2, shiftT(sub.timeline_end)),
                }
              : sub,
          ),
        }
      }
      return {
        ...p,
        clips: nextClipsRaw,
      }
    })
    if (get().selectedClipId === clipId) {
      set({ selectedClipId: null, selectedClipIds: get().selectedClipIds.filter((x) => x !== clipId) })
    }
  },

  toggleClipDisabled: (clipId) => {
    const clip = get().project?.clips.find((c) => c.id === clipId)
    if (clip && get().trackLocks[clip.track]) {
      get().showToast(`轨道 ${clip.track} 已锁定`, 'info')
      return
    }
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => (c.id === clipId ? { ...c, disabled: !c.disabled } : c)),
    }))
  },

  moveV1Clip: (clipId, direction) => {
    if (get().trackLocks['V1']) {
      get().showToast('V1 主轨已锁定', 'info')
      return
    }
    get().mutateProject((p) => {
      const v1 = p.clips.filter((c) => c.track === 'V1')
      const others = p.clips.filter((c) => c.track !== 'V1')
      const idx = v1.findIndex((c) => c.id === clipId)
      const target = idx + direction
      if (idx < 0 || target < 0 || target >= v1.length) return p
      const arr = [...v1]
      const [item] = arr.splice(idx, 1)
      arr.splice(target, 0, item)
      return { ...p, clips: [...arr, ...others] }
    })
  },

  reorderV1Clips: (fromId, toId) => {
    if (fromId === toId) return
    if (get().trackLocks['V1']) {
      get().showToast('V1 主轨已锁定', 'info')
      return
    }
    get().mutateProject((p) => {
      const v1 = p.clips.filter((c) => c.track === 'V1')
      const others = p.clips.filter((c) => c.track !== 'V1')
      const fromIdx = v1.findIndex((c) => c.id === fromId)
      const toIdx = v1.findIndex((c) => c.id === toId)
      if (fromIdx < 0 || toIdx < 0) return p
      const arr = [...v1]
      const [moved] = arr.splice(fromIdx, 1)
      arr.splice(toIdx, 0, moved)
      return { ...p, clips: [...arr, ...others] }
    })
  },

  trimClip: (clipId, sourceStart, sourceEnd, skipHistory = false) => {
    const clip = get().project?.clips.find((c) => c.id === clipId)
    if (clip && get().trackLocks[clip.track]) return
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) => {
          if (c.id !== clipId) return c
          const asset = p.assets.find((a) => a.id === c.asset_id)
          const maxDur = asset && asset.media_type !== 'image' ? asset.duration : Math.max(60, sourceEnd)
          const s = Math.max(0, Math.min(sourceStart, sourceEnd - 0.1))
          const e = Math.min(maxDur, Math.max(sourceEnd, s + 0.1))
          return {
            ...c,
            source_start: Math.round(s * 1000) / 1000,
            source_end: Math.round(e * 1000) / 1000,
          }
        }),
      }),
      skipHistory,
    )
  },

  updateClipSpeed: (clipId, speed) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) =>
        c.id === clipId
          ? { ...c, speed: Math.max(0.25, Math.min(8.0, speed)), speed_curve_preset: 'none', speed_curve: [] }
          : c,
      ),
    })),

  updateClipSpeedCurve: (clipId, preset, points, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) =>
          c.id === clipId
            ? {
                ...c,
                speed_curve_preset: preset,
                speed_curve: [...points].sort((a, b) => a.x - b.x),
              }
            : c,
        ),
      }),
      skipHistory,
    ),

  updateClipAudio: (clipId, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) => {
          if (c.id !== clipId) return c
          const nextAudio = { ...c.audio, ...patch }
          if (patch.mode === 'vocals_only') {
            nextAudio.vocals_volume = Math.max(nextAudio.vocals_volume, 1.0)
            nextAudio.background_volume = 0.0
          } else if (patch.mode === 'background_only') {
            nextAudio.vocals_volume = 0.0
            nextAudio.background_volume = Math.max(nextAudio.background_volume, 1.0)
          } else if (patch.mode === 'original') {
            nextAudio.vocals_volume = 1.0
            nextAudio.background_volume = 1.0
          }
          return { ...c, audio: nextAudio }
        }),
      }),
      skipHistory,
    ),

  applyAudioModeToAll: (patch) => {
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        const nextAudio = { ...c.audio, ...patch }
        if (patch.mode === 'vocals_only') {
          nextAudio.vocals_volume = patch.vocals_volume ?? 1.0
          nextAudio.background_volume = 0.0
        } else if (patch.mode === 'background_only') {
          nextAudio.vocals_volume = 0.0
          nextAudio.background_volume = patch.background_volume ?? 1.0
        } else if (patch.mode === 'original') {
          nextAudio.vocals_volume = 1.0
          nextAudio.background_volume = 1.0
        }
        return { ...c, audio: nextAudio }
      }),
    }))
    get().showToast('已将音频策略应用到全部片段', 'success')
  },

  updateClipColor: (clipId, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) =>
          c.id === clipId ? { ...c, color: { ...c.color, ...patch } } : c,
        ),
      }),
      skipHistory,
    ),

  updateClipHsl: (clipId, channel, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) => {
          if (c.id !== clipId) return c
          const prevMap = c.color.hsl || {}
          const prevCh = prevMap[channel] || { hue: 0, sat: 0, lum: 0 }
          return {
            ...c,
            color: {
              ...c.color,
              hsl: { ...prevMap, [channel]: { ...prevCh, ...patch } },
            },
          }
        }),
      }),
      skipHistory,
    ),

  updateClipMask: (clipId, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) => {
          if (c.id !== clipId) return c
          const prev: MaskSettings = c.mask || {
            type: 'none',
            center_x: 0.5,
            center_y: 0.5,
            size: 0.55,
            angle: 0,
            feather: 0.08,
            invert: false,
          }
          return { ...c, mask: { ...prev, ...patch } }
        }),
      }),
      skipHistory,
    ),

  updateClipChromaKey: (clipId, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) => {
          if (c.id !== clipId) return c
          const prev: ChromaKeySettings = c.chroma_key || {
            enabled: false,
            color: '#00B140',
            similarity: 0.26,
            smoothness: 0.1,
          }
          return { ...c, chroma_key: { ...prev, ...patch } }
        }),
      }),
      skipHistory,
    ),

  updateClipOpticalFlow: (clipId, optical_flow) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => (c.id === clipId ? { ...c, optical_flow } : c)),
    })),

  addKeyframeAtPlayhead: (clipId) => {
    const { project, playhead } = get()
    if (!project) return
    const clip = project.clips.find((c) => c.id === clipId)
    if (!clip) return
    const dur = clipDuration(clip)
    const localT = Math.round(Math.max(0, Math.min(dur, playhead - clip.timeline_start)) * 100) / 100
    const curTr = evaluateClipTransform(clip, localT)
    const kf: ClipKeyframe = {
      id: `kf_${Math.random().toString(36).slice(2, 8)}`,
      time: localT,
      scale: curTr.scale,
      pos_x: curTr.pos_x,
      pos_y: curTr.pos_y,
      rotation: curTr.rotation,
      opacity: curTr.opacity,
      easing: 'ease_in_out',
    }
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        if (c.id !== clipId) return c
        const rest = (c.keyframes || []).filter((x) => Math.abs(x.time - localT) > 0.06)
        return { ...c, keyframes: [...rest, kf].sort((a, b) => a.time - b.time) }
      }),
    }))
    get().showToast(`已在片段 ${localT.toFixed(1)}s 处打上关键帧 ◆`, 'success')
  },

  updateClipKeyframe: (clipId, kfId, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) => {
          if (c.id !== clipId || !c.keyframes) return c
          const updated = c.keyframes
            .map((k) => (k.id === kfId ? { ...k, ...patch } : k))
            .sort((a, b) => a.time - b.time)
          return { ...c, keyframes: updated }
        }),
      }),
      skipHistory,
    ),

  applySlowZoomKeyframes: (clipId) => {
    get().applyPhotoKenBurns(clipId, 'zoom_in')
  },

  applyPhotoKenBurns: (clipId, preset) => {
    const { project } = get()
    if (!project) return
    const clip = project.clips.find((c) => c.id === clipId)
    if (!clip) return
    const dur = Math.round(clipDuration(clip) * 100) / 100
    const baseOp = clip.transform.opacity ?? 1
    const baseRot = clip.transform.rotation ?? 0
    if (preset === 'none') {
      get().mutateProject((p) => ({
        ...p,
        clips: p.clips.map((c) => (c.id === clipId ? { ...c, keyframes: [] } : c)),
      }))
      get().showToast('已恢复静态画面（清除运镜关键帧）', 'info')
      return
    }
    const defs: Record<
      Exclude<typeof preset, 'none'>,
      { label: string; a: { scale: number; x: number; y: number }; b: { scale: number; x: number; y: number } }
    > = {
      zoom_in: { label: '缓慢推进 (1.0x → 1.15x)', a: { scale: 1.0, x: 0, y: 0 }, b: { scale: 1.15, x: 0, y: 0 } },
      zoom_out: { label: '缓慢拉远 (1.16x → 1.0x)', a: { scale: 1.16, x: 0, y: 0 }, b: { scale: 1.0, x: 0, y: 0 } },
      pan_left: { label: '左→右缓慢摇镜', a: { scale: 1.12, x: 0.08, y: 0 }, b: { scale: 1.12, x: -0.08, y: 0 } },
      pan_right: { label: '右→左缓慢摇镜', a: { scale: 1.12, x: -0.08, y: 0 }, b: { scale: 1.12, x: 0.08, y: 0 } },
      pan_down: { label: '上→下俯仰摇镜', a: { scale: 1.14, x: 0, y: 0.08 }, b: { scale: 1.14, x: 0, y: -0.08 } },
    }
    const d = defs[preset]
    const k1: ClipKeyframe = {
      id: `kf_${Math.random().toString(36).slice(2, 8)}`,
      time: 0,
      scale: d.a.scale,
      pos_x: d.a.x,
      pos_y: d.a.y,
      rotation: baseRot,
      opacity: baseOp,
    }
    const k2: ClipKeyframe = {
      id: `kf_${Math.random().toString(36).slice(2, 8)}`,
      time: Math.max(0.1, dur),
      scale: d.b.scale,
      pos_x: d.b.x,
      pos_y: d.b.y,
      rotation: baseRot,
      opacity: baseOp,
    }
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => (c.id === clipId ? { ...c, keyframes: [k1, k2] } : c)),
    }))
    get().showToast(`已应用图片运镜：${d.label}`, 'success')
  },

  updateImageClipDuration: (clipId, durSec) => {
    const clean = Math.round(Math.max(0.5, Math.min(60, durSec)) * 100) / 100
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        if (c.id !== clipId) return c
        const nextEnd = Math.round((c.source_start + clean) * 1000) / 1000
        // Keep existing end keyframes stretched proportionally to the new duration
        const oldDur = Math.max(0.1, clipDuration(c))
        const ratio = clean / oldDur
        const nextKfs = (c.keyframes || []).map((k) => ({
          ...k,
          time: Math.round(k.time * ratio * 100) / 100,
        }))
        return { ...c, source_end: nextEnd, keyframes: nextKfs }
      }),
    }))
    get().showToast(`图片显示时长已调整为 ${clean.toFixed(1)}s`, 'info')
  },

  deleteKeyframe: (clipId, kfId) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) =>
        c.id === clipId ? { ...c, keyframes: (c.keyframes || []).filter((k) => k.id !== kfId) } : c,
      ),
    })),

  clearKeyframes: (clipId) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => (c.id === clipId ? { ...c, keyframes: [] } : c)),
    })),

  applyColorToSameDevice: (clipId) => {
    const cur = get().project
    if (!cur) return
    const srcClip = cur.clips.find((c) => c.id === clipId)
    if (!srcClip) return
    const srcAsset = cur.assets.find((a) => a.id === srcClip.asset_id)
    if (!srcAsset) return
    const targetDev = srcAsset.device_type
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        const a = p.assets.find((x) => x.id === c.asset_id)
        if (a && a.device_type === targetDev) {
          return { ...c, color: { ...srcClip.color } }
        }
        return c
      }),
    }))
    get().showToast(`已将 LUT 与调色同步到全部「${srcAsset.device_label}」片段`, 'success')
  },

  updateClipTransform: (clipId, patch, skipHistory = false) => {
    const playhead = get().playhead
    const hasAnimatableField =
      patch.scale !== undefined ||
      patch.pos_x !== undefined ||
      patch.pos_y !== undefined ||
      patch.rotation !== undefined ||
      patch.opacity !== undefined
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) => {
          if (c.id !== clipId) return c
          const nextTr = { ...c.transform, ...patch }
          if (hasAnimatableField && c.keyframes && c.keyframes.length > 0) {
            const dur = clipDuration(c)
            const localT = Math.round(Math.max(0, Math.min(dur, playhead - c.timeline_start)) * 100) / 100
            const curEval = evaluateClipTransform(c, localT)
            const existingIdx = c.keyframes.findIndex((k) => Math.abs(k.time - localT) <= 0.08)
            const updatedKf: ClipKeyframe = {
              id: existingIdx >= 0 ? c.keyframes[existingIdx].id : `kf_${Math.random().toString(36).slice(2, 8)}`,
              time: existingIdx >= 0 ? c.keyframes[existingIdx].time : localT,
              scale: patch.scale ?? curEval.scale,
              pos_x: patch.pos_x ?? curEval.pos_x,
              pos_y: patch.pos_y ?? curEval.pos_y,
              rotation: patch.rotation ?? curEval.rotation,
              opacity: patch.opacity ?? curEval.opacity,
              easing: existingIdx >= 0 ? c.keyframes[existingIdx].easing || 'ease_in_out' : 'ease_in_out',
            }
            const nextKfs =
              existingIdx >= 0
                ? c.keyframes.map((k, idx) => (idx === existingIdx ? updatedKf : k))
                : [...c.keyframes, updatedKf].sort((a, b) => a.time - b.time)
            return { ...c, transform: nextTr, keyframes: nextKfs }
          }
          return { ...c, transform: nextTr }
        }),
      }),
      skipHistory,
    )
  },

  updateClipTrack: (clipId, track) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => (c.id === clipId ? { ...c, track } : c)),
    })),

  updateClipTransition: (clipId, patch) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) =>
        c.id === clipId
          ? {
              ...c,
              transition_in: {
                type: c.transition_in?.type ?? 'none',
                duration: c.transition_in?.duration ?? 0.4,
                ...patch,
              },
            }
          : c,
      ),
    })),

  freezeFrameAtPlayhead: async () => {
    const { project, playhead } = get()
    if (!project) return
    const hit = findActiveV1AtTime(project.clips, playhead)
    if (!hit) {
      get().showToast('请将播放头移至一个有效视频片段上再定格', 'info')
      return
    }
    get().showToast('正在提取当前帧生成 3 秒定格画面...', 'info')
    try {
      await api.saveProject(project)
      const res = await api.freezeFrame(project.id, hit.clip.id, hit.sourceTime, 3.0)
      get().pushUndoSnapshot()
      res.project.clips = recomputeV1(res.project.clips)
      set({ project: res.project, selectedClipId: res.freeze_clip_id, saveStatus: 'saved' })
      get().showToast('已插入 3 秒定格画面（可在时间轴自由拖拽时长）', 'success')
    } catch (e) {
      get().showToast(`定格失败: ${String(e)}`, 'error')
    }
  },

  separateSelectedClipAudio: async () => {
    const { project, selectedClipId, playhead } = get()
    if (!project) return
    const clip =
      project.clips.find((c) => c.id === selectedClipId) ??
      findActiveV1AtTime(project.clips, playhead)?.clip
    if (!clip) return
    try {
      const task = await api.separateAudio(project.id, [clip.asset_id], 'fast')
      get().pushTaskUpdate(task)
      get().showToast('已启动当前片段素材的人声/背景分离 (Ctrl+Shift+S)', 'info')
    } catch (e) {
      get().showToast(`启动分离失败: ${String(e)}`, 'error')
    }
  },

  updateDeviceLutRule: (deviceType, lutId) =>
    get().mutateProject((p) => ({
      ...p,
      device_lut_rules: { ...p.device_lut_rules, [deviceType]: lutId },
      assets: p.assets.map((a) =>
        a.device_type === deviceType ? { ...a, default_lut_id: lutId } : a,
      ),
    })),

  addMarkerAtPlayhead: (label) => {
    const t = Math.round(get().playhead * 100) / 100
    const id = `mk_${Math.random().toString(36).slice(2, 8)}`
    get().mutateProject((p) => ({
      ...p,
      markers: [
        ...(p.markers || []),
        { id, time: t, label: label || `标记 ${((p.markers || []).length + 1)}`, color: '#F59E0B' },
      ],
    }))
    get().showToast(`已在 ${t.toFixed(1)}s 添加时间轴标记点 (M)`, 'success')
  },

  deleteMarker: (markerId) =>
    get().mutateProject((p) => ({
      ...p,
      markers: (p.markers || []).filter((m) => m.id !== markerId),
    })),

  addStandaloneSubtitle: (text = '双击或右侧输入字幕内容', startTime, duration = 3.0, trackIndex = 0) => {
    const st = get()
    const proj = st.project
    if (!proj) return ''
    const totalDur = getTimelineDuration(proj.clips)
    const rawStart = startTime !== undefined ? startTime : st.playhead
    const s = Math.round(Math.max(0, rawStart) * 1000) / 1000
    const dur = Math.max(0.3, duration)
    const e = Math.round((totalDur > 0.5 && s < totalDur - 0.3 ? Math.min(totalDur, s + dur) : s + dur) * 1000) / 1000
    const ti = Math.max(0, Math.min(5, Math.round(trackIndex)))
    const id = `sub_ind_${Math.random().toString(36).slice(2, 10)}`
    get().mutateProject((p) => ({
      ...p,
      subtitle_track_count: Math.max(getSubtitleTrackCount(p), ti + 1),
      subtitle_style: { ...p.subtitle_style, enabled: true },
      subtitles: [
        ...p.subtitles,
        {
          id,
          asset_id: '',
          source_start: s,
          source_end: e,
          timeline_start: s,
          timeline_end: e,
          track_index: ti,
          text,
          secondary_text: '',
          words: [],
          is_silence: false,
          deleted: false,
        },
      ],
    }))
    set({ selectedSubtitleId: id, inspectorTab: 'subtitle', playhead: s })
    get().showToast(`已在独立字幕轨 T${ti + 1} 添加字幕（右侧可直接编辑文字，时间轴可拖动位置与时长）`, 'success')
    return id
  },

  addSubtitleTrack: () => {
    const cur = get().project
    if (!cur) return 0
    const count = getSubtitleTrackCount(cur)
    if (count >= 6) {
      get().showToast('最多支持 6 条独立字幕轨', 'info')
      return count - 1
    }
    const nextIdx = count
    get().mutateProject((p) => ({
      ...p,
      subtitle_track_count: count + 1,
    }))
    get().showToast(`已新增独立字幕轨 T${nextIdx + 1} 字幕`, 'success')
    return nextIdx
  },

  removeSubtitleTrack: (trackIndex) => {
    const cur = get().project
    if (!cur || trackIndex <= 0) return
    const curCount = getSubtitleTrackCount(cur)
    get().mutateProject((p) => ({
      ...p,
      subtitle_track_count: Math.max(1, curCount - 1),
      subtitles: p.subtitles
        .filter((s) => (s.track_index ?? 0) !== trackIndex)
        .map((s) =>
          (s.track_index ?? 0) > trackIndex ? { ...s, track_index: (s.track_index ?? 0) - 1 } : s,
        ),
    }))
    get().showToast(`已移除独立字幕轨 T${trackIndex + 1}`, 'info')
  },

  moveSubtitleOnTimeline: (subId, newStart, newEnd, newTrackIndex, skipHistory = false) => {
    const ns = Math.round(Math.max(0, Math.min(newStart, newEnd - 0.15)) * 1000) / 1000
    const ne = Math.round(Math.max(ns + 0.15, newEnd) * 1000) / 1000
    get().mutateProject(
      (p) => {
        const ti = newTrackIndex !== undefined ? Math.max(0, Math.min(5, newTrackIndex)) : undefined
        const nextTrackCount =
          ti !== undefined ? Math.max(getSubtitleTrackCount(p), ti + 1) : p.subtitle_track_count
        return {
          ...p,
          subtitle_track_count: nextTrackCount,
          subtitles: p.subtitles.map((s) => {
            if (s.id !== subId) return s
            return {
              ...s,
              // Once moved freely on the timeline, keep independent timeline coordinates
              timeline_start: ns,
              timeline_end: ne,
              source_start: !s.asset_id ? ns : s.source_start,
              source_end: !s.asset_id ? ne : s.source_end,
              track_index: ti !== undefined ? ti : (s.track_index ?? 0),
            }
          }),
        }
      },
      skipHistory,
    )
  },

  duplicateSubtitle: (subId) => {
    const cur = get().project
    if (!cur) return
    const mapped = mapSubtitlesToTimeline(cur).find((m) => m.id === subId)
    const raw = cur.subtitles.find((s) => s.id === subId)
    if (!raw) return
    const dur = mapped ? Math.max(0.4, mapped.end - mapped.start) : Math.max(0.4, raw.source_end - raw.source_start)
    const start = mapped ? mapped.end + 0.1 : raw.source_end + 0.1
    const ti = raw.track_index ?? 0
    const newId = `sub_ind_${Math.random().toString(36).slice(2, 10)}`
    get().mutateProject((p) => ({
      ...p,
      subtitles: [
        ...p.subtitles,
        {
          ...raw,
          id: newId,
          asset_id: '',
          source_start: Math.round(start * 1000) / 1000,
          source_end: Math.round((start + dur) * 1000) / 1000,
          timeline_start: Math.round(start * 1000) / 1000,
          timeline_end: Math.round((start + dur) * 1000) / 1000,
          track_index: ti,
          words: [],
        },
      ],
    }))
    set({ selectedSubtitleId: newId, inspectorTab: 'subtitle', playhead: start })
    get().showToast(`已在 T${ti + 1} 复制字幕`, 'success')
  },

  deleteSubtitleOnly: (subId) => {
    const cur = get().project
    if (!cur) return
    const target = cur.subtitles.find((s) => s.id === subId)
    if (!target) return
    const isStandalone = !target.asset_id || (target.timeline_start != null && target.timeline_end != null)
    get().mutateProject((p) => ({
      ...p,
      subtitles: isStandalone
        ? p.subtitles.filter((s) => s.id !== subId)
        : p.subtitles.map((s) => (s.id === subId ? { ...s, deleted: true } : s)),
    }))
    if (get().selectedSubtitleId === subId) set({ selectedSubtitleId: null })
    get().showToast('已删除该条字幕（未删视频画面）', 'info')
  },

  importSrtToTrack: (srtContent, trackIndex = 0) => {
    const cur = get().project
    if (!cur) return 0
    const normalized = srtContent.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
    const blocks = normalized.split(/\n\s*\n/)
    const tsRe = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/
    const toSec = (h: string, m: string, s: string, ms: string) =>
      parseInt(h, 10) * 3600 + parseInt(m, 10) * 60 + parseInt(s, 10) + parseInt(ms.padEnd(3, '0'), 10) / 1000
    const parsed: ProjectState['subtitles'] = []
    const ti = Math.max(0, Math.min(5, Math.round(trackIndex)))
    for (const blk of blocks) {
      const lines = blk.split('\n').map((l) => l.trim()).filter(Boolean)
      const tsIdx = lines.findIndex((l) => tsRe.test(l))
      if (tsIdx < 0) continue
      const m = lines[tsIdx].match(tsRe)
      if (!m) continue
      const start = Math.round(toSec(m[1], m[2], m[3], m[4]) * 1000) / 1000
      const end = Math.round(Math.max(start + 0.15, toSec(m[5], m[6], m[7], m[8])) * 1000) / 1000
      const textLines = lines.slice(tsIdx + 1)
      if (!textLines.length) continue
      parsed.push({
        id: `sub_srt_${Math.random().toString(36).slice(2, 10)}`,
        asset_id: '',
        source_start: start,
        source_end: end,
        timeline_start: start,
        timeline_end: end,
        track_index: ti,
        text: textLines[0],
        secondary_text: textLines.slice(1).join(' '),
        words: [],
        is_silence: false,
        deleted: false,
      })
    }
    if (!parsed.length) {
      get().showToast('未在 SRT 文件中解析到有效字幕条', 'error')
      return 0
    }
    get().mutateProject((p) => ({
      ...p,
      subtitle_track_count: Math.max(getSubtitleTrackCount(p), ti + 1),
      subtitle_style: { ...p.subtitle_style, enabled: true },
      subtitles: [...p.subtitles, ...parsed],
    }))
    get().showToast(`已导入 ${parsed.length} 条 SRT 字幕到独立轨道 T${ti + 1}`, 'success')
    return parsed.length
  },

  updateSubtitleText: (subId, text) =>
    get().mutateProject((p) => ({
      ...p,
      subtitles: p.subtitles.map((s) => (s.id === subId ? { ...s, text } : s)),
    })),

  updateSubtitleSecondaryText: (subId, secondary_text) =>
    get().mutateProject((p) => ({
      ...p,
      subtitles: p.subtitles.map((s) => (s.id === subId ? { ...s, secondary_text } : s)),
    })),

  toggleTranscriptWordDeleted: (subId, wordIndex) => {
    get().mutateProject((p) => {
      const sub = p.subtitles.find((s) => s.id === subId)
      if (!sub || !sub.words || wordIndex < 0 || wordIndex >= sub.words.length) return p
      const targetWord = sub.words[wordIndex]
      const willDelete = !targetWord.deleted
      const mag = p.magnet_enabled ?? true
      const nextWords = sub.words.map((w, idx) =>
        idx === wordIndex ? { ...w, deleted: willDelete } : w,
      )
      const keptText = nextWords
        .filter((w) => !w.deleted)
        .map((w) => w.word)
        .join('')
        .trim()
      const allDeleted = nextWords.every((w) => w.deleted)
      const nextSubs = p.subtitles.map((s) =>
        s.id === subId
          ? { ...s, words: nextWords, text: keptText || s.text, deleted: allDeleted }
          : s,
      )
      const nextClips =
        sub.asset_id && targetWord.end - targetWord.start >= 0.06
          ? willDelete
            ? cutSourceIntervalOnV1(p.clips, sub.asset_id, targetWord.start, targetWord.end, false, mag)
            : restoreSourceIntervalOnV1(p.clips, sub.asset_id, targetWord.start, targetWord.end, mag)
          : p.clips
      return { ...p, subtitles: nextSubs, clips: nextClips }
    })
  },

  updateSubtitleStyleOverride: (subId, patch) =>
    get().mutateProject((p) => ({
      ...p,
      subtitles: p.subtitles.map((s) =>
        s.id === subId
          ? {
              ...s,
              style_override: patch === null ? null : { ...(s.style_override || {}), ...patch },
            }
          : s,
      ),
    })),

  updateSubtitleTrackStyle: (trackIndex, patch) =>
    get().mutateProject((p) => {
      const key = String(trackIndex)
      const nextMap = { ...(p.subtitle_track_styles || {}) }
      if (patch === null) {
        delete nextMap[key]
      } else {
        nextMap[key] = { ...(nextMap[key] || {}), ...patch }
      }
      return { ...p, subtitle_track_styles: nextMap }
    }),

  removeFillerWords: () => {
    const cur = get().project
    if (!cur) return 0
    const fillerRe = /(?:^|[\s，,。！？])(嗯+|啊+|呃+|额+|那个+|就是说|然后呢|就是那个)(?=[\s，,。！？]|$)/g
    let count = 0
    const nextSubs = cur.subtitles.map((s) => {
      if (s.is_silence) return s
      const cleaned = s.text.replace(fillerRe, '').replace(/^[，,、]+/, '').trim()
      if (cleaned !== s.text) {
        count++
        return { ...s, text: cleaned || s.text }
      }
      return s
    })
    if (count > 0) {
      get().mutateProject((p) => ({ ...p, subtitles: nextSubs }))
      get().showToast(`已智能清理 ${count} 条字幕中的口癖语气词（支持 Ctrl+Z 撤销）`, 'success')
    } else {
      get().showToast('未检测到明显的「嗯/啊/呃/那个」口癖词', 'info')
    }
    return count
  },

  updateSubtitleRange: (subId, sourceStart, sourceEnd, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        subtitles: p.subtitles.map((s) => {
          if (s.id !== subId) return s
          const ns = Math.round(Math.max(0, Math.min(sourceStart, sourceEnd - 0.15)) * 1000) / 1000
          const ne = Math.round(Math.max(ns + 0.15, sourceEnd) * 1000) / 1000
          if ((s.timeline_start != null && s.timeline_end != null) || !s.asset_id) {
            return { ...s, timeline_start: ns, timeline_end: ne, source_start: ns, source_end: ne }
          }
          return { ...s, source_start: ns, source_end: ne }
        }),
      }),
      skipHistory,
    ),

  splitSubtitleAtCursor: (subId, cursorPos) => {
    const cur = get().project
    if (!cur) return
    const sub = cur.subtitles.find((s) => s.id === subId)
    if (!sub || sub.is_silence) return
    const leftText = sub.text.slice(0, cursorPos).trim()
    const rightText = sub.text.slice(cursorPos).trim()
    if (!leftText || !rightText) {
      get().showToast('请将光标放在句子中间再按 Enter 拆分字幕', 'info')
      return
    }
    const isStandalone = (sub.timeline_start != null && sub.timeline_end != null) || !sub.asset_id
    const baseS = isStandalone ? (sub.timeline_start ?? sub.source_start) : sub.source_start
    const baseE = isStandalone ? (sub.timeline_end ?? sub.source_end) : sub.source_end
    const ratio = Math.max(0.15, Math.min(0.85, cursorPos / Math.max(1, sub.text.length)))
    const mid = Math.round((baseS + (baseE - baseS) * ratio) * 1000) / 1000
    const rightId = `sub_${Math.random().toString(36).slice(2, 10)}`
    get().mutateProject((p) => {
      const idx = p.subtitles.findIndex((s) => s.id === subId)
      if (idx < 0) return p
      const arr = [...p.subtitles]
      if (isStandalone) {
        arr.splice(
          idx,
          1,
          { ...sub, text: leftText, timeline_start: baseS, timeline_end: mid, source_start: baseS, source_end: mid, words: [] },
          { ...sub, id: rightId, text: rightText, timeline_start: mid, timeline_end: baseE, source_start: mid, source_end: baseE, words: [] },
        )
      } else {
        arr.splice(
          idx,
          1,
          { ...sub, text: leftText, source_end: mid, words: [] },
          { ...sub, id: rightId, text: rightText, source_start: mid, words: [] },
        )
      }
      return { ...p, subtitles: arr }
    })
    get().showToast('已按光标位置拆分为两条字幕 (Enter)', 'success')
  },

  mergeSubtitleWithNext: (subId) => {
    const cur = get().project
    if (!cur) return
    const idx = cur.subtitles.findIndex((s) => s.id === subId)
    if (idx < 0) return
    const a = cur.subtitles[idx]
    // Find next non-silence, non-deleted subtitle on the same asset
    let nextIdx = -1
    for (let i = idx + 1; i < cur.subtitles.length; i++) {
      const cand = cur.subtitles[i]
      if (cand.asset_id !== a.asset_id) break
      if (!cand.is_silence && !cand.deleted) {
        nextIdx = i
        break
      }
    }
    if (nextIdx < 0) {
      get().showToast('当前素材后面没有可合并的相邻字幕', 'info')
      return
    }
    const b = cur.subtitles[nextIdx]
    get().mutateProject((p) => {
      const arr = [...p.subtitles]
      arr[idx] = {
        ...a,
        text: `${a.text.trim()} ${b.text.trim()}`.trim(),
        secondary_text: [a.secondary_text, b.secondary_text].filter(Boolean).join(' ').trim(),
        source_end: Math.max(a.source_end, b.source_end),
        words: [...(a.words || []), ...(b.words || [])],
      }
      arr.splice(nextIdx, 1)
      return { ...p, subtitles: arr }
    })
    get().showToast('已合并相邻两条字幕（保留完整时间范围）', 'success')
  },

  smartResegmentSubtitles: (maxChars = 18) => {
    const cur = get().project
    if (!cur) return
    let changed = 0
    get().mutateProject((p) => {
      const out: typeof p.subtitles = []
      for (const s of p.subtitles) {
        if (s.is_silence || s.deleted || s.text.trim().length <= maxChars) {
          out.push(s)
          continue
        }
        const txt = s.text.trim()
        const parts = txt
          .split(/(?<=[，,。！？!\?、；;])/)
          .map((x) => x.trim())
          .filter(Boolean)
        const chunks: string[] = []
        let buf = ''
        for (const pt of parts) {
          if (buf && buf.length + pt.length > maxChars) {
            chunks.push(buf)
            buf = pt
          } else {
            buf += pt
          }
        }
        if (buf) chunks.push(buf)
        // Force split if still over maxChars with no punctuation
        const finalChunks: string[] = []
        for (const ch of chunks) {
          if (ch.length <= maxChars) {
            finalChunks.push(ch)
          } else {
            for (let k = 0; k < ch.length; k += maxChars) {
              finalChunks.push(ch.slice(k, k + maxChars))
            }
          }
        }
        if (finalChunks.length <= 1) {
          out.push(s)
          continue
        }
        changed++
        const totalLen = Math.max(1, finalChunks.reduce((acc, c) => acc + c.length, 0))
        const span = Math.max(0.2, s.source_end - s.source_start)
        let tCur = s.source_start
        finalChunks.forEach((ch, ci) => {
          const dt = (ch.length / totalLen) * span
          const tNext = ci === finalChunks.length - 1 ? s.source_end : Math.round((tCur + dt) * 1000) / 1000
          out.push({
            ...s,
            id: ci === 0 ? s.id : `sub_${Math.random().toString(36).slice(2, 10)}`,
            text: ch,
            source_start: Math.round(tCur * 1000) / 1000,
            source_end: tNext,
            words: [],
          })
          tCur = tNext
        })
      }
      return { ...p, subtitles: out }
    })
    get().showToast(
      changed > 0
        ? `智能断句完成：已拆分 ${changed} 条超长字幕（每行 ≤ ${maxChars} 字）`
        : `所有字幕长度均已在 ${maxChars} 字以内`,
      changed > 0 ? 'success' : 'info',
    )
  },

  applyGlossaryReplacements: () => {
    const cur = get().project
    const presets = get().userPresets
    if (!cur || !presets?.glossary_replacements?.length) {
      get().showToast('个人词库中暂无纠错替换规则', 'info')
      return 0
    }
    let count = 0
    const nextSubs = cur.subtitles.map((s) => {
      if (s.is_silence) return s
      let txt = s.text
      for (const rule of presets.glossary_replacements) {
        if (rule.wrong && txt.includes(rule.wrong)) {
          const parts = txt.split(rule.wrong)
          count += parts.length - 1
          txt = parts.join(rule.right)
        }
      }
      return txt !== s.text ? { ...s, text: txt } : s
    })
    if (count > 0) {
      get().mutateProject((p) => ({ ...p, subtitles: nextSubs }))
      get().showToast(`已按个人词库自动校正 ${count} 处专有名词`, 'success')
    } else {
      get().showToast('当前字幕未命中个人词库中的常见错词', 'info')
    }
    return count
  },

  batchReplaceSubtitles: (find, replace) => {
    const q = find.trim()
    if (!q) return 0
    const cur = get().project
    if (!cur) return 0
    let count = 0
    const nextSubs = cur.subtitles.map((s) => {
      if (s.is_silence || !s.text.includes(q)) return s
      const parts = s.text.split(q)
      count += parts.length - 1
      return { ...s, text: parts.join(replace) }
    })
    if (count > 0) {
      get().mutateProject((p) => ({ ...p, subtitles: nextSubs }))
      get().showToast(`已批量替换 ${count} 处「${q}」→「${replace}」`, 'success')
    } else {
      get().showToast(`未找到包含「${q}」的字幕`, 'info')
    }
    return count
  },

  toggleSubtitleDeleted: (subId) => {
    if (get().trackLocks['V1']) {
      get().showToast('V1 主轨已锁定，无法同步剪除画面', 'info')
      return
    }
    get().mutateProject((p) => {
      const sub = p.subtitles.find((s) => s.id === subId)
      if (!sub) return p
      const willDelete = !sub.deleted
      const mag = p.magnet_enabled ?? true
      const nextSubs = p.subtitles.map((s) =>
        s.id === subId ? { ...s, deleted: willDelete } : s,
      )
      const nextClips = willDelete
        ? cutSourceIntervalOnV1(p.clips, sub.asset_id, sub.source_start, sub.source_end, sub.is_silence, mag)
        : restoreSourceIntervalOnV1(p.clips, sub.asset_id, sub.source_start, sub.source_end, mag)
      return { ...p, subtitles: nextSubs, clips: nextClips }
    })
  },

  deleteMultipleSubtitles: (subIds) => {
    if (get().trackLocks['V1']) {
      get().showToast('V1 主轨已锁定，请先解锁再批量剪除', 'info')
      return 0
    }
    const idSet = new Set(subIds)
    if (!idSet.size) return 0
    let removed = 0
    get().mutateProject((p) => {
      const mag = p.magnet_enabled ?? true
      let nextClips = p.clips
      const nextSubs = p.subtitles.map((s) => {
        if (!idSet.has(s.id) || s.deleted) return s
        nextClips = cutSourceIntervalOnV1(nextClips, s.asset_id, s.source_start, s.source_end, false, mag)
        removed++
        return { ...s, deleted: true }
      })
      return { ...p, subtitles: nextSubs, clips: nextClips }
    })
    if (removed > 0) {
      get().showToast(`已一键剪除 ${removed} 条 NG 重录废片（支持 Ctrl+Z 撤销）`, 'success')
    }
    return removed
  },

  applyChaptersAsMarkers: (chapters) => {
    if (!chapters.length) return
    get().mutateProject((p) => {
      const existing = p.markers || []
      const added = chapters.map((ch, i) => ({
        id: `mk_ch_${Math.random().toString(36).slice(2, 7)}_${i}`,
        time: Math.round(ch.time * 100) / 100,
        label: `§${i + 1} ${ch.title}`,
        color: '#00D4DA',
      }))
      return { ...p, markers: [...existing, ...added] }
    })
    get().showToast(`已将 ${chapters.length} 个章节写入时间轴青色标记点`, 'success')
  },

  applyChaptersAsOverlays: (chapters) => {
    if (!chapters.length) return
    get().mutateProject((p) => {
      const existing = p.text_overlays || []
      const added: TextOverlay[] = chapters.map((ch, i) => ({
        id: `ov_ch_${Math.random().toString(36).slice(2, 7)}_${i}`,
        style: 'chapter_title',
        text: `CHAPTER ${String(i + 1).padStart(2, '0')}`,
        subtext: ch.title,
        timeline_start: Math.round(ch.time * 100) / 100,
        duration: 3.2,
        pos_x: 0.5,
        pos_y: 0.48,
        color: '#FFFFFF',
        bg_color: 'rgba(0,0,0,0.58)',
        font_size: 48,
      }))
      return { ...p, text_overlays: [...existing, ...added] }
    })
    get().showToast(`已生成 ${chapters.length} 个章节画面标题贴片`, 'success')
  },

  removeAllSilences: (paddingSec = 0.15, onlyAssetId: string | null = null) => {
    if (get().trackLocks['V1']) {
      get().showToast('V1 主轨已锁定，请先解锁再清理静音', 'info')
      return
    }
    const cur = get().project
    if (!cur) return
    const protectedAssets = new Set([
      ...cur.assets.filter((a) => a.ambient_protected).map((a) => a.id),
      ...cur.clips.filter((c) => c.ambient_protected).map((c) => c.asset_id),
    ])
    const silences = cur.subtitles.filter(
      (s) =>
        s.is_silence &&
        !s.deleted &&
        !protectedAssets.has(s.asset_id) &&
        (!onlyAssetId || s.asset_id === onlyAssetId),
    )
    if (!silences.length) {
      get().showToast('当前范围内没有可清理的口播静音停顿（环境声保护段已自动跳过）', 'info')
      return
    }
    let cutCount = 0
    get().mutateProject((p) => {
      const mag = p.magnet_enabled ?? true
      let nextClips = p.clips
      const nextSubs = p.subtitles.map((s) => {
        if (
          !s.is_silence ||
          s.deleted ||
          protectedAssets.has(s.asset_id) ||
          (onlyAssetId && s.asset_id !== onlyAssetId)
        ) {
          return s
        }
        const cs = s.source_start + paddingSec
        const ce = s.source_end - paddingSec
        if (ce - cs < 0.15) return s
        nextClips = cutSourceIntervalOnV1(nextClips, s.asset_id, cs, ce, true, mag)
        cutCount++
        return { ...s, deleted: true }
      })
      return { ...p, subtitles: nextSubs, clips: nextClips }
    })
    get().showToast(
      `已清理 ${cutCount} 处口播停顿（留白 ${paddingSec}s，已自动跳过环境声保护片段）`,
      'success',
    )
  },

  restoreAllDisabledClips: () => {
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => ({ ...c, disabled: false })),
      subtitles: p.subtitles.map((s) => ({ ...s, deleted: false })),
    }))
    get().showToast('已恢复全部已剪除片段', 'info')
  },

  updateSubtitleStyle: (patch) =>
    get().mutateProject((p) => ({
      ...p,
      subtitle_style: { ...p.subtitle_style, ...patch },
    })),

  addTextOverlay: (style) => {
    const t = Math.round(get().playhead * 100) / 100
    const id = `ov_${Math.random().toString(36).slice(2, 8)}`
    const presets: Record<TextOverlay['style'], Partial<TextOverlay>> = {
      location_badge: {
        text: '📍 Day 1 · 城市漫步',
        subtext: 'Vlog 旅拍记录',
        pos_x: 0.05,
        pos_y: 0.08,
        font_size: 32,
        duration: 4.5,
      },
      chapter_title: {
        text: 'CHAPTER 01',
        subtext: '出发去看日落',
        pos_x: 0.5,
        pos_y: 0.48,
        font_size: 52,
        duration: 3.5,
      },
      lower_third: {
        text: '今日路线与小贴士',
        subtext: '推荐下午 4 点到达，光线最柔和',
        pos_x: 0.06,
        pos_y: 0.76,
        font_size: 30,
        duration: 4.5,
      },
      center_big: {
        text: '周末海边 VLOG',
        subtext: '',
        pos_x: 0.5,
        pos_y: 0.5,
        font_size: 62,
        duration: 3.0,
      },
    }
    const base = presets[style]
    const overlay: TextOverlay = {
      id,
      style,
      text: base.text || 'Vlog 标题',
      subtext: base.subtext || '',
      timeline_start: t,
      duration: base.duration || 4.0,
      pos_x: base.pos_x ?? 0.06,
      pos_y: base.pos_y ?? 0.08,
      color: '#FFFFFF',
      bg_color: 'rgba(0,0,0,0.62)',
      font_size: base.font_size || 34,
    }
    get().mutateProject((p) => ({
      ...p,
      text_overlays: [...(p.text_overlays || []), overlay],
    }))
    get().selectOverlay(id)
    get().showToast('已添加 Vlog 标题/地点角标贴片', 'success')
  },

  updateTextOverlay: (id, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        text_overlays: (p.text_overlays || []).map((o) => (o.id === id ? { ...o, ...patch } : o)),
      }),
      skipHistory,
    ),

  deleteTextOverlay: (id) =>
    get().mutateProject((p) => ({
      ...p,
      text_overlays: (p.text_overlays || []).filter((o) => o.id !== id),
    })),

  updateBgm: (bgmId, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        bgm_clips: p.bgm_clips.map((b) => (b.id === bgmId ? { ...b, ...patch } : b)),
      }),
      skipHistory,
    ),

  deleteBgm: (bgmId) =>
    get().mutateProject((p) => ({
      ...p,
      bgm_clips: p.bgm_clips.filter((b) => b.id !== bgmId),
    })),

  updateVoiceover: (voId, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        voiceover_clips: (p.voiceover_clips || []).map((v) =>
          v.id === voId ? { ...v, ...patch } : v,
        ),
      }),
      skipHistory,
    ),

  deleteVoiceover: (voId) =>
    get().mutateProject((p) => ({
      ...p,
      voiceover_clips: (p.voiceover_clips || []).filter((v) => v.id !== voId),
    })),

  // -------- P0 / P1 / P2 Jianying Pro Parity Actions -------- //
  deleteSelectedClips: () => {
    const { selectedClipIds, selectedClipId, trackLocks, project } = get()
    const rawIds = selectedClipIds.length ? selectedClipIds : selectedClipId ? [selectedClipId] : []
    if (!rawIds.length || !project) return
    const unlockedIds = rawIds.filter((cid) => {
      const c = project.clips.find((x) => x.id === cid)
      return c && !trackLocks[c.track]
    })
    if (!unlockedIds.length) {
      get().showToast('选中片段所在轨道已锁定，无法删除', 'info')
      return
    }
    if (unlockedIds.length === 1) {
      get().deleteClip(unlockedIds[0])
      return
    }
    const idSet = new Set(unlockedIds)
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.filter((c) => !idSet.has(c.id)),
    }))
    set({ selectedClipId: null, selectedClipIds: [] })
    get().showToast(`已批量删除 ${unlockedIds.length} 个选中片段`, 'info')
  },

  moveSelectedClipsBy: (deltaSec, skipHistory = false) => {
    const ids = get().selectedClipIds
    if (!ids.length) return
    const idSet = new Set(ids)
    const mag = get().magnetEnabled
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) => {
          if (!idSet.has(c.id)) return c
          if (c.track === 'V1' && mag) return c
          return {
            ...c,
            timeline_start: Math.round(Math.max(0, c.timeline_start + deltaSec) * 1000) / 1000,
          }
        }),
      }),
      skipHistory,
    )
  },

  moveV1ClipFree: (clipId, newStart, skipHistory = false) => {
    const ns = Math.round(Math.max(0, newStart) * 1000) / 1000
    get().mutateProject(
      (p) => ({
        ...p,
        magnet_enabled: false,
        clips: p.clips.map((c) => (c.id === clipId ? { ...c, timeline_start: ns } : c)),
      }),
      skipHistory,
    )
    if (get().magnetEnabled) set({ magnetEnabled: false })
  },

  deleteAllSelectedItems: () => {
    const st = get()
    const { project, trackLocks } = st
    if (!project) return
    const clipIds = st.selectedClipIds.filter((cid) => {
      const c = project.clips.find((x) => x.id === cid)
      return c && !trackLocks[c.track]
    })
    const bgmIds = st.selectedBgmIds.filter((bid) => {
      const b = (project.bgm_clips || []).find((x) => x.id === bid)
      return b && !trackLocks[`A${(b.track_index ?? 0) + 1}`]
    })
    const voIds = st.selectedVoiceoverIds.filter((vid) => {
      const v = (project.voiceover_clips || []).find((x) => x.id === vid)
      return v && !trackLocks[`A${(v.track_index ?? 1) + 1}`]
    })
    const subIds = st.selectedSubtitleIds.filter((sid) => {
      const s = project.subtitles.find((x) => x.id === sid)
      return s && !trackLocks[`T${(s.track_index ?? 0) + 1}`]
    })
    const ovIds = trackLocks['OV'] ? [] : [...st.selectedOverlayIds]
    const adjIds = trackLocks['ADJ'] ? [] : [...st.selectedAdjustmentIds]
    const fxIds = trackLocks['FX'] ? [] : [...st.selectedEffectIds]
    const stkIds = trackLocks['STK'] ? [] : [...st.selectedStickerIds]

    const total =
      clipIds.length +
      bgmIds.length +
      voIds.length +
      subIds.length +
      ovIds.length +
      adjIds.length +
      fxIds.length +
      stkIds.length
    if (total === 0) return

    const clipSet = new Set(clipIds)
    const bgmSet = new Set(bgmIds)
    const voSet = new Set(voIds)
    const subSet = new Set(subIds)
    const ovSet = new Set(ovIds)
    const adjSet = new Set(adjIds)
    const fxSet = new Set(fxIds)
    const stkSet = new Set(stkIds)

    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.filter((c) => !clipSet.has(c.id)),
      bgm_clips: (p.bgm_clips || []).filter((b) => !bgmSet.has(b.id)),
      voiceover_clips: (p.voiceover_clips || []).filter((v) => !voSet.has(v.id)),
      subtitles: p.subtitles
        .filter((s) => {
          if (!subSet.has(s.id)) return true
          const isStandalone = !s.asset_id || (s.timeline_start != null && s.timeline_end != null)
          return !isStandalone
        })
        .map((s) => (subSet.has(s.id) ? { ...s, deleted: true } : s)),
      text_overlays: (p.text_overlays || []).filter((o) => !ovSet.has(o.id)),
      adjustment_clips: (p.adjustment_clips || []).filter((a) => !adjSet.has(a.id)),
      effect_clips: (p.effect_clips || []).filter((e) => !fxSet.has(e.id)),
      sticker_clips: (p.sticker_clips || []).filter((s) => !stkSet.has(s.id)),
    }))
    get().clearAllSelections()
    get().showToast(`已批量删除 ${total} 个选中片段（Ctrl+Z 可一键撤销）`, 'info')
  },

  moveSelectedItemsFromSnapshot: (snap, deltaSec, skipHistory = false) => {
    const d = Math.round(deltaSec * 1000) / 1000
    const needDisableMagnet = snap.hasV1Clip && get().magnetEnabled
    get().mutateProject(
      (p) => ({
        ...p,
        magnet_enabled: needDisableMagnet ? false : p.magnet_enabled,
        clips: p.clips.map((c) => {
          const orig = snap.clipStarts[c.id]
          if (orig === undefined) return c
          return { ...c, timeline_start: Math.round(Math.max(0, orig + d) * 1000) / 1000 }
        }),
        bgm_clips: (p.bgm_clips || []).map((b) => {
          const orig = snap.bgmStarts[b.id]
          if (orig === undefined) return b
          return { ...b, timeline_start: Math.round(Math.max(0, orig + d) * 1000) / 1000 }
        }),
        voiceover_clips: (p.voiceover_clips || []).map((v) => {
          const orig = snap.voStarts[v.id]
          if (orig === undefined) return v
          return { ...v, timeline_start: Math.round(Math.max(0, orig + d) * 1000) / 1000 }
        }),
        subtitles: p.subtitles.map((s) => {
          const orig = snap.subRanges[s.id]
          if (!orig) return s
          const dur = Math.max(0.15, orig.end - orig.start)
          const ns = Math.round(Math.max(0, orig.start + d) * 1000) / 1000
          const ne = Math.round((ns + dur) * 1000) / 1000
          return {
            ...s,
            timeline_start: ns,
            timeline_end: ne,
            source_start: !s.asset_id ? ns : s.source_start,
            source_end: !s.asset_id ? ne : s.source_end,
          }
        }),
        text_overlays: (p.text_overlays || []).map((o) => {
          const orig = snap.overlayStarts[o.id]
          if (orig === undefined) return o
          return { ...o, timeline_start: Math.round(Math.max(0, orig + d) * 1000) / 1000 }
        }),
        adjustment_clips: (p.adjustment_clips || []).map((a) => {
          const orig = snap.adjStarts[a.id]
          if (orig === undefined) return a
          return { ...a, timeline_start: Math.round(Math.max(0, orig + d) * 1000) / 1000 }
        }),
        effect_clips: (p.effect_clips || []).map((e) => {
          const orig = snap.effectStarts[e.id]
          if (orig === undefined) return e
          return { ...e, timeline_start: Math.round(Math.max(0, orig + d) * 1000) / 1000 }
        }),
        sticker_clips: (p.sticker_clips || []).map((s) => {
          const orig = snap.stickerStarts[s.id]
          if (orig === undefined) return s
          return { ...s, timeline_start: Math.round(Math.max(0, orig + d) * 1000) / 1000 }
        }),
      }),
      skipHistory,
    )
    if (needDisableMagnet) {
      set({ magnetEnabled: false })
      get().showToast('已自动关闭主轨磁吸以允许整组平移留空（按 P 可重新磁吸闭合）', 'info')
    }
  },

  moveClipAcrossTracks: (clipId, targetTrack, newStart, skipHistory = false) => {
    const { project, trackLocks, magnetEnabled } = get()
    if (!project) return
    const clip = project.clips.find((c) => c.id === clipId)
    if (!clip) return
    if (trackLocks[clip.track] || trackLocks[targetTrack]) return
    const ns = Math.round(Math.max(0, newStart) * 1000) / 1000

    if (targetTrack === 'V1') {
      if (clip.track === 'V1') {
        if (!magnetEnabled) {
          get().moveV1ClipFree(clipId, ns, skipHistory)
        }
        return
      }
      // Moving V2..V8 clip DOWN into V1 at the time-appropriate slot
      get().mutateProject((p) => {
        const cur = p.clips.find((c) => c.id === clipId)
        if (!cur) return p
        const v1 = p.clips.filter((c) => c.track === 'V1' && c.id !== clipId)
        const others = p.clips.filter((c) => c.track !== 'V1' && c.id !== clipId)
        const moved: TimelineClip = { ...cur, track: 'V1', timeline_start: ns }
        let insertIdx = v1.length
        for (let i = 0; i < v1.length; i++) {
          const mid = v1[i].timeline_start + clipDuration(v1[i]) / 2
          if (ns < mid) {
            insertIdx = i
            break
          }
        }
        const nextV1 = [...v1]
        nextV1.splice(insertIdx, 0, moved)
        return { ...p, clips: [...nextV1, ...others] }
      }, skipHistory)
      return
    }

    // Moving V1 -> V2..V8 or V2..V8 -> V2..V8
    const rank = Math.max(2, Math.min(8, videoTrackRank(targetTrack)))
    const normTrack = `V${rank}`
    get().mutateProject((p) => {
      const nextCount = Math.max(getVideoTrackCount(p), rank)
      return {
        ...p,
        video_track_count: nextCount,
        clips: p.clips.map((c) => (c.id === clipId ? { ...c, track: normTrack, timeline_start: ns } : c)),
      }
    }, skipHistory)
  },

  reorderV1ClipToIndex: (clipId, targetIndex, skipHistory = false) => {
    const { project, trackLocks } = get()
    if (!project || trackLocks['V1']) return
    const curV1 = project.clips.filter((c) => c.track === 'V1')
    const fromIdx = curV1.findIndex((c) => c.id === clipId)
    if (fromIdx < 0) return
    const clampedTo = Math.max(0, Math.min(curV1.length - 1, targetIndex))
    if (fromIdx === clampedTo) return
    get().mutateProject((p) => {
      const v1 = p.clips.filter((c) => c.track === 'V1')
      const others = p.clips.filter((c) => c.track !== 'V1')
      const fi = v1.findIndex((c) => c.id === clipId)
      if (fi < 0) return p
      const ti = Math.max(0, Math.min(v1.length - 1, targetIndex))
      if (fi === ti) return p
      const arr = [...v1]
      const [moved] = arr.splice(fi, 1)
      arr.splice(ti, 0, moved)
      return { ...p, clips: [...arr, ...others] }
    }, skipHistory)
  },

  createCompoundClip: (clipIds) => {
    const cur = get().project
    if (!cur) return
    const targetIds = clipIds && clipIds.length ? clipIds : get().selectedClipIds
    const selClips = cur.clips.filter((c) => targetIds.includes(c.id) && !c.disabled)
    if (selClips.length < 1) {
      get().showToast('请先选中至少 1 个片段（按住 Shift 多选或框选）再新建复合片段', 'info')
      return
    }
    const sorted = [...selClips].sort((a, b) => a.timeline_start - b.timeline_start)
    const primary = sorted[0]
    const sameAsset = sorted.every((c) => c.asset_id === primary.asset_id && c.track === primary.track)
    const cid = `comp_${Math.random().toString(36).slice(2, 9)}`
    const existingCompCount = cur.clips.filter((c) => c.is_compound).length + 1
    const compound: TimelineClip = {
      ...JSON.parse(JSON.stringify(primary)),
      id: cid,
      source_start: sameAsset ? Math.min(...sorted.map((c) => c.source_start)) : primary.source_start,
      source_end: sameAsset ? Math.max(...sorted.map((c) => c.source_end)) : primary.source_end,
      is_compound: true,
      compound_label: `复合片段 ${existingCompCount} (${sorted.length}段)`,
      compound_children: JSON.parse(JSON.stringify(sorted)) as Array<Record<string, unknown>>,
    }
    const idSet = new Set(sorted.map((c) => c.id))
    get().mutateProject((p) => {
      const firstIdx = p.clips.findIndex((c) => idSet.has(c.id))
      const filtered = p.clips.filter((c) => !idSet.has(c.id))
      if (firstIdx >= 0) {
        filtered.splice(Math.min(firstIdx, filtered.length), 0, compound)
      } else {
        filtered.push(compound)
      }
      return { ...p, clips: filtered }
    })
    get().selectClip(cid)
    get().showToast(`已创建「${compound.compound_label}」（右键可随时解除复合）`, 'success')
  },

  uncompoundClip: (clipId) => {
    const cur = get().project
    if (!cur) return
    const target = cur.clips.find((c) => c.id === clipId)
    if (!target || !target.is_compound || !target.compound_children?.length) {
      get().showToast('当前片段不是复合片段', 'info')
      return
    }
    const restored = (JSON.parse(JSON.stringify(target.compound_children)) as TimelineClip[]).map((child) => ({
      ...child,
      id: `clip_${Math.random().toString(36).slice(2, 10)}`,
    }))
    get().mutateProject((p) => {
      const idx = p.clips.findIndex((c) => c.id === clipId)
      if (idx < 0) return p
      const next = [...p.clips]
      next.splice(idx, 1, ...restored)
      return { ...p, clips: next }
    })
    get().setSelectedClipIds(restored.map((r) => r.id))
    get().showToast(`已解除复合片段，还原 ${restored.length} 个原始片段`, 'success')
  },

  updateClipCrop: (clipId, patch) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        if (c.id !== clipId) return c
        const prevCrop: CropSettings = c.transform.crop || { top: 0, bottom: 0, left: 0, right: 0, ratio: 'free' }
        return {
          ...c,
          transform: { ...c.transform, crop: { ...prevCrop, ...patch } },
        }
      }),
    })),

  updateClipBlendMode: (clipId, blend_mode) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) =>
        c.id === clipId ? { ...c, transform: { ...c.transform, blend_mode } } : c,
      ),
    })),

  updateClipAnimation: (clipId, patch) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        if (c.id !== clipId) return c
        const prev: ClipAnimation = c.animation || {
          in_type: 'none',
          in_duration: 0.5,
          out_type: 'none',
          out_duration: 0.5,
        }
        return { ...c, animation: { ...prev, ...patch } }
      }),
    })),

  toggleClipOverlayAudio: (clipId) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) =>
        c.id === clipId ? { ...c, overlay_audio_enabled: !(c.overlay_audio_enabled ?? true) } : c,
      ),
    })),

  updateClipKeyframeTime: (clipId, kfId, newTime, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) => {
          if (c.id !== clipId || !c.keyframes) return c
          const dur = clipDuration(c)
          const clamped = Math.round(Math.max(0, Math.min(dur, newTime)) * 1000) / 1000
          const updated = c.keyframes
            .map((k) => (k.id === kfId ? { ...k, time: clamped } : k))
            .sort((a, b) => a.time - b.time)
          return { ...c, keyframes: updated }
        }),
      }),
      skipHistory,
    ),

  addEffectClip: (effectType, startTime, duration = 4.0) => {
    const cur = get().project
    if (!cur) return ''
    const meta = EFFECT_CATALOG.find((e) => e.type === effectType)
    const id = `ef_${Math.random().toString(36).slice(2, 8)}`
    const s = Math.round(Math.max(0, startTime !== undefined ? startTime : get().playhead) * 1000) / 1000
    const ef: EffectClip = {
      id,
      name: meta?.name || effectType,
      effect_type: effectType,
      timeline_start: s,
      duration: Math.max(0.4, duration),
      intensity: meta?.defaultIntensity ?? 0.6,
      track_index: 0,
      disabled: false,
    }
    get().mutateProject((p) => ({
      ...p,
      effect_clips: [...(p.effect_clips || []), ef],
    }))
    get().selectEffect(id)
    get().showToast(`已添加特效「${ef.name}」到特效轨`, 'success')
    return id
  },

  updateEffectClip: (id, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        effect_clips: (p.effect_clips || []).map((e) => (e.id === id ? { ...e, ...patch } : e)),
      }),
      skipHistory,
    ),

  deleteEffectClip: (id) => {
    get().mutateProject((p) => ({
      ...p,
      effect_clips: (p.effect_clips || []).filter((e) => e.id !== id),
    }))
    if (get().selectedEffectId === id) set({ selectedEffectId: null })
    get().showToast('已删除画面特效', 'info')
  },

  addEmojiSticker: (emoji, name, startTime) => {
    const id = `stk_${Math.random().toString(36).slice(2, 8)}`
    const s = Math.round(Math.max(0, startTime !== undefined ? startTime : get().playhead) * 1000) / 1000
    const stk: StickerClip = {
      id,
      name,
      kind: 'emoji',
      content: emoji,
      timeline_start: s,
      duration: 3.5,
      pos_x: 0.5,
      pos_y: 0.35,
      scale: 1.0,
      rotation: 0,
      opacity: 1.0,
      disabled: false,
    }
    get().mutateProject((p) => ({
      ...p,
      sticker_clips: [...(p.sticker_clips || []), stk],
    }))
    get().selectSticker(id)
    get().showToast(`已添加贴纸「${emoji} ${name}」（可在预览画面直接拖拽缩放旋转）`, 'success')
    return id
  },

  uploadImageSticker: async (file, startTime) => {
    const cur = get().project
    if (!cur) return
    try {
      await api.saveProject(cur)
      const s = startTime !== undefined ? startTime : get().playhead
      const res = await api.uploadSticker(cur.id, file, s, 3.5)
      get().pushUndoSnapshot()
      res.project.clips = recomputeV1(res.project.clips, res.project.magnet_enabled ?? get().magnetEnabled)
      set({ project: res.project, saveStatus: 'saved' })
      get().selectSticker(res.sticker.id)
      get().showToast(`已导入本地图片贴纸「${res.sticker.name}」`, 'success')
    } catch (e) {
      get().showToast(`导入贴纸失败: ${String(e)}`, 'error')
    }
  },

  updateStickerClip: (id, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        sticker_clips: (p.sticker_clips || []).map((s) => (s.id === id ? { ...s, ...patch } : s)),
      }),
      skipHistory,
    ),

  deleteStickerClip: (id) => {
    get().mutateProject((p) => ({
      ...p,
      sticker_clips: (p.sticker_clips || []).filter((s) => s.id !== id),
    }))
    if (get().selectedStickerId === id) set({ selectedStickerId: null })
    get().showToast('已删除贴纸', 'info')
  },

  addBgmVolumeKeyframe: (bgmId, localTime, volume) => {
    const id = `akf_${Math.random().toString(36).slice(2, 8)}`
    const t = Math.round(Math.max(0, localTime) * 1000) / 1000
    const v = Math.round(Math.max(0, Math.min(2, volume)) * 100) / 100
    get().mutateProject((p) => ({
      ...p,
      bgm_clips: p.bgm_clips.map((b) => {
        if (b.id !== bgmId) return b
        const prev = (b.volume_keyframes || []).filter((k) => Math.abs(k.time - t) > 0.08)
        const next = [...prev, { id, time: t, volume: v }].sort((a, b2) => a.time - b2.time)
        return { ...b, volume_keyframes: next }
      }),
    }))
    get().showToast(`已在 ${t.toFixed(1)}s 打入音量关键帧 (${Math.round(v * 100)}%)`, 'success')
  },

  updateBgmVolumeKeyframe: (bgmId, kfId, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        bgm_clips: p.bgm_clips.map((b) => {
          if (b.id !== bgmId) return b
          const next = (b.volume_keyframes || [])
            .map((k) => (k.id === kfId ? { ...k, ...patch } : k))
            .sort((a, b2) => a.time - b2.time)
          return { ...b, volume_keyframes: next }
        }),
      }),
      skipHistory,
    ),

  deleteBgmVolumeKeyframe: (bgmId, kfId) =>
    get().mutateProject((p) => ({
      ...p,
      bgm_clips: p.bgm_clips.map((b) =>
        b.id === bgmId
          ? { ...b, volume_keyframes: (b.volume_keyframes || []).filter((k) => k.id !== kfId) }
          : b,
      ),
    })),

  addVoiceoverVolumeKeyframe: (voId, localTime, volume) => {
    const id = `vakf_${Math.random().toString(36).slice(2, 8)}`
    const t = Math.round(Math.max(0, localTime) * 1000) / 1000
    const v = Math.round(Math.max(0, Math.min(2, volume)) * 100) / 100
    get().mutateProject((p) => ({
      ...p,
      voiceover_clips: (p.voiceover_clips || []).map((vo) => {
        if (vo.id !== voId) return vo
        const prev = (vo.volume_keyframes || []).filter((k) => Math.abs(k.time - t) > 0.08)
        const next = [...prev, { id, time: t, volume: v }].sort((a, b) => a.time - b.time)
        return { ...vo, volume_keyframes: next }
      }),
    }))
    get().showToast(`已在旁白 ${t.toFixed(1)}s 打入音量关键帧 (${Math.round(v * 100)}%)`, 'success')
  },

  updateVoiceoverVolumeKeyframe: (voId, kfId, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        voiceover_clips: (p.voiceover_clips || []).map((vo) => {
          if (vo.id !== voId) return vo
          const next = (vo.volume_keyframes || [])
            .map((k) => (k.id === kfId ? { ...k, ...patch } : k))
            .sort((a, b) => a.time - b.time)
          return { ...vo, volume_keyframes: next }
        }),
      }),
      skipHistory,
    ),

  deleteVoiceoverVolumeKeyframe: (voId, kfId) =>
    get().mutateProject((p) => ({
      ...p,
      voiceover_clips: (p.voiceover_clips || []).map((vo) =>
        vo.id === voId
          ? { ...vo, volume_keyframes: (vo.volume_keyframes || []).filter((k) => k.id !== kfId) }
          : vo,
      ),
    })),

  loadSfxLibrary: async () => {
    try {
      const res = await api.listSfx()
      set({ sfxLibrary: res.items || [] })
    } catch {
      // ignore
    }
  },

  addBuiltinSfx: async (sfxId, timelineStart, trackIndex) => {
    const cur = get().project
    if (!cur) return
    try {
      await api.saveProject(cur)
      const t = timelineStart !== undefined ? timelineStart : get().playhead
      const ti = trackIndex !== undefined ? trackIndex : Math.min(7, Math.max(1, getAudioTrackCount(cur) - 1))
      const res = await api.addSfx(cur.id, sfxId, t, ti)
      get().pushUndoSnapshot()
      res.project.clips = recomputeV1(res.project.clips, res.project.magnet_enabled ?? get().magnetEnabled)
      set({ project: res.project, saveStatus: 'saved' })
      for (const b of res.project.bgm_clips || []) {
        if (b.waveform_url && !get().waveforms[b.id]) {
          get().loadWaveform(b.id, b.waveform_url)
        }
      }
      get().showToast(`已添加本地音效到 A${ti + 1} 轨道`, 'success')
    } catch (e) {
      get().showToast(`添加音效失败: ${String(e)}`, 'error')
    }
  },

  detectBgmBeats: async (bgmId, sensitivity = 0.55) => {
    const cur = get().project
    if (!cur) return
    try {
      await api.saveProject(cur)
      get().showToast('正在本地离线分析音乐鼓点与节拍...', 'info')
      const res = await api.detectBeats(cur.id, bgmId, sensitivity)
      get().pushUndoSnapshot()
      res.project.clips = recomputeV1(res.project.clips, res.project.magnet_enabled ?? get().magnetEnabled)
      set({ project: res.project, saveStatus: 'saved' })
      get().showToast(`自动踩点完成！共标记 ${res.beats.length} 个节拍黄点（拖剪自动吸附卡点）`, 'success')
    } catch (e) {
      get().showToast(`自动踩点失败: ${String(e)}`, 'error')
    }
  },
}))

// Flush any pending unsaved edits when closing window/tab so the last 600ms of edits are never lost
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    const st = useEditorStore.getState()
    if (st.project && st.saveStatus === 'dirty') {
      try {
        void fetch(resolveApiUrl(`/api/projects/${st.project.id}`), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(st.project),
          keepalive: true,
        })
      } catch {
        // ignore unload errors
      }
    }
  })
}
