import {
  changesLockedTrack, copyItems, cutTimeline, deleteItems, followMain, insertMain, linkedDeletion, pasteItems,
  cleanGroups, expandGroups, matchingGroups, regroup, selectedRanges, selectionRefs, selectionState, subtitleAt, timelineRanges, trimVideoSource,
  type CutMode, type ItemRef, type LinkEdit, type LinkOptions, type TimelineClipboard,
} from '../utils/timelineEdits'
import { motionTime, moveMotionKey, sameFrame } from '../utils/motion'
import { retimeVideo } from '../utils/timelineEdits'
import { canvasLabels, aspectNumber } from '../utils/canvasAspect'
import { beatCuts } from '../utils/beatCuts'
import { useWorkspace } from './workspaceStore'
import { parseCaptions } from '../utils/captionFiles'
import { hasRegion, initialRegion, sliceRegion } from '../utils/effectRegions'
import { initialView, zoomed, type MonitorView } from '../utils/monitorView'
import { fitZoom, MAX_ZOOM, MIN_ZOOM, removalBlocked, shiftTrackKeys, timelineExtent } from '../utils/timelineView'
import { changeTransitions, transitionSeams } from '../utils/transitions'
import { mergeWorkerEdits, RemovedSequenceError } from '../utils/mergeWorkerEdits'
import { create } from 'zustand'
import { readProfile, saveProfile, type ShortcutProfile } from '../utils/shortcutProfiles'
import { api } from '../api/client'
import { prepareEngine, StartupError } from '../utils/engineStartup'
import { isTauriDesktop } from '../utils/nativeBridge'
import type {
  AdjustmentClip,
  AgentActionLog,
  AgentSyncEvent,
  AspectRatio,
  FitMode,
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
  MaskKeyframe,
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
  TimelineSequence,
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
  audioDuration,
  frameTime,
  clipDuration,
  transcriptEditDuration,
  clipHasSpeedCurve,
  computeTransitionOverlap,
  cutSourceIntervalOnV1,
  EFFECT_CATALOG,
  evaluateClipTransform,
  evaluateSpeedCurveAt,
  expandCompoundClip,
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
import { evaluateMaskAtLocalTime } from '../utils/maskKeyframes'

export interface CopiedClipAttributes {
  sourceClipId: string
  sourceClipName: string
  color: ColorSettings
  transform: TransformSettings
  mask: MaskSettings
  chroma_key: ChromaKeySettings
  audio: AudioClipSettings
  animation: ClipAnimation
  transition_in: TransitionSettings
}

export interface PasteAttributesOptions {
  color: boolean
  transform: boolean
  maskAndChroma: boolean
  audio: boolean
  animAndTransition: boolean
}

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
  base?: ProjectState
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
  startup: 'starting' | 'drafts' | 'ready' | StartupError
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
  clipboard: TimelineClipboard | null
  linkOptions: LinkOptions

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
  timelineFitVersion: number
  showDisabledClips: boolean
  snapEnabled: boolean
  showV1Stems: boolean
  globalLutBypass: boolean
  audioAbBypass: boolean
  stabilizeCropPreview: number | null
  splitCompare: boolean
  splitPos: number
  monitorView: MonitorView
  updateMonitorView: (patch: Partial<MonitorView>) => void
  zoomMonitor: (direction: -1 | 0 | 1, anchor?: {x: number; y: number}) => void
  previewFullscreen: boolean
  trackMuted: { V2: boolean; A1: boolean; A2: boolean; A3: boolean; T: boolean; OV: boolean; [key: string]: boolean }
  trackLocks: Record<string, boolean>
  trackHidden: Record<string, boolean>
  trackSolo: Record<string, boolean>
  saveStatus: 'saved' | 'saving' | 'dirty' | 'error'
  saveError: string | null
  exportModalOpen: boolean
  exportSelection: { start: number; end: number } | null
  exportModalTab: 'mp4' | 'jianying' | 'package'
  cropModalClipId: string | null
  projectModalOpen: boolean
  shortcutsModalOpen: boolean
  shortcutProfile: ShortcutProfile
  setShortcutProfile: (profile: ShortcutProfile) => void
  cacheModalOpen: boolean
  coverModalOpen: boolean
  historyPanelOpen: boolean
  audioMixerOpen: boolean
  trackPointPickMode: { target: 'subject_track' | 'privacy_blur'; clipId: string } | null
  pickedTrackPoint: { x: number; y: number }
  removalBoxPickMode: { clipId: string } | null
  pickedRemovalBox: { x: number; y: number; w: number; h: number }
  showMaskGizmo: boolean
  copiedAttributes: CopiedClipAttributes | null
  pasteAttributesModalOpen: boolean
  coverFrameDataUrl: string | null
  toast: { text: string; type: 'info' | 'success' | 'error'; undoTarget?: ProjectState } | null

  // Undo/Redo history
  past: ProjectState[]
  historyLabels: string[]
  future: ProjectState[]
  futureLabels: string[]

  // Initialization & Persistence
  bootstrap: (draftId?: string) => Promise<void>
  refreshProjects: () => Promise<void>
  refreshLuts: () => Promise<void>
  refreshPresets: () => Promise<void>
  flushPendingSave: () => Promise<boolean>
  recoverCopy: () => Promise<void>
  openProject: (id: string) => Promise<void>
  reloadCurrentProject: (workerUpdate?: boolean) => Promise<void>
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
  showToast: (text: string, type?: 'info' | 'success' | 'error', undoTarget?: ProjectState) => void

  // UI controls
  setLeftTab: (tab: LeftTab) => void
  setInspectorTab: (tab: InspectorTab) => void
  inspectorFocus: {section:'motion'|'speed'} | null
  focusClipInspector: (section:'motion'|'speed') => void
  setToolMode: (mode: ToolMode) => void
  toggleMagnet: () => void
  setPreviewMode: (mode: PreviewMode) => void
  togglePreviewProxyMode: () => void
  setAudioMixerOpen: (open: boolean) => void
  setTrackPointPickMode: (mode: { target: 'subject_track' | 'privacy_blur'; clipId: string } | null) => void
  setPickedTrackPoint: (pt: { x: number; y: number }) => void
  setRemovalBoxPickMode: (mode: { clipId: string } | null) => void
  setPickedRemovalBox: (box: { x: number; y: number; w: number; h: number }) => void
  setShowMaskGizmo: (show: boolean) => void
  setPasteAttributesModalOpen: (open: boolean) => void
  copyClipAttributes: (clipId?: string) => void
  pasteClipAttributes: (options: PasteAttributesOptions, targetClipIds?: string[]) => void
  addMaskKeyframeAtPlayhead: (clipId: string) => void
  deleteMaskKeyframe: (clipId: string, kfId: string) => void
  clearMaskKeyframes: (clipId: string) => void
  autoBeatCutClips: (bgmId: string, beatStep: 1 | 2 | 4, scope?: 'selected' | 'v1') => void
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
  groupSelection: (dissolve?: boolean) => void
  moveSelectedClipsBy: (deltaSec: number, skipHistory?: boolean) => void
  moveSelectedItemsFromSnapshot: (snap: MultiTrackDragSnapshot, deltaSec: number, skipHistory?: boolean) => void
  moveClipAcrossTracks: (clipId: string, targetTrack: string, newStart: number, skipHistory?: boolean, base?: ProjectState, cursorTime?: number) => void
  reorderV1ClipToIndex: (clipId: string, targetIndex: number, skipHistory?: boolean) => void
  selectSubtitle: (id: string | null) => void
  selectBgm: (id: string | null) => void
  selectVoiceover: (id: string | null) => void
  selectAdjustment: (id: string | null) => void
  selectEffect: (id: string | null) => void
  selectSticker: (id: string | null) => void
  selectOverlay: (id: string | null) => void
  toggleLink: () => void
  toggleLinkType: (type: keyof LinkOptions) => void
  selectItems: (items: ItemRef[]) => void
  cutSelectedItems: () => void
  removeItems: (items: ItemRef[], cut?: boolean) => void
  editAtTime: (mode: CutMode, target?: ItemRef | 'all', time?: number) => void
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
  toggleTrackLock: (trackKey: string) => void
  toggleTrackHidden: (trackKey: string) => void
  toggleTrackSolo: (trackKey: string) => void
  setExportModalOpen: (open: boolean) => void
  openExportModal: (tab?: 'mp4' | 'jianying' | 'package') => void
  exportSelectedRange: () => void
  openCropModal: (clipId: string) => void
  closeCropModal: () => void
  setProjectFromServer: (project: ProjectState) => boolean
  setProjectModalOpen: (open: boolean) => void
  setShortcutsModalOpen: (open: boolean) => void
  setCacheModalOpen: (open: boolean) => void
  openCoverMaker: (dataUrl: string) => void
  closeCoverMaker: () => void

  // Project mutations & History
  pushUndoSnapshot: () => void
  mutateProject: (mutator: (draft: ProjectState) => ProjectState, skipHistory?: boolean, link?: LinkEdit) => void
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
  duplicateSequence: (seqId: string, ratio?: AspectRatio) => void
  createAspectVersions: (ratios: AspectRatio[], fit: FitMode | 'keep', reposition: boolean) => void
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
  pasteClip: (at?: number, data?: TimelineClipboard, targetTrack?: string) => void
  closeGapAt: (at: number) => void
  closeAllGaps: () => void
  duplicateClip: (clipId: string) => void
  deleteClip: (clipId: string) => void
  toggleClipDisabled: (clipId: string) => void
  moveV1Clip: (clipId: string, direction: -1 | 1) => void
  reorderV1Clips: (fromId: string, toId: string) => void
  trimClip: (clipId: string, sourceStart: number, sourceEnd: number, skipHistory?: boolean, original?: TimelineClip, base?: ProjectState) => void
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
  updateClipTransition: (scope: 'all' | 'selected' | { clipId: string }, patch: Partial<TransitionSettings>, skipHistory?: boolean) => void
  freezeFrameAtPlayhead: () => Promise<void>
  separateSelectedClipAudio: () => Promise<void>
  updateDeviceLutRule: (deviceType: string, lutId: string | null) => void

  // Markers
  addMarkerAtPlayhead: (label?: string, color?: string) => void
  updateMarker: (id: string, label: string, color: string) => void
  jumpToMarker: (direction: -1 | 1) => void
  nudgeVolume: (db: number) => void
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
  importSrtToTrack: (srtContent: string, trackIndex?: number, translation?: boolean) => number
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
let booting: Promise<void> | null = null

function cloneState(p: ProjectState): ProjectState {
  return JSON.parse(JSON.stringify(p)) as ProjectState
}

function editTime(s: EditorStore) {
  return s.previewMode === 'timeline' && !s.isPlaying && s.skimmerEnabled && s.skimmerTime !== null
    ? s.skimmerTime : s.playhead
}

function retainedSelection(p: ProjectState, state: EditorStore) {
  const refs = selectionRefs(state)
  if (!refs.length) return selectionState([])
  const present = new Set(timelineRanges(p).filter(item => !p.track_locks?.[item.track])
    .map(item => item.kind + ':' + item.id))
  for (const clip of p.clips) {
    if (clip.disabled && !p.track_locks?.[clip.track]) present.add('clip:' + clip.id)
  }
  return selectionState(refs.filter(item => present.has(item.kind + ':' + item.id)))
}

function restoredView(p: ProjectState, state: EditorStore) {
  return {
    ...controls(p), ...retainedSelection(p, state),
    playhead: Math.min(state.playhead, getTimelineDuration(p.clips, p)),
    skimmerTime: null, isPlaying: false,
  }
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

function controls(p: ProjectState) {
  return {
    magnetEnabled: p.magnet_enabled ?? true, trackLocks: { ...p.track_locks },
    trackHidden: { ...p.track_hidden }, trackMuted: defaultTrackMuted(p.track_muted), trackSolo: { ...p.track_solo },
  }
}

function removeLane(get: () => EditorStore, set: (patch: Partial<EditorStore>) => void, track: string) {
  const { project, trackLocks, mutateProject, showToast } = get()
  if (!project || !/^[VAT][2-8]$/.test(track)) return
  const kind = track[0]
  const index = Number(track.slice(1)) - 1
  const count = kind === 'A' ? getAudioTrackCount(project)
    : kind === 'V' ? getVideoTrackCount(project) : getSubtitleTrackCount(project)
  if (index >= count || (kind === 'V' && index < 2)) return
  const reason = removalBlocked(track, trackLocks)
  if (reason) return showToast(reason, 'info')
  mutateProject(p => {
    p.track_hidden = shiftTrackKeys(p.track_hidden, track)
    p.track_locks = shiftTrackKeys(p.track_locks, track)
    p.track_solo = shiftTrackKeys(p.track_solo, track)
    // A1/A2 in track_muted control the main video's vocal/background stems.
    // Independent audio lanes use track_hidden for their mute switches.
    if (kind !== 'A') p.track_muted = shiftTrackKeys(p.track_muted, track)
    if (kind === 'A') {
      p.audio_track_count = count - 1
      p.track_volumes = shiftTrackKeys(p.track_volumes, track)
      p.track_pans = shiftTrackKeys(p.track_pans, track)
      p.bgm_clips = p.bgm_clips.filter(b => (b.track_index ?? 0) !== index)
        .map(b => (b.track_index ?? 0) > index ? { ...b, track_index: b.track_index! - 1 } : b)
      p.voiceover_clips = (p.voiceover_clips || []).filter(v => (v.track_index ?? 1) !== index)
        .map(v => (v.track_index ?? 1) > index ? { ...v, track_index: v.track_index! - 1 } : v)
    } else if (kind === 'V') {
      p.video_track_count = count - 1
      p.clips = p.clips.filter(c => c.track !== track).map(c => {
        const rank = videoTrackRank(c.track)
        return rank > index + 1 ? { ...c, track: 'V' + (rank - 1) } : c
      })
    } else {
      p.subtitle_track_count = count - 1
      p.subtitle_track_styles = shiftTrackKeys(p.subtitle_track_styles, track, true)
      p.subtitles = p.subtitles.filter(s => (s.track_index ?? 0) !== index)
        .map(s => (s.track_index ?? 0) > index ? { ...s, track_index: s.track_index! - 1 } : s)
    }
    return p
  })
  const next = get().project
  if (!next || next === project) return
  const title = '移除' + (kind === 'V' ? '视频轨' : kind === 'A' ? '音频轨' : '字幕轨') + ' ' + track
  set({ ...controls(next), ...selectionState([]), historyLabels: [...get().historyLabels.slice(0, -1), title] })
  showToast('已' + title, 'info', project)
}

function snapshotSequence(p: ProjectState): TimelineSequence {
  const {
    aspect_ratio, fps, normalize_loudness, subtitle_style, clips, bgm_clips, subtitles,
    voiceover_clips = [], text_overlays = [], adjustment_clips = [], effect_clips = [],
    sticker_clips = [], markers = [], timeline_groups = [], track_locks = {}, track_hidden = {}, track_muted = {},
    track_solo = {}, track_volumes = {}, track_pans = {}, master_volume = 1, magnet_enabled = true,
    subtitle_track_styles = {},
  } = p
  return {
    id: p.active_sequence_id || 'seq_main', name: p.active_sequence_name || '时间线01',
    aspect_ratio, fps, normalize_loudness, subtitle_style, subtitle_track_styles, magnet_enabled,
    track_locks, track_hidden, track_muted, track_solo, track_volumes, track_pans, master_volume,
    clips, bgm_clips, subtitles, voiceover_clips, text_overlays, adjustment_clips, effect_clips,
    sticker_clips, markers, timeline_groups, video_track_count: getVideoTrackCount(p),
    audio_track_count: getAudioTrackCount(p), subtitle_track_count: getSubtitleTrackCount(p),
  }
}

function activateSequence(p: ProjectState, target: TimelineSequence): ProjectState {
  const snap = snapshotSequence(p)
  const list = (p.sequences || []).map(s => s.id === snap.id ? snap : s)
  if (!list.some(s => s.id === snap.id)) list.unshift(snap)
  if (!list.some(s => s.id === target.id)) list.push(target)
  const { id, name, ...fields } = structuredClone(target)
  return {
    ...p, ...fields, active_sequence_id: id, active_sequence_name: name, sequences: list,
    aspect_ratio: fields.aspect_ratio ?? p.aspect_ratio, fps: fields.fps ?? p.fps,
    normalize_loudness: fields.normalize_loudness ?? p.normalize_loudness,
    subtitle_style: fields.subtitle_style ?? p.subtitle_style, subtitle_track_styles: fields.subtitle_track_styles ?? {},
    voiceover_clips: fields.voiceover_clips ?? [], text_overlays: fields.text_overlays ?? [],
    adjustment_clips: fields.adjustment_clips ?? [], effect_clips: fields.effect_clips ?? [],
    sticker_clips: fields.sticker_clips ?? [], markers: fields.markers ?? [], timeline_groups: fields.timeline_groups ?? [],
  }
}

function afterSwitch(p: ProjectState) {
  return {
    ...controls(p), ...selectionState([]),
    playhead: 0, skimmerTime: null, isPlaying: false, timelineIn: null, timelineOut: null,
    previewMode: 'timeline' as const,
  }
}

let saving: Promise<boolean> | undefined
let lastSynced: ProjectState | undefined

function clearSaveTimer() {
  if (saveTimer !== null) window.clearTimeout(saveTimer)
  saveTimer = null
}

export function confirmedRevision(project: ProjectState) {
  return lastSynced?.id === project.id
    ? Math.max(lastSynced.revision ?? 0, project.revision ?? 0)
    : project.revision
}

function saveFailureMessage(error: unknown) {
  if (error instanceof Error && error.name === 'TimeoutError') return '保存超时，请检查本地引擎后重试'
  if (error instanceof TypeError && /fetch|network/i.test(error.message)) return isTauriDesktop()
    ? '无法连接本地引擎。重试时会重新连接，必要时重启引擎。' : '无法连接本地引擎，请恢复连接后重试'
  return error instanceof Error && error.message ? error.message : '无法确认工程已写入磁盘，请重试'
}

function validSaveResponse(project: ProjectState, id: string, revision: number) {
  return project?.id === id && typeof project.name === 'string' &&
    Number.isSafeInteger(project.revision) && project.revision! > revision &&
    Array.isArray(project.assets) && Array.isArray(project.clips) &&
    Array.isArray(project.bgm_clips) && Array.isArray(project.subtitles)
}

// Undo should only roll back the user's edit. Project snapshots from before a
// worker finished would otherwise delete its new subtitles on the next save.
function mergeWorkerHistory(state: EditorStore, before: ProjectState, remote: ProjectState) {
  function update(snapshots: ProjectState[], labels: string[]) {
    const kept: ProjectState[] = []
    const titles: string[] = []
    snapshots.forEach((snapshot, index) => {
      try {
        kept.push(mergeWorkerEdits(before, snapshot, remote, snapshotSequence))
        titles.push(labels[index] ?? '历史操作')
      } catch (error) {
        // An old undo point may refer to a removed timeline. Never let that
        // prevent a different, still valid timeline from being saved.
        if (!(error instanceof RemovedSequenceError)) throw error
      }
    })
    return [kept, titles] as const
  }
  const [past, historyLabels] = update(state.past, state.historyLabels)
  const [future, futureLabels] = update(state.future, state.futureLabels)
  return { past, historyLabels, future, futureLabels }
}

export async function saveCurrentProject(): Promise<boolean> {
  const { project, flushPendingSave } = useEditorStore.getState()
  if (!project) return false
  const saved = await flushPendingSave()
  const current = useEditorStore.getState()
  if (current.project?.id !== project.id) return false
  if (saved && current.saveStatus === 'saved') {
    current.showToast('工程已保存', 'success')
    return true
  }
  current.showToast('保存失败，' + (current.saveError || '工程仍有未保存的修改，请重试'), 'error')
  return false
}

export async function ensureTimelineSaved(project: ProjectState) {
  const saved = await useEditorStore.getState().flushPendingSave()
  const state = useEditorStore.getState()
  if (!saved || state.saveStatus !== 'saved' || state.project?.id !== project.id ||
      state.project.active_sequence_id !== project.active_sequence_id)
    throw new Error('工程未保存或时间线已切换，请重试')
}

function mainInOrder(project: ProjectState) {
  const main = project.clips.filter(c => c.track === 'V1')
  return project.magnet_enabled === false
    ? main.sort((a, b) => a.timeline_start - b.timeline_start)
    : main
}

export const useEditorStore = create<EditorStore>((set, get) => ({
  startup: 'starting',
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
  clipboard: null,
  linkOptions: {},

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
  timelineFitVersion: 0,
  showDisabledClips: false,
  snapEnabled: true,
  showV1Stems: false,
  globalLutBypass: false,
  audioAbBypass: false,
  stabilizeCropPreview: null,
  splitCompare: false,
  splitPos: 0.5,
  monitorView: initialView(),
  updateMonitorView: patch => set(s => ({ monitorView: { ...s.monitorView, ...patch } })),
  zoomMonitor: (direction, anchor) => set(s => ({ monitorView: zoomed(s.monitorView, direction, anchor) })),
  previewFullscreen: false,
  trackMuted: defaultTrackMuted(),
  trackLocks: {},
  trackHidden: {},
  trackSolo: {},
  saveStatus: 'saved',
  saveError: null,
  exportModalOpen: false,
  exportSelection: null,
  exportModalTab: 'mp4',
  cropModalClipId: null,
  projectModalOpen: false,
  shortcutsModalOpen: false,
  shortcutProfile: readProfile(),
  setShortcutProfile: profile => {
    set({ shortcutProfile: profile })
    if (!saveProfile(profile)) get().showToast('键位已切换，本次会话结束后恢复默认', 'info')
  },
  cacheModalOpen: false,
  coverModalOpen: false,
  historyPanelOpen: false,
  audioMixerOpen: false,
  trackPointPickMode: null,
  pickedTrackPoint: { x: 0.5, y: 0.35 },
  removalBoxPickMode: null,
  pickedRemovalBox: { x: 0.76, y: 0.05, w: 0.18, h: 0.08 },
  showMaskGizmo: true,
  copiedAttributes: null,
  pasteAttributesModalOpen: false,
  coverFrameDataUrl: null,
  toast: null,

  past: [],
  historyLabels: [],
  future: [],
  futureLabels: [],

  showToast: (text, type = 'info', undoTarget) => {
    if (toastTimer) window.clearTimeout(toastTimer)
    set({ toast: undoTarget ? { text, type, undoTarget } : { text, type } })
    toastTimer = window.setTimeout(() => set({ toast: null }), undoTarget ? 5200 : 3200)
  },

  bootstrap: (draftId) => {
    // React StrictMode, repeated clicks and a lost POST response must never
    // cause a second automatic draft creation. Only health probes auto-retry.
    if (booting) return booting
    if (get().startup === 'ready') return Promise.resolve()
    const retry = get().startup instanceof StartupError
    set({ startup: 'starting', projects: [] })
    booting = (async () => {
      let engine
      try {
        engine = await prepareEngine(retry)
        set({ startup: 'drafts' })
        const [projects, luts] = await Promise.all([api.listProjects(), api.listLuts()])
        if (!Array.isArray(projects) || !Array.isArray(luts)) throw new Error('无法识别本地引擎返回的草稿或色彩表')
        set({ projects, luts })
        if (!get().project) {
          if (draftId && !projects.some(p => p.id === draftId)) throw new Error('该草稿已移出，请重新选择')
          if (projects.length) await get().openProject(draftId ?? projects[0].id)
          else await get().createProject('我的第一个 Vlog 粗剪', '16:9')
        }
        if (!get().project) throw new Error('未能载入草稿，请重新检查工程目录')
        set({ startup: 'ready' })
        // GPU probing and font/voice enumeration can take seconds. Never
        // block project access or replace an intervening user edit with them.
        const initial = get()
        const load = async <K extends 'systemInfo' | 'localFonts' | 'ttsVoices' | 'userPresets' | 'sfxLibrary'>(
          key: K, data: Promise<EditorStore[K]>,
        ) => {
          try {
            const value = await data
            if (get()[key] === initial[key]) set({ [key]: value } as Pick<EditorStore, K>)
          } catch { /* Optional resources are independent of editing. */ }
        }
        void load('systemInfo', api.getSystemInfo())
        void load('localFonts', api.listFonts().then(r => r.fonts || []))
        void load('ttsVoices', api.listTtsVoices())
        void load('userPresets', api.getPresets())
        void load('sfxLibrary', api.listSfx().then(r => r.items || []))
      } catch (e) {
        set({ startup: e instanceof StartupError ? e : new StartupError(
          get().startup === 'drafts' ? '载入草稿失败' : '无法启动本地引擎',
          e instanceof TypeError || (e instanceof Error && e.name === 'TimeoutError')
            ? '请检查本地引擎和工程目录是否可用，然后重试。' : String(e instanceof Error ? e.message : e).slice(0, 300),
          engine,
        ) })
      }
    })().finally(() => { booting = null })
    return booting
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

  flushPendingSave: () => {
    clearSaveTimer()
    if (saving) return saving
    const id = get().project?.id
    if (!id || get().saveStatus === 'saved') return Promise.resolve(true)
    const reconnect = get().saveStatus === 'error' && isTauriDesktop()

    // Autosave, Ctrl+S and desktop close join the same write. A write only
    // acknowledges its own snapshot, never edits made while it was in flight.
    const drain = async (): Promise<boolean> => {
      // Reopen only a dead sidecar. Do not reload the last on-disk project:
      // the unsaved in-memory snapshot must still go through revision checks.
      if (reconnect) {
        set({ saveStatus: 'saving', saveError: null })
        await prepareEngine(true)
      }
      while (get().project?.id === id && get().saveStatus !== 'saved') {
        clearSaveTimer()
        const latest = get().project!
        const original = lastSynced?.id === id ? lastSynced : latest
        let base = original
        let pending = latest
        set({ saveStatus: 'saving', saveError: null })
        for (let retry = 0; ; retry++) {
          if (retry === 5) throw new Error('后台仍在更新工程，请稍后重试')
          const revision = base.revision ?? 0
          const response = await api.saveEdits(pending, revision)
          const current = get().project
          if (!current || current.id !== id) return false
          if (!response || !validSaveResponse('conflict' in response ? response.conflict : response, id, revision))
            throw new Error('未收到完整的新版工程，请检查本地引擎后重试')
          if ('conflict' in response) {
            pending = mergeWorkerEdits(base, pending, response.conflict, snapshotSequence)
            base = response.conflict
            continue
          }
          // Keep the local object identity on a normal ACK: export and other
          // commands use it to detect intervening user edits.
          const updated = pending === latest ? current : current === latest ? response
            : mergeWorkerEdits(latest, current, response, snapshotSequence)
          const history = base === original ? {} : mergeWorkerHistory(get(), original, base)
          lastSynced = response
          set({
            ...history,
            ...(updated === current ? {} : { project: updated, ...controls(updated) }),
            saveStatus: current === latest ? 'saved' : 'dirty',
            saveError: null,
          })
          break
        }
      }
      return get().project?.id === id && get().saveStatus === 'saved'
    }
    saving = Promise.resolve().then(drain).catch(error => {
      if (get().project?.id === id) {
        clearSaveTimer()
        set({ saveStatus: 'error', saveError: saveFailureMessage(error) })
      }
      return false
    }).finally(() => { saving = undefined })
    return saving
  },

  recoverCopy: async () => {
    const snapshot = get().project
    if (!snapshot || get().saveStatus !== 'error' || saving)
      throw new Error('工程状态已变化，请返回编辑后重新确认')
    if (isTauriDesktop()) {
      await prepareEngine(true)
      if (get().project !== snapshot || get().saveStatus !== 'error' || saving)
        throw new Error('重新连接期间工程已有变化，请返回编辑后重新确认')
    }
    const copy = await api.recoverCopy(snapshot)
    if (!copy || copy.id === snapshot.id || !copy.id || !validSaveResponse(copy, copy.id, 0))
      throw new Error('未收到恢复副本的写盘确认，当前编辑仍保留')
    void get().refreshProjects().catch(() => {})
    if (get().project !== snapshot || get().saveStatus !== 'error')
      throw new Error('副本已存入草稿箱。当前编辑有变化，已保留当前窗口')
    clearSaveTimer()
    set({
      project: copy, ...controls(copy), ...selectionState([]), tasks: [],
      previewMode: 'timeline', sourcePreviewAssetId: copy.assets[0]?.id ?? null,
      isPlaying: false, skimmerTime: null, past: [], future: [], historyLabels: [], futureLabels: [],
      saveStatus: 'saved', saveError: null,
    })
    const missing = copy.assets.filter(a => a.source_missing).length
    get().showToast('已打开恢复副本' + (missing ? '，请在素材库重连 ' + missing + ' 份原片' : ''), 'success')
  },

  openProject: async (id: string) => {
    if (!await get().flushPendingSave() || get().saveStatus !== 'saved') {
      get().showToast('当前工程尚未保存，请重试后再切换', 'error')
      return
    }
    const original = get().project
    const proj = await api.getProject(id)
    const mag = proj.magnet_enabled ?? true
    proj.clips = recomputeV1(proj.clips, mag)
    if (!proj.markers) proj.markers = []
    const tasks = await api.listTasks(id)
    if (get().project !== original || get().saveStatus !== 'saved') {
      get().showToast('加载期间当前工程有变化，已保留当前工程，请重新切换', 'info')
      return
    }
    set({
      project: proj,
      tasks,
      monitorView: initialView(),
      magnetEnabled: mag,
      trackLocks: { ...(proj.track_locks || {}) },
      trackHidden: { ...(proj.track_hidden || {}) },
      trackMuted: defaultTrackMuted(proj.track_muted),
      trackSolo: { ...(proj.track_solo || {}) },
      ...selectionState([]),
      previewMode: 'timeline',
      sourcePreviewAssetId: proj.assets[0]?.id ?? null,
      playhead: 0,
      isPlaying: false, skimmerTime: null,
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

  reloadCurrentProject: async (workerUpdate = false) => {
    const id = get().project?.id
    if (!id) return
    if (get().saveStatus !== 'saved') {
      if (!await get().flushPendingSave() || get().saveStatus !== 'saved') return
    }
    const cur = get().project
    if (!cur || cur.id !== id) return
    const fresh = await api.getProject(cur.id)
    if (get().project !== cur || (fresh.revision ?? 0) < (confirmedRevision(cur) ?? 0)) return
    const mag = fresh.magnet_enabled ?? get().magnetEnabled
    fresh.clips = recomputeV1(fresh.clips, mag)
    if (!fresh.markers) fresh.markers = []
    set((s) => ({
      ...(workerUpdate && (fresh.revision ?? 0) > (confirmedRevision(cur) ?? 0) ?
        mergeWorkerHistory(s, cur, fresh) : {}),
      project: fresh,
      magnetEnabled: mag,
      trackLocks: { ...(fresh.track_locks || s.trackLocks) },
      trackHidden: { ...(fresh.track_hidden || s.trackHidden) },
      trackMuted: fresh.track_muted ? defaultTrackMuted(fresh.track_muted) : s.trackMuted,
      trackSolo: { ...(fresh.track_solo || s.trackSolo) },
      saveStatus: 'saved',
      ...retainedSelection(fresh, s),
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
    if (!await get().flushPendingSave() || get().saveStatus !== 'saved') {
      get().showToast('当前工程尚未保存，请重试后再切换', 'error')
      return
    }
    const original = get().project
    const proj = await api.createProject(name, aspectRatio)
    if (!proj.markers) proj.markers = []
    await get().refreshProjects()
    if (get().project !== original || get().saveStatus !== 'saved') {
      get().showToast('当前工程有变化，新工程已保存在草稿箱', 'info')
      return
    }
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
      isPlaying: false, skimmerTime: null,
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
    if (!await get().flushPendingSave() || get().saveStatus !== 'saved')
      return get().showToast('当前工程尚未保存，请重试后再复制', 'error')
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
    if (get().project?.id === id && (!await get().flushPendingSave() || get().saveStatus !== 'saved'))
      return get().showToast('当前工程尚未保存，请重试后再删除', 'error')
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
    try {
      await ensureTimelineSaved(cur)
      get().pushUndoSnapshot()
      const res = await api.deleteAsset(cur.id, assetId)
      if (get().setProjectFromServer(res.project)) set((s) => ({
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
      await ensureTimelineSaved(cur)
      const res = await api.updateAsset(cur.id, assetId, { name: clean })
      get().setProjectFromServer(res.project)
      get().showToast(`已重命名素材为「${clean}」`, 'success')
    } catch (e) {
      get().showToast(`重命名失败: ${String(e)}`, 'error')
    }
  },

  rebuildProjectProxies: async (assetIds = [], force = false) => {
    const cur = get().project
    if (!cur) return
    try {
      await ensureTimelineSaved(cur)
      const res = await api.rebuildProxies(cur.id, assetIds, force)
      get().setProjectFromServer(res.project)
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
    if (task.project_id && task.project_id !== get().project?.id) return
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
        void get().reloadCurrentProject(true).catch(() =>
          get().showToast('后台任务已完成，工程刷新失败，请检查本地引擎', 'error'))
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
  inspectorFocus: null,
  focusClipInspector: (section) => {
    const st=get()
    const clip=st.project?.clips.find(c=>c.id===st.selectedClipId && !c.disabled)
    if (!clip) return st.showToast('请先选择一个视频或图片片段','info')
    const w=useWorkspace.getState()
    if (w.panels[w.layout].hideSettings) w.setPanels({hideSettings:false})
    if (st.selectedBgmId || st.selectedVoiceoverId || st.selectedSubtitleId || st.selectedEffectId ||
        st.selectedOverlayId || st.selectedStickerId || st.selectedAdjustmentId) st.selectClip(clip.id)
    set({inspectorTab:'video',inspectorFocus:{section}})
  },
  setToolMode: (toolMode) => {
    set({ toolMode, skimmerTime: null })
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
    if (get().trackLocks.V1) return get().showToast('请先解锁主轨再切换磁吸', 'info')
    const next = !get().magnetEnabled
    set({ magnetEnabled: next })
    if (get().project) {
      get().mutateProject((p) => ({
        ...p, magnet_enabled: next,
        clips: next ? [...p.clips.filter(c => c.track === 'V1').sort((a,b) => a.timeline_start - b.timeline_start),
          ...p.clips.filter(c => c.track !== 'V1')] : p.clips,
      }), false, {})
    }
    get().showToast(
      next ? '已开启主轨磁吸 (P) — V1 片段自动紧密贴合' : '已关闭主轨磁吸 (P) — V1 允许自由留空黑场',
      'info',
    )
  },
  toggleLinkType: (type) => set(s => ({ linkOptions: { ...s.linkOptions, [type]: s.linkOptions[type] === false } })),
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
    set({ trackPointPickMode, removalBoxPickMode: trackPointPickMode ? null : get().removalBoxPickMode })
    if (trackPointPickMode) {
      get().showToast('请在上方视频预览画面中直接点击要跟踪/打码的位置', 'info')
    }
  },
  setPickedTrackPoint: (pickedTrackPoint) => set({ pickedTrackPoint }),
  setRemovalBoxPickMode: (removalBoxPickMode) => {
    set({ removalBoxPickMode, trackPointPickMode: removalBoxPickMode ? null : get().trackPointPickMode })
    if (removalBoxPickMode) {
      get().showToast('请在上方视频预览画面中按住鼠标拖动，框选要消除的水印或物体区域', 'info')
    }
  },
  setPickedRemovalBox: (pickedRemovalBox) => set({ pickedRemovalBox }),
  setShowMaskGizmo: (showMaskGizmo) => set({ showMaskGizmo }),
  setPasteAttributesModalOpen: (pasteAttributesModalOpen) => {
    if (pasteAttributesModalOpen && !get().copiedAttributes) {
      get().showToast('请先在某个片段上「复制属性」(Ctrl+Shift+C)', 'info')
      return
    }
    set({ pasteAttributesModalOpen })
  },
  copyClipAttributes: (clipId) => {
    const { project, selectedClipId } = get()
    if (!project) return
    const cid = clipId || selectedClipId
    if (!cid) {
      get().showToast('请先选中一个视频/图片片段再复制属性', 'info')
      return
    }
    const clip = project.clips.find((c) => c.id === cid)
    if (!clip) return
    const asset = project.assets.find((a) => a.id === clip.asset_id)
    const cloned = JSON.parse(
      JSON.stringify({
        color: clip.color,
        transform: clip.transform,
        mask: clip.mask || {
          type: 'none',
          center_x: 0.5,
          center_y: 0.5,
          size: 0.55,
          angle: 0,
          feather: 0.08,
          invert: false,
          keyframes: [],
        },
        chroma_key: clip.chroma_key || { enabled: false, color: '#00B140', similarity: 0.26, smoothness: 0.1 },
        audio: clip.audio,
        animation: clip.animation || { in_type: 'none', in_duration: 0.5, out_type: 'none', out_duration: 0.5 },
        transition_in: clip.transition_in || { type: 'none', duration: 0.4 },
      }),
    )
    set({
      copiedAttributes: {
        sourceClipId: clip.id,
        sourceClipName: asset?.name || clip.id,
        ...cloned,
      },
    })
    get().showToast(`已复制「${asset?.name || '片段'}」的属性（Ctrl+Shift+V 可选择性批量粘贴）`, 'success')
  },
  pasteClipAttributes: (options, targetClipIds) => {
    const { project, copiedAttributes, selectedClipIds, selectedClipId, trackLocks } = get()
    if (!project || !copiedAttributes) {
      get().showToast('剪贴板暂无已复制的属性', 'info')
      return
    }
    const rawIds =
      targetClipIds && targetClipIds.length
        ? targetClipIds
        : selectedClipIds.length
          ? selectedClipIds
          : selectedClipId
            ? [selectedClipId]
            : []
    const validIds = new Set(
      rawIds.filter((cid) => {
        const c = project.clips.find((x) => x.id === cid)
        return c && !trackLocks[c.track]
      }),
    )
    if (!validIds.size) {
      get().showToast('请先选中至少一个未锁定轨道的目标片段', 'info')
      return
    }
    const anySelected =
      options.color || options.transform || options.maskAndChroma || options.audio || options.animAndTransition
    if (!anySelected) {
      get().showToast('请至少勾选一项要粘贴的属性', 'info')
      return
    }
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        if (!validIds.has(c.id)) return c
        const next = { ...c }
        if (options.color) next.color = JSON.parse(JSON.stringify(copiedAttributes.color))
        if (options.transform) next.transform = JSON.parse(JSON.stringify(copiedAttributes.transform))
        if (options.maskAndChroma) {
          next.mask = JSON.parse(JSON.stringify(copiedAttributes.mask))
          next.chroma_key = JSON.parse(JSON.stringify(copiedAttributes.chroma_key))
        }
        if (options.audio) next.audio = JSON.parse(JSON.stringify(copiedAttributes.audio))
        if (options.animAndTransition) {
          next.animation = JSON.parse(JSON.stringify(copiedAttributes.animation))
          next.transition_in = JSON.parse(JSON.stringify(copiedAttributes.transition_in))
        }
        return next
      }),
    }))
    set({ pasteAttributesModalOpen: false })
    get().showToast(`已将属性批量粘贴至 ${validIds.size} 个片段（支持 Ctrl+Z 撤销）`, 'success')
  },
  autoBeatCutClips: (bgmId, beatStep = 2, scope = 'v1') => {
    const { project, selectedClipIds, selectedClipId, trackLocks } = get()
    if (!project) return
    if (trackLocks['V1']) {
      get().showToast('V1 主轨已锁定，无法自动卡点剪辑', 'info')
      return
    }
    const ids = selectedClipIds.length ? selectedClipIds : selectedClipId ? [selectedClipId] : []
    try {
      const plan = beatCuts(project,bgmId,beatStep,scope==='selected' ? ids : undefined)
      get().mutateProject(p=>({...p,clips:plan.clips}))
      if (get().project !== project) get().showToast(plan.message,'success')
    } catch(error) {
      get().showToast(error instanceof Error ? error.message : String(error),'info')
    }
  },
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
      sourceOut: asset.media_type === 'image' ? 4 : asset.duration,
      isPlaying: false,
      shuttleSpeed: 1,
    })
  },

  setSourcePlayhead: (t) => {
    const asset = get().project?.assets.find((a) => a.id === get().sourcePreviewAssetId)
    const maxD = asset?.media_type === 'image' ? 4 : asset?.duration ?? 0
    set({ sourcePlayhead: Math.max(0, Math.min(maxD, t)) })
  },

  setSourceIn: (t) => {
    const { sourceOut, sourcePlayhead } = get()
    const v = Math.max(0, Math.min(t, sourceOut - 1 / (get().project?.fps || 30)))
    set({
      sourceIn: v,
      sourcePlayhead: sourcePlayhead < v ? v : sourcePlayhead,
    })
  },

  setSourceOut: (t) => {
    const asset = get().project?.assets.find((a) => a.id === get().sourcePreviewAssetId)
    const maxD = asset?.media_type === 'image' ? 4 : asset?.duration ?? t
    const { sourceIn, sourcePlayhead } = get()
    const v = Math.min(maxD, Math.max(t, sourceIn + 1 / (get().project?.fps || 30)))
    set({
      sourceOut: v,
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
      timelineIn: t,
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
      timelineOut: t,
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
        if (s.inspectorTab === 'subtitle' || (a?.media_type === 'image' && s.inspectorTab === 'audio')) {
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
        skimmerTime: null, isPlaying: s.previewMode === 'timeline' && s.isPlaying,
        previewMode: 'timeline',
      }
    }),
  setSelectedClipIds: (ids) => {
    const uniq = Array.from(new Set(ids))
    set({
      ...EMPTY_MULTI_SELECTION,
      selectedClipIds: uniq,
      selectedClipId: uniq[0] ?? null,
      ...(uniq.length && get().inspectorTab === 'subtitle' ? { inspectorTab:'video' as const } : {}),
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
  toggleClipInSelection: (id) => {
    const refs = selectionRefs(get())
    const hit = refs.find(r => r.kind === 'clip' && r.id === id)
    get().selectItems(hit ? refs.filter(r => r !== hit) : [...refs, { kind: 'clip', id }])
  },
  clearAllSelections: () => set(s => ({ ...selectionState([]), inspectorTab:s.inspectorTab==='subtitle' ? 'video' : s.inspectorTab })),
  selectItems: (items) => set(state => ({
    ...selectionState(state.project ? expandGroups(state.project, items, state.trackLocks) : items),
    previewMode: 'timeline', skimmerTime: null,
    isPlaying: get().previewMode === 'timeline' && get().isPlaying,
  })),
  groupSelection: (dissolve = false) => {
    const state = get()
    const { project, trackLocks, showToast } = state
    if (!project) return
    const refs = selectionRefs(state)
    const affected = matchingGroups(project, refs)
    if (dissolve && !affected.length) return showToast('请先选中组合', 'info')
    const members = expandGroups(project, refs, trackLocks)
    if (!dissolve) {
      const editable = selectedRanges(project, selectionState(members)).filter(r => !trackLocks[r.track])
      if (members.length < 2 || editable.length !== members.length) return showToast('请选择至少两个可用且未锁定的片段', 'info')
      if (affected.length === 1 && affected[0].members.length === members.length) return showToast('已是同一组合', 'info')
    }
    state.mutateProject(p => regroup(p, dissolve ? refs : members, dissolve))
    state.selectItems(dissolve ? refs : members)
    showToast(dissolve ? `已解除 ${affected.length} 个组合` : `已组合 ${members.length} 个片段`, 'success')
  },
  selectAllTimelineItems: () => {
    const { project, trackLocks } = get()
    if (!project) return
    const items = timelineRanges(project).filter(item => !trackLocks[item.track])
    get().selectItems(items)
    get().showToast(`已选中 ${selectionRefs(get()).length} 个未锁定片段`, 'info')
  },
  selectTimelineDirection: (anchorTime, direction, singleTrackKey = null) => {
    const { project, trackLocks } = get()
    if (!project) return 0
    const items = timelineRanges(project).filter(r => !trackLocks[r.track] &&
      (!singleTrackKey || r.track === singleTrackKey) &&
      (direction === 'forward' ? r.start >= anchorTime - 0.0001 : r.end <= anchorTime + 0.0001))
    get().selectItems(items)
    return selectionRefs(get()).length
  },

  selectSubtitle: (id) =>
    set((s) => ({
      ...(id ? { ...EMPTY_MULTI_SELECTION, previewMode: 'timeline' as const, skimmerTime: null, isPlaying: s.previewMode === 'timeline' && s.isPlaying } : {}),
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
      inspectorTab: id ? 'subtitle' : s.inspectorTab === 'subtitle' ? 'video' : s.inspectorTab,
    })),
  selectBgm: (id) =>
    set((s) => ({
      ...(id ? { ...EMPTY_MULTI_SELECTION, previewMode: 'timeline' as const, skimmerTime: null, isPlaying: s.previewMode === 'timeline' && s.isPlaying } : {}),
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
      ...(id ? { ...EMPTY_MULTI_SELECTION, previewMode: 'timeline' as const, skimmerTime: null, isPlaying: s.previewMode === 'timeline' && s.isPlaying } : {}),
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
      ...(id ? { ...EMPTY_MULTI_SELECTION, previewMode: 'timeline' as const, skimmerTime: null, isPlaying: s.previewMode === 'timeline' && s.isPlaying } : {}),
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
      ...(id ? { ...EMPTY_MULTI_SELECTION, previewMode: 'timeline' as const, skimmerTime: null, isPlaying: s.previewMode === 'timeline' && s.isPlaying } : {}),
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
      ...(id ? { ...EMPTY_MULTI_SELECTION, previewMode: 'timeline' as const, skimmerTime: null, isPlaying: s.previewMode === 'timeline' && s.isPlaying } : {}),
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
      ...(id ? { ...EMPTY_MULTI_SELECTION, previewMode: 'timeline' as const, skimmerTime: null, isPlaying: s.previewMode === 'timeline' && s.isPlaying } : {}),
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
      inspectorTab: id ? 'video' : s.inspectorTab,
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
      if (!st.isPlaying && st.sourcePlayhead >= st.sourceOut - 1e-7) {
        set({ sourcePlayhead: st.sourceIn, isPlaying: true, shuttleSpeed: 1 })
      } else {
        set({ isPlaying: !st.isPlaying, shuttleSpeed: 1 })
      }
      return
    }
    if (!st.project) return
    const dur = getTimelineDuration(st.project.clips, st.project)
    if (dur <= 0) return
    if (!st.isPlaying && st.playhead >= dur - 1e-7) {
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

  setPxPerSec: (v) => {
    if (Number.isFinite(v)) set({ pxPerSec: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, v)) })
  },

  fitTimelineToWidth: (viewportPx = 960) => {
    const proj = get().project
    if (!proj) return
    const dur = timelineExtent(proj)
    if (!Number.isFinite(dur) || dur <= 0) return get().showToast('时间线中还没有片段', 'info')
    const target = fitZoom(dur, viewportPx)
    set(s => ({ pxPerSec: target, timelineFitVersion: s.timelineFitVersion + 1 }))
    get().showToast(target * dur > viewportPx ? '已到最小缩放比例，仍需横向滚动' : '已适配全片 (Shift+Z)', 'info')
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
  toggleTrackLock: (trackKey) => {
    const next = { ...get().trackLocks, [trackKey]: !get().trackLocks[trackKey] }
    const state = get()
    const selected = state.project && next[trackKey] ? selectedRanges(state.project, state).filter(r => r.track !== trackKey) : null
    set({ trackLocks: next, ...(selected && state.project ? selectionState(expandGroups(state.project, selected, next)) : {}) })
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
  setExportModalOpen: (open) => set({ exportModalOpen: open, exportSelection: null }),
  openExportModal: (tab = 'mp4') => set({ exportModalOpen: true, exportModalTab: tab, exportSelection: null }),
  exportSelectedRange: () => {
    const s = get()
    if (!s.project) return
    const items = selectedRanges(s.project, s)
    if (!items.length) return s.showToast('请先选中需要导出的片段', 'info')
    set({
      exportSelection:{ start:Math.min(...items.map(c => c.start)), end:Math.max(...items.map(c => c.end)) },
      exportModalOpen:true, exportModalTab:'mp4', isPlaying:false, skimmerTime:null,
    })
  },
  openCropModal: (clipId) => set({ cropModalClipId: clipId, isPlaying: false }),
  closeCropModal: () => set({ cropModalClipId: null }),
  setProjectFromServer: (project) => {
    // A delayed response must never replace a newer edit or unrelated project.
    // A pending versioned save will pick up this change in its conflict merge.
    const { project: current, saveStatus } = get()
    if (current && (current.id !== project.id || (project.revision ?? 0) < (confirmedRevision(current) ?? 0)))
      return false
    if (saveStatus !== 'saved') {
      if (saveStatus !== 'error') void get().flushPendingSave().then(saved => {
        const latest = get().project
        if (saved && latest?.id === project.id && (confirmedRevision(latest) ?? 0) < (project.revision ?? 0))
          get().setProjectFromServer(project)
      })
      return false
    }
    const mag = project.magnet_enabled ?? get().magnetEnabled
    project.clips = recomputeV1(project.clips, mag)
    set({ project, ...controls(project), saveStatus: 'saved', saveError: null })
    return true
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
      future: [], futureLabels: [],
    }))
  },

  mutateProject: (mutator, skipHistory = false, link) => {
    const current = get().project
    if (!current) return
    const snapshot = current
    const next = mutator(cloneState(current))
    cleanGroups(next)
    const mag = next.magnet_enabled ?? get().magnetEnabled
    next.clips = recomputeV1(next.clips, mag)
    if (link && get().linkEnabled) followMain(link.base ?? current, next, get().trackLocks, get().linkOptions, link)
    if (changesLockedTrack(current, next, get().trackLocks)) {
      get().showToast('操作会修改锁定轨道，请先解锁', 'info')
      return
    }
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false })
    const summaryLabel = (() => {
      if ((next.timeline_groups?.length || 0) !== (current.timeline_groups?.length || 0)) return `组合变更 · ${ts}`
      if (next.clips.length !== current.clips.length) return `轨道片段变更 (${next.clips.length}) · ${ts}`
      if ((next.effect_clips?.length || 0) !== (current.effect_clips?.length || 0)) return `特效轨变更 · ${ts}`
      if ((next.sticker_clips?.length || 0) !== (current.sticker_clips?.length || 0)) return `贴纸轨变更 · ${ts}`
      if (next.bgm_clips.length !== current.bgm_clips.length) return `音频轨变更 · ${ts}`
      if (next.subtitles.length !== current.subtitles.length) return `字幕轨变更 · ${ts}`
      return `参数 / 画面编辑 · ${ts}`
    })()

    set((s) => ({
      project: next,
      playhead: Math.min(s.playhead, getTimelineDuration(next.clips, next)),
      past: skipHistory ? s.past : [...s.past.slice(-39), snapshot],
      historyLabels: skipHistory ? s.historyLabels : [...s.historyLabels.slice(-39), summaryLabel],
      future: skipHistory ? s.future : [],
      futureLabels: skipHistory ? s.futureLabels : [],
      saveStatus: 'dirty',
    }))

    if (saveTimer) window.clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => { void get().flushPendingSave() }, 600)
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
      ...restoredView(prev, get()),
      past: past.slice(0, -1),
      historyLabels: historyLabels.slice(0, -1),
      future: [cloneState(project), ...future.slice(0, 39)],
      futureLabels: [poppedLabel, ...futureLabels.slice(0, 39)],
      saveStatus: 'dirty',
    })
    void get().flushPendingSave()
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
      ...restoredView(nxt, get()),
      past: [...past.slice(-39), cloneState(project)],
      historyLabels: [...historyLabels.slice(-39), restoredLabel],
      future: future.slice(1),
      futureLabels: futureLabels.slice(1),
      saveStatus: 'dirty',
    })
    void get().flushPendingSave()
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
      ...restoredView(target, get()),
      past: past.slice(0, idx),
      historyLabels: historyLabels.slice(0, idx),
      future: skipped,
      futureLabels: skippedLabels,
      saveStatus: 'dirty',
    })
    void get().flushPendingSave()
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
    if (get().trackLocks[track]) {
      get().showToast(`${track} 已锁定，请先解锁轨道`, 'info')
      return
    }
    const cur = get().project
    if (!cur) return
    const asset = cur.assets.find((a) => a.id === assetId)
    if (!asset) return
    const lutId = asset.default_lut_id ?? cur.device_lut_rules[asset.device_type] ?? null
    const newId = `clip_${Math.random().toString(36).slice(2, 10)}`
    const isOverlay = track !== 'V1'
    const tlStart =
      customTimelineStart !== undefined
        ? Math.max(0, customTimelineStart)
        : isOverlay
          ? get().playhead
          : getTimelineDuration(cur.clips.filter(c => c.track === 'V1'))
    const sStart = customStart !== undefined ? Math.max(0, customStart) : 0
    const defaultDur = asset.media_type === 'image' ? 4.0 : asset.duration
    const sEnd =
      customEnd !== undefined
        ? Math.min(Math.max(asset.duration, defaultDur), Math.max(sStart + 1 / (cur.fps || 30), customEnd))
        : defaultDur

    const clip: TimelineClip = {
      id: newId,
      asset_id: asset.id,
      track,
      source_start: sStart,
      source_end: sEnd,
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
      clips: isOverlay ? [...p.clips, clip] : insertMain(p.clips, [clip], tlStart, p.magnet_enabled !== false),
    }), false, isOverlay ? undefined : {})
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
      playhead: get().project?.clips.find(c => c.id === newId)?.timeline_start ?? tlStart,
      skimmerTime: null,
      isPlaying: false,
      inspectorTab: asset.media_type === 'image' || get().inspectorTab === 'subtitle' ? 'video' : get().inspectorTab,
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

  removeVideoTrack: (trackName) => removeLane(get, set, trackName),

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

  removeAudioTrack: (trackIndex) => removeLane(get, set, 'A' + (trackIndex + 1)),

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

  splitBgmAtTime: (id, time) => get().editAtTime('split', { kind: 'bgm', id }, time),

  duplicateBgmClip: (bgmId) => {
    const cur = get().project
    if (!cur) return
    const bgm = cur.bgm_clips.find((b) => b.id === bgmId)
    if (!bgm || get().trackLocks['A' + ((bgm.track_index ?? 0) + 1)]) return
    const dur = audioDuration(bgm)
    const newId = `bgm_${Math.random().toString(36).slice(2, 10)}`
    get().mutateProject((p) => ({
      ...p,
      bgm_clips: [
        ...p.bgm_clips,
        {
          ...JSON.parse(JSON.stringify(bgm)),
          id: newId,
          timeline_start: bgm.timeline_start + dur,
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

  splitVoiceoverAtTime: (id, time) => get().editAtTime('split', { kind: 'vo', id }, time),

  extractClipAudioToTrack: async (clipId, kind = 'original') => {
    const cur = get().project
    if (!cur) return
    try {
      await ensureTimelineSaved(cur)
      get().showToast('正在从视频片段分离音频到独立音频轨...', 'info')
      const clip = cur.clips.find(c => c.id === clipId)
      if (!clip || clip.disabled || clip.is_compound || get().trackLocks[clip.track]) return get().showToast('请选中未锁定的视频片段', 'info')
      const ranges = timelineRanges(cur)
      const targetTrack = Array.from({ length: 8 }, (_, i) => i).find(i => {
        const track = 'A' + (i + 1)
        return !get().trackLocks[track] && !ranges.some(r => r.track === track &&
          r.end > clip.timeline_start && r.start < clip.timeline_start + clipDuration(clip))
      })
      if (targetTrack == null) return get().showToast('没有可用的未锁定音频轨道', 'info')
      const res = await api.extractClipAudio(cur.id, clipId, kind, targetTrack)
      if (get().project?.id !== res.project.id) return
      get().pushUndoSnapshot()
      if (!get().setProjectFromServer(res.project)) return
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
    if (get().trackLocks.ADJ) {
      get().showToast('目标轨道已锁定', 'info')
      return ''
    }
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

  deleteAdjustmentClip: (id) => get().removeItems([{ kind: 'adj', id }]),

  createSequence: (name) => {
    const cur = get().project
    if (!cur) return
    const newName = name?.trim() || `时间线${String(Math.max(1, cur.sequences?.length || 0) + 1).padStart(2, '0')}`
    const next: TimelineSequence = {
      ...snapshotSequence(cur), id: `seq_${crypto.randomUUID()}`, name: newName,
      clips: [], bgm_clips: [], voiceover_clips: [], text_overlays: [], adjustment_clips: [],
      effect_clips: [], sticker_clips: [], markers: [], timeline_groups: [], subtitles: [],
      video_track_count: 2, audio_track_count: 2, subtitle_track_count: 1,
      track_hidden: {}, track_locks: {}, track_muted: {}, track_solo: {}, track_volumes: {}, track_pans: {},
      subtitle_track_styles: {}, master_volume: 1,
    }
    get().mutateProject(p => activateSequence(p, next))
    set(afterSwitch(get().project!))
    get().showToast(`已新建并切换到「${newName}」`, 'success')
  },

  switchSequence: (seqId) => {
    const cur = get().project
    const target = cur?.sequences?.find(s => s.id === seqId)
    if (!cur || !target || (cur.active_sequence_id || 'seq_main') === seqId) return
    get().mutateProject(p => activateSequence(p, target))
    set(afterSwitch(get().project!))
    get().showToast(`已切换到「${target.name}」`, 'info')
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

  createAspectVersions: (ratios, fit, reposition) => {
    const cur = get().project
    if (!cur || !ratios.length) return
    const src = snapshotSequence(cur)
    const names = new Set((cur.sequences || []).map(s => s.name))
    names.add(src.name)
    const fitClone = (clip: TimelineClip): TimelineClip => {
      if (fit === 'keep') return clip
      return {
        ...clip, transform: { ...clip.transform, fit_mode: fit },
        compound_children: clip.compound_children?.map(v =>
          fitClone(v as unknown as TimelineClip) as unknown as Record<string,unknown>),
      }
    }
    const versions = [...new Set(ratios)].map(ratio => {
      const next = structuredClone(src)
      next.id = 'seq_' + crypto.randomUUID()
      const base = src.name + ' · ' + canvasLabels[ratio]
      next.name = base
      let n = 2
      while (names.has(next.name)) next.name = base + ' ' + n++
      names.add(next.name)
      next.aspect_ratio = ratio
      next.clips = next.clips.map(c=>c.track==='V1' ? fitClone(c) : c)
      if (reposition) next.subtitle_style = {
        ...(next.subtitle_style || cur.subtitle_style), pos_y: aspectNumber(ratio)<1 ? .78 : .88,
      }
      return next
    })
    get().mutateProject(p => {
      const active = activateSequence(p,versions[0])
      return {...active, sequences:[...(active.sequences || []), ...versions.slice(1)]}
    })
    set(afterSwitch(get().project!))
    get().showToast('已另建 '+versions.length+' 个版本，可逐一检查构图或批量导出','success')
  },

  duplicateSequence: (seqId, ratio) => {
    const cur = get().project
    if (!cur) return
    const src = seqId === (cur.active_sequence_id || 'seq_main')
      ? snapshotSequence(cur) : cur.sequences?.find(s => s.id === seqId)
    if (!src) return
    const next = structuredClone(src)
    next.id = `seq_${crypto.randomUUID()}`
    const suffix = ratio ? canvasLabels[ratio] : '副本'
    const base = `${src.name} · ${suffix}`
    next.name = base
    let n = 2
    while (cur.sequences?.some(s => s.name === next.name)) next.name = `${base} ${n++}`
    if (ratio) {
      next.aspect_ratio = ratio
      next.subtitle_style = { ...(next.subtitle_style || cur.subtitle_style), pos_y: aspectNumber(ratio)<1 ? 0.78 : 0.88 }
    }
    get().mutateProject(p => activateSequence(p, next))
    set(afterSwitch(get().project!))
    get().showToast(`已创建独立版本「${next.name}」，可单独调整构图和字幕`, 'success')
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
    if (get().saveStatus !== 'saved')
      return get().showToast('请先保存当前修改，再从草稿箱选择备份', 'error')
    try {
      const res = filename
        ? await api.restoreBackupFile(cur.id, filename)
        : await api.restoreProjectBackup(cur.id)
      if (!get().setProjectFromServer(res.project)) return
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

  splitClipAtTimelineTime: (id, time) => get().editAtTime('split', { kind: 'clip', id }, time),
  splitAtPlayhead: () => get().editAtTime('split'),
  splitAllTracksAtPlayhead: () => get().editAtTime('split', 'all'),
  trimLeftAtPlayhead: () => get().editAtTime('left'),
  trimRightAtPlayhead: () => get().editAtTime('right'),
  editAtTime: (mode, target, time) => {
    const state = get()
    const { project, trackLocks } = state
    if (!project) return
    const at = frameTime(time ?? editTime(state), project.fps)
    const raw = target && target !== 'all' ? [target] : selectionRefs(state)
    const refs = expandGroups(project, raw, trackLocks)
    if (raw.length && !refs.length && target !== 'all') return state.showToast('组合包含已锁定或停用的片段', 'info')
    const draft = cloneState(project)
    const { result, removedLeft } = cutTimeline(draft, refs, at, mode, trackLocks, target === 'all')
    if (!result.length) {
      state.showToast('切点需在未锁定片段内，且两侧留足时长。复合片段请先解除复合', 'info')
      return
    }
    state.mutateProject(() => draft, false, mode === 'split' ? undefined : { trim: true, exclude: result })
    if (get().project === project) return
    state.selectItems(result)
    state.setPlayhead(at - removedLeft)
    if (target === 'all') state.showToast(`已分割 ${result.length} 个片段`, 'success')
  },

  // Jianying Up/Down arrow: jump to previous / next cut boundary or marker
  jumpToCutPoint: (direction) => {
    const { project, playhead } = get()
    if (!project) return
    const duration = getTimelineDuration(project.clips, project)
    const pts = new Set<number>([0, duration])
    for (const item of timelineRanges(project)) {
      pts.add(item.start)
      pts.add(item.end)
    }
    for (const m of project.markers || []) pts.add(m.time)
    const sorted = [...pts].filter(t => t <= duration).sort((a, b) => direction * (a - b))
    const target = sorted.find(t => direction * (t - playhead) > 0.0002)
    if (target !== undefined) set({ playhead: target, isPlaying: false, skimmerTime: null })
  },

  copySelectedClip: () => {
    const state = get()
    if (!state.project) return
    const refs = expandGroups(state.project, selectionRefs(state), state.trackLocks)
    const items = selectedRanges(state.project, selectionState(refs)).filter(r => !state.trackLocks[r.track])
    const clipboard = copyItems(state.project, items)
    if (!clipboard) return state.showToast('请先选中未锁定的片段', 'info')
    set({ clipboard })
    state.showToast(`已复制 ${items.length} 个片段`, 'info')
  },
  cutSelectedItems: () => get().removeItems(selectionRefs(get()), true),
  pasteClip: (at, data, targetTrack) => {
    const { project, trackLocks, playhead } = get()
    const clipboard = data ?? get().clipboard
    if (!clipboard || !project) return
    if (clipboard.projectId !== project.id || clipboard.clips.some(c => !c.is_compound && !project.assets.some(a => a.id === c.asset_id)))
      return get().showToast('请在原工程中复制仍可用的素材', 'info')
    const locked = clipboard.tracks.find(track => trackLocks[track])
    if (locked) return get().showToast(`轨道 ${locked} 已锁定，未粘贴`, 'info')
    if (targetTrack && trackLocks[targetTrack]) return get().showToast('目标轨道已锁定', 'info')
    let added: ItemRef[] = []
    try {
      get().mutateProject(p => {
        added = pasteItems(p, clipboard, frameTime(at ?? playhead, p.fps), trackLocks, targetTrack)
        p.video_track_count = getVideoTrackCount(p)
        p.audio_track_count = getAudioTrackCount(p)
        p.subtitle_track_count = getSubtitleTrackCount(p)
        return p
      }, false, {})
    } catch (err) {
      return get().showToast(err instanceof Error ? err.message : '无法粘贴', 'error')
    }
    if (get().project === project) return
    get().selectItems(added)
    if (at != null) get().setPlayhead(at)
    get().showToast(`已粘贴 ${added.length} 个片段`, 'success')
  },

  closeGapAt: (at) => {
    const { project, trackLocks, magnetEnabled } = get()
    if (!project || trackLocks.V1 || magnetEnabled) return
    const main = project.clips.filter(c => !c.disabled && c.track === 'V1')
    const from = Math.max(0, ...main.filter(c => c.timeline_start <= at).map(c => c.timeline_start + clipDuration(c)))
    const until = Math.min(...main.filter(c => c.timeline_start > at).map(c => c.timeline_start))
    if (!Number.isFinite(until) || from > at || until <= from) return
    get().mutateProject(p => ({
      ...p,
      clips: p.clips.map(c => c.track === 'V1' && c.timeline_start >= until
        ? { ...c, timeline_start: c.timeline_start - (until - from) } : c),
    }), false, {})
    get().setPlayhead(from)
  },

  closeAllGaps: () => {
    const { project, trackLocks, magnetEnabled, showToast, mutateProject } = get()
    if (!project || magnetEnabled || trackLocks.V1) return
    const main = project.clips.filter(c => !c.disabled && c.track === 'V1')
      .sort((a, b) => a.timeline_start - b.timeline_start)
    let end = 0
    let removed = 0
    let count = 0
    const starts = new Map<string, number>()
    for (const c of main) {
      const gap = c.timeline_start - end
      if (gap > 0.0001) { removed += gap; count++ }
      starts.set(c.id, Math.max(0, c.timeline_start - removed))
      end = Math.max(end, c.timeline_start + clipDuration(c))
    }
    if (!count) return showToast('主轨没有空隙', 'info')
    mutateProject(p => ({ ...p, clips: p.clips.map(c => starts.has(c.id)
      ? { ...c, timeline_start: starts.get(c.id)! } : c) }), false, {})
    if (get().project !== project) showToast(`已消除 ${count} 处主轨空隙，共 ${removed.toFixed(2)} 秒`, 'success')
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
    const ref: ItemRef = {kind:'clip', id:clipId}
    if (matchingGroups(cur,[ref]).length) {
      const members = expandGroups(cur,[ref],get().trackLocks)
      const items = selectedRanges(cur,selectionState(members))
      const data = copyItems(cur,items)
      if (!data) return get().showToast('组合含锁定或停用片段，请先解锁或恢复', 'info')
      get().pasteClip(Math.max(...items.map(item => item.end)), data)
      return
    }
    const newId = `clip_${Math.random().toString(36).slice(2, 10)}`
    const clone: TimelineClip = {
      ...JSON.parse(JSON.stringify(orig)),
      id: newId,
      timeline_start: orig.timeline_start + clipDuration(orig),
    }
    get().mutateProject((p) => {
      const arr = [...p.clips]
      arr.splice(idx + 1, 0, clone)
      return { ...p, clips: arr }
    }, false, {})
    get().selectClip(newId)
    get().showToast('已克隆一份片段 (Ctrl+D)', 'success')
  },

  deleteClip: (id) => get().removeItems([{ kind: 'clip', id }]),
  deleteSelectedClips: () => get().removeItems(selectionRefs(get()).filter(r => r.kind === 'clip')),
  deleteAllSelectedItems: () => get().removeItems(selectionRefs(get())),
  removeItems: (refs, cut = false) => {
    const { project, trackLocks, linkEnabled, linkOptions } = get()
    if (!project || !refs.length) return
    const all = timelineRanges(project)
    if (!cut) for (const c of project.clips) {
      if (c.disabled) all.push({ kind: 'clip', track: c.track, id: c.id, start: c.timeline_start, end: c.timeline_start })
    }
    const ids = new Set(expandGroups(project, refs, trackLocks).map(r => r.kind + ':' + r.id))
    const selected = all.filter(r => !trackLocks[r.track] && ids.has(r.kind + ':' + r.id))
    if (!selected.length) return get().showToast('未选中可编辑片段或轨道已锁定', 'info')
    // Linked deletion must never remove a single member of an unrelated group.
    const protectedMembers = new Set(project.timeline_groups?.flatMap(g => g.members.map(r => r.kind + ':' + r.id)))
    const linked = linkEnabled ? linkedDeletion(project, selected, trackLocks, linkOptions)
      .filter(r => !protectedMembers.has(r.kind + ':' + r.id)) : []
    const items = [...selected, ...linked]
    if (cut) set({ clipboard: copyItems(project, items, true) })
    get().mutateProject(p => deleteItems(p, items), false, {})
    if (get().project === project) return
    const removed = new Set(items.map(r => r.kind + ':' + r.id))
    set(selectionState(selectionRefs(get()).filter(r => !removed.has(r.kind + ':' + r.id))))
    get().showToast(`已${cut ? '剪切' : '删除'} ${selected.length} 项${linked.length ? '，联动 ' + linked.length + ' 项' : ''}，可按 Ctrl+Z 撤销`, 'info')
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
    }), false, {})
  },

  moveV1Clip: (clipId, direction) => {
    const project = get().project
    if (!project) return
    const index = mainInOrder(project).findIndex(c => c.id === clipId)
    if (index >= 0) get().reorderV1ClipToIndex(clipId, index + direction)
  },

  reorderV1Clips: (fromId, toId) => {
    const project = get().project
    if (!project) return
    const index = mainInOrder(project).findIndex(c => c.id === toId)
    if (index >= 0) get().reorderV1ClipToIndex(fromId, index)
  },

  trimClip: (clipId, sourceStart, sourceEnd, skipHistory = false, original, base) => {
    const { project, trackLocks, magnetEnabled } = get()
    const clip = original ?? project?.clips.find(c => c.id === clipId)
    if (!project || !clip || clip.disabled || clip.is_compound || trackLocks[clip.track]) return
    const asset = project.assets.find(a => a.id === clip.asset_id)
    const limit = asset && asset.media_type !== 'image' ? asset.duration : Math.max(60, sourceEnd)
    const min = clipHasSpeedCurve(clip) ? 0.001 : clip.speed / (project.fps || 30)
    const end = Math.min(limit, Math.max(min, sourceEnd))
    const start = Math.max(0, Math.min(sourceStart, end - min))
    const trimmed = trimVideoSource(clip, start, end)
    if (clip.track === 'V1' && magnetEnabled) trimmed.timeline_start = clip.timeline_start
    get().mutateProject(p => ({
      ...p, clips: (base ?? p).clips.map(c => c.id === clipId ? trimmed : c),
    }), skipHistory, clip.track === 'V1' ? { trim: true, base } : undefined)
  },

  updateClipSpeed: (clipId, speed) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) =>
        c.id === clipId
          ? retimeVideo(c, { speed: Math.max(0.25, Math.min(8.0, speed)), speed_curve_preset: 'none', speed_curve: [] })
          : c,
      ),
    }), false, {}),

  updateClipSpeedCurve: (clipId, preset, points, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) =>
          c.id === clipId
            ? retimeVideo(c, {
                speed_curve_preset: preset,
                speed_curve: [...points].sort((a, b) => a.x - b.x),
              })
            : c,
        ),
      }),
      skipHistory, {},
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
      (p) => {
        const playhead = get().playhead
        return {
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
              keyframes: [],
            }
            const nextMask: MaskSettings = { ...prev, ...patch }
            // If mask keyframes exist and geometry fields changed, auto-upsert keyframe at current playhead!
            const geomChanged =
              patch.points !== undefined ||
              patch.center_x !== undefined ||
              patch.center_y !== undefined ||
              patch.size !== undefined ||
              patch.angle !== undefined ||
              patch.feather !== undefined
            if (geomChanged && !patch.keyframes && prev.keyframes && prev.keyframes.length > 0 && nextMask.type !== 'none') {
              const dur = clipDuration(c)
              const localT = motionTime(playhead-c.timeline_start,dur,p.fps)
              const evalM = evaluateMaskAtLocalTime(prev, localT)
              const mergedKf: MaskKeyframe = {
                id: `mkf_${Math.random().toString(36).slice(2, 8)}`,
                time: localT,
                points: patch.points ?? evalM.points,
                center_x: patch.center_x ?? evalM.center_x,
                center_y: patch.center_y ?? evalM.center_y,
                size: patch.size ?? evalM.size,
                angle: patch.angle ?? evalM.angle,
                feather: patch.feather ?? evalM.feather,
              }
              const existingIdx = prev.keyframes.findIndex((k) => sameFrame(k.time,localT,p.fps))
              let nextKfs: MaskKeyframe[]
              if (existingIdx >= 0) {
                nextKfs = prev.keyframes.map((k, idx) =>
                  idx === existingIdx ? { ...mergedKf, id: k.id, time: k.time } : k,
                )
              } else {
                nextKfs = [...prev.keyframes, mergedKf].sort((a, b) => a.time - b.time)
              }
              nextMask.keyframes = nextKfs
            }
            if (patch.type === 'none') {
              nextMask.keyframes = []
            }
            return { ...c, mask: nextMask }
          }),
        }
      },
      skipHistory,
    ),

  addMaskKeyframeAtPlayhead: (clipId) => {
    const { project, playhead } = get()
    if (!project) return
    const clip = project.clips.find((c) => c.id === clipId)
    if (!clip || !clip.mask || clip.mask.type === 'none') {
      get().showToast('请先开启蒙版类型，再添加蒙版关键帧', 'info')
      return
    }
    const dur = clipDuration(clip)
    const localT = motionTime(playhead-clip.timeline_start,dur,project.fps)
    const cur = evaluateMaskAtLocalTime(clip.mask, localT)
    const kf: MaskKeyframe = {
      id: `mkf_${Math.random().toString(36).slice(2, 8)}`,
      time: localT,
      points: cur.points,
      center_x: Math.round(cur.center_x * 1000) / 1000,
      center_y: Math.round(cur.center_y * 1000) / 1000,
      size: Math.round(cur.size * 1000) / 1000,
      angle: Math.round(cur.angle * 10) / 10,
      feather: Math.round(cur.feather * 1000) / 1000,
    }
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        if (c.id !== clipId || !c.mask) return c
        const rest = (c.mask.keyframes || []).filter((x) => !sameFrame(x.time,localT,p.fps))
        return { ...c, mask: { ...c.mask, keyframes: [...rest, kf].sort((a, b) => a.time - b.time) } }
      }),
    }))
    get().showToast(`已在 ${localT.toFixed(1)}s 处打上蒙版关键帧 ◆`, 'success')
  },

  deleteMaskKeyframe: (clipId, kfId) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        if (c.id !== clipId || !c.mask) return c
        return { ...c, mask: { ...c.mask, keyframes: (c.mask.keyframes || []).filter((k) => k.id !== kfId) } }
      }),
    })),

  clearMaskKeyframes: (clipId) =>
    get().mutateProject((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        if (c.id !== clipId || !c.mask) return c
        return { ...c, mask: { ...c.mask, keyframes: [] } }
      }),
    })),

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
    const localT = motionTime(playhead-clip.timeline_start,dur,project.fps)
    if (get().trackLocks[clip.track]) return get().showToast('请先解锁当前轨道','info')
    if (clip.keyframes?.some(k=>sameFrame(k.time,localT,project.fps)))
      return get().showToast('当前帧已有关键帧，可直接调整参数','info')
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
        const rest = (c.keyframes || []).filter((x) => !sameFrame(x.time,localT,p.fps))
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
          const time = patch.time == null ? undefined : moveMotionKey(c.keyframes,kfId,patch.time,clipDuration(c),p.fps)
          const updated = c.keyframes
            .map((k) => (k.id === kfId ? { ...k, ...patch, time:time ?? k.time } : k))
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
    }), false, {})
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
            const localT = motionTime(playhead-c.timeline_start,dur,p.fps)
            const curEval = evaluateClipTransform(c, localT)
            const existingIdx = c.keyframes.findIndex((k) => sameFrame(k.time,localT,p.fps))
            const updatedKf: ClipKeyframe = {
              id: existingIdx >= 0 ? c.keyframes[existingIdx].id : `kf_${Math.random().toString(36).slice(2, 8)}`,
              time: existingIdx >= 0 ? c.keyframes[existingIdx].time : localT,
              scale: patch.scale ?? curEval.scale,
              pos_x: patch.pos_x ?? curEval.pos_x,
              pos_y: patch.pos_y ?? curEval.pos_y,
              rotation: patch.rotation ?? curEval.rotation,
              opacity: patch.opacity ?? curEval.opacity,
              easing: existingIdx >= 0 ? c.keyframes[existingIdx].easing || 'ease_in_out' : 'ease_in_out',
              bezier: existingIdx >= 0 ? c.keyframes[existingIdx].bezier : undefined,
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
    }), false, {}),

  updateClipTransition: (scope, patch, skipHistory = false) => {
    const state = get()
    const { project, trackLocks } = state
    if (!project) return
    if (trackLocks.V1) return state.showToast('请先解锁主轨', 'info')
    const wanted = scope === 'all' ? null : new Set(scope === 'selected'
      ? selectionRefs(state).filter(r => r.kind === 'clip').map(r => r.id)
      : [scope.clipId])
    const seams = transitionSeams(project.clips).filter(c => !wanted || wanted.has(c.id))
    if (!seams.length) return state.showToast('请选择前方紧接另一段的主轨片段', 'info')
    const changed = seams.filter(c => (patch.type != null && (c.transition_in?.type ?? 'none') !== patch.type)
      || ((patch.type ?? c.transition_in?.type) !== 'none' && patch.duration != null && c.transition_in?.duration !== patch.duration))
    if (!changed.length) {
      if (typeof scope === 'string') state.showToast('这些接缝已经使用相同的设置', 'info')
      return
    }
    const ids = new Set(changed.map(c => c.id))
    state.mutateProject(p => {
      changeTransitions(p.clips, ids, patch)
      return p
    }, skipHistory, {})
    if (get().project !== project && typeof scope === 'string') {
      state.showToast('已' + (patch.type === 'none' ? '移除' : '更新') + ' ' + ids.size + ' 处转场', 'success')
    }
  },

  freezeFrameAtPlayhead: async () => {
    const { project, playhead } = get()
    if (!project) return
    const hit = findActiveV1AtTime(project.clips, playhead)
    if (selectionRefs(get()).length && get().selectedClipId !== hit?.clip.id)
      return get().showToast('请将播放头移至选中的主轨片段内', 'info')
    if (get().trackLocks.V1) return get().showToast('主轨已锁定', 'info')
    if (!hit) {
      get().showToast('请将播放头移至一个有效视频片段上再定格', 'info')
      return
    }
    get().showToast('正在提取当前帧生成 3 秒定格画面...', 'info')
    try {
      await ensureTimelineSaved(project)
      const res = await api.freezeFrame(project.id, hit.clip.id, hit.sourceTime, 3.0)
      if (get().project?.id !== res.project.id) return
      get().pushUndoSnapshot()
      if (!get().setProjectFromServer(res.project)) return
      set(selectionState([{ kind: 'clip', id: res.freeze_clip_id }]))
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

  addMarkerAtPlayhead: (label, color = '#F59E0B') => {
    const t = frameTime(get().playhead, get().project?.fps || 30)
    const id = `mk_${Math.random().toString(36).slice(2, 8)}`
    get().mutateProject((p) => ({
      ...p,
      markers: [
        ...(p.markers || []),
        { id, time: t, label: label || `标记 ${((p.markers || []).length + 1)}`, color },
      ],
    }))
    get().showToast(`已在 ${t.toFixed(1)}s 添加时间轴标记点 (M)`, 'success')
  },

  updateMarker: (id, label, color) => get().mutateProject(p => ({
    ...p, markers: p.markers?.map(m => m.id === id ? { ...m, label: label.trim() || m.label, color } : m),
  })),

  jumpToMarker: direction => {
    const { project, playhead, showToast } = get()
    if (!project) return
    const marks = (project.markers ?? []).filter(m => direction * (m.time - playhead) > 0.0002)
      .sort((a, b) => direction * (a.time - b.time))
    if (!marks.length) return showToast(direction > 0 ? '后面没有标记' : '前面没有标记', 'info')
    set({ isPlaying: false, skimmerTime: null, playhead: marks[0].time })
  },

  nudgeVolume: db => {
    const state = get()
    if (!state.project) return
    const items = selectedRanges(state.project, state).filter(r =>
      !state.trackLocks[r.track] && ['clip', 'bgm', 'vo'].includes(r.kind) &&
      !(r.kind === 'clip' && state.project!.assets.some(a => a.media_type === 'image' &&
        a.id === state.project!.clips.find(c => c.id === r.id)?.asset_id)))
    if (!items.length) return state.showToast('请先选择带声音的片段', 'info')
    const selected = new Set(items.map(r => r.kind + ':' + r.id))
    const gain = (v: number, max = 2) => Math.min(max, Math.round(v * 10 ** (db / 20) * 100000) / 100000)
    state.mutateProject(p => {
      for (const c of p.clips) if (selected.has('clip:' + c.id)) {
        c.audio.vocals_volume = gain(c.audio.vocals_volume)
        c.audio.background_volume = gain(c.audio.background_volume)
      }
      for (const c of p.bgm_clips) if (selected.has('bgm:' + c.id)) c.volume = gain(c.volume, 1.5)
      for (const c of p.voiceover_clips ?? []) if (selected.has('vo:' + c.id)) c.volume = gain(c.volume)
      return p
    })
    state.showToast(`选中片段音量 ${db > 0 ? '+' : ''}${db} dB`, 'info')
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
    if (st.trackLocks['T' + (ti + 1)]) {
      st.showToast('该字幕轨道已锁定', 'info')
      return ''
    }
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
    get().selectSubtitle(id)
    get().setPlayhead(s)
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

  removeSubtitleTrack: (trackIndex) => removeLane(get, set, 'T' + (trackIndex + 1)),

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
              ...subtitleAt(s, ns, ne),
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
    const start = mapped ? mapped.end : raw.source_end
    const ti = raw.track_index ?? 0
    if (get().trackLocks['T' + (ti + 1)]) return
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
    get().selectSubtitle(newId)
    get().setPlayhead(start)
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
    if (get().project === cur) return
    if (get().selectedSubtitleId === subId || get().selectedSubtitleIds.includes(subId)) {
      const remaining = selectionRefs(get()).filter(r => r.kind !== 'sub' || r.id !== subId)
      if (remaining.length) set(selectionState(remaining))
      else get().clearAllSelections()
    }
    get().showToast('已删除该条字幕（未删视频画面）', 'info')
  },

  importSrtToTrack: (srtContent, trackIndex = 0, translation = true) => {
    const state = get()
    if (!state.project) return 0
    const ti = Math.max(0, Math.min(5, Math.round(trackIndex)))
    if (state.trackLocks['T'+(ti+1)]) {
      state.showToast('目标字幕轨已锁定，请先解锁或换一轨', 'info')
      return 0
    }
    const {format,cues,invalid} = parseCaptions(srtContent,ti,translation)
    if (!cues.length) {
      state.showToast('文件中没有可用的 SRT 或 WebVTT 字幕，请检查内容和时间码', 'error')
      return 0
    }
    state.mutateProject(p => ({
      ...p,
      subtitle_track_count: Math.max(getSubtitleTrackCount(p), ti+1),
      subtitle_style: { ...p.subtitle_style, enabled:true },
      subtitles:[...p.subtitles,...cues],
    }))
    if (get().project === state.project) return 0
    const detail = invalid ? '，跳过 ' + invalid + ' 条无效字幕' : ''
    state.showToast(`已导入 ${cues.length} 条 ${format} 字幕到 T${ti+1}${detail}`, 'success')
    return cues.length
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
      const legacy = 'T' + (trackIndex + 1)
      if (!nextMap[key] && nextMap[legacy]) nextMap[key] = nextMap[legacy]
      delete nextMap[legacy]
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
            return subtitleAt(s, ns, ne)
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
    const track = a.track_index ?? 0
    if (get().trackLocks['T' + (track+1)]) return get().showToast('字幕轨已锁定', 'info')
    const standalone = a.timeline_start != null || !a.asset_id
    const after = a.timeline_start ?? a.source_start
    let nextIdx = -1, nextTime = Infinity
    for (let i = 0; i < cur.subtitles.length; i++) {
      const cand = cur.subtitles[i]
      if (cand.asset_id !== a.asset_id || cand.deleted || cand.is_silence ||
        (cand.track_index ?? 0) !== track || (cand.timeline_start != null || !cand.asset_id) !== standalone) continue
      const start = cand.timeline_start ?? cand.source_start
      if (start > after && start < nextTime) { nextIdx = i; nextTime = start }
    }
    if (nextIdx < 0) {
      get().showToast('当前素材后面没有可合并的相邻字幕', 'info')
      return
    }
    const b = cur.subtitles[nextIdx]
    if (a.speaker_id && b.speaker_id && a.speaker_id !== b.speaker_id) {
      get().showToast('相邻句的说话人不同，合并前请先核对标注', 'info')
      return
    }
    get().mutateProject((p) => {
      const arr = [...p.subtitles]
      arr[idx] = {
        ...a,
        speaker_id: a.speaker_id || b.speaker_id || '',
        text: `${a.text.trim()} ${b.text.trim()}`.trim(),
        secondary_text: [a.secondary_text, b.secondary_text].filter(Boolean).join(' ').trim(),
        source_end: Math.max(a.source_end, b.source_end),
        ...(standalone ? {timeline_end:Math.max(a.timeline_end ?? a.source_end,b.timeline_end ?? b.source_end)} : {}),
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
    const { project, trackLocks, showToast } = get()
    const sub = project?.subtitles.find(s => s.id === subId)
    if (!sub || !project) return
    if (trackLocks['T'+((sub.track_index ?? 0)+1)]) return showToast('字幕轨已锁定', 'info')
    const affectsVideo = transcriptEditDuration(project.clips, sub) > 0
    if (affectsVideo && trackLocks['V1']) {
      get().showToast('V1 主轨已锁定，无法同步剪除画面', 'info')
      return
    }
    const willDelete = !sub.deleted
    get().mutateProject((p) => {
      const mag = p.magnet_enabled ?? true
      const nextSubs = p.subtitles.map((s) =>
        s.id === subId ? { ...s, deleted: willDelete } : s,
      )
      const nextClips = !affectsVideo ? p.clips : willDelete
        ? cutSourceIntervalOnV1(p.clips, sub.asset_id, sub.source_start, sub.source_end, sub.is_silence, mag)
        : restoreSourceIntervalOnV1(p.clips, sub.asset_id, sub.source_start, sub.source_end, mag)
      return { ...p, subtitles: nextSubs, clips: nextClips }
    })
    const action = affectsVideo ? (willDelete ? '剪除对应音画' : '恢复对应音画') : (willDelete ? '隐藏字幕' : '恢复字幕')
    if (get().project !== project) showToast('已' + action, 'success', project)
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
    if (get().project !== cur) get().showToast(`已清理 ${cutCount} 处停顿，留白 ${paddingSec}s`, 'success', cur)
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
    if (get().trackLocks.OV) {
      get().showToast('目标轨道已锁定', 'info')
      return
    }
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

  deleteTextOverlay: (id) => get().removeItems([{ kind: 'ov', id }]),

  updateBgm: (bgmId, patch, skipHistory = false) =>
    get().mutateProject(
      (p) => ({
        ...p,
        bgm_clips: p.bgm_clips.map((b) => (b.id === bgmId ? { ...b, ...patch } : b)),
      }),
      skipHistory,
    ),

  deleteBgm: (id) => get().removeItems([{ kind: 'bgm', id }]),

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

  deleteVoiceover: (id) => get().removeItems([{ kind: 'vo', id }]),

  // -------- P0 / P1 / P2 Jianying Pro Parity Actions -------- //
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
    if (get().trackLocks.V1 || get().magnetEnabled) return
    const ns = Math.round(Math.max(0, newStart) * 1000) / 1000
    get().mutateProject(
      (p) => ({
        ...p,
        clips: p.clips.map((c) => (c.id === clipId ? { ...c, timeline_start: ns } : c)),
      }),
      skipHistory, {},
    )
  },

  moveSelectedItemsFromSnapshot: (snap, deltaSec, skipHistory = false) => {
    let d = deltaSec
    const base = snap.base ?? get().project
    if (!base) return
    const magnetic = snap.hasV1Clip && get().magnetEnabled
    let ordered = base.clips
    if (magnetic) {
      const moving = base.clips.filter(c => c.track === 'V1' && snap.clipStarts[c.id] !== undefined)
      const first = moving[0]
      if (!first || get().trackLocks.V1) return
      const rest = base.clips.filter(c => c.track !== 'V1' || snap.clipStarts[c.id] === undefined)
      const anchor = first.timeline_start + d + (d > 0 ? moving.reduce((sum,c) => sum + clipDuration(c), 0) : 0)
      const slot = rest.filter(c => c.track === 'V1' && c.timeline_start + clipDuration(c) / 2 < anchor).length
      const main = rest.filter(c => c.track === 'V1')
      main.splice(slot, 0, ...moving)
      ordered = recomputeV1([...main, ...rest.filter(c => c.track !== 'V1')], true)
      d = ordered[slot].timeline_start - first.timeline_start
    }
    get().mutateProject(
      (p) => ({
        ...p,
        clips: ordered.map((c) => {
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
          return subtitleAt(s,ns,ne)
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
      skipHistory, snap.hasV1Clip ? { base, exclude: selectionRefs(get()) } : undefined,
    )
  },

  moveClipAcrossTracks: (clipId, targetTrack, newStart, skipHistory = false, origin, cursorTime) => {
    const { project, trackLocks, magnetEnabled } = get()
    const base = origin ?? project
    const clip = base?.clips.find(c => c.id === clipId)
    if (!base || !project || !clip || clip.disabled || trackLocks[clip.track] || trackLocks[targetTrack]) return
    const rank = Math.min(8, videoTrackRank(targetTrack))
    const moved = { ...clip, track: 'V' + rank, timeline_start: Math.max(0, newStart) }
    const remaining = base.clips.filter(c => c.id !== clipId)
    const clips = rank === 1
      ? insertMain(remaining, [moved], magnetEnabled ? cursorTime ?? newStart : newStart, magnetEnabled)
      : [...remaining, moved]
    get().mutateProject(p => ({
      ...p, clips, video_track_count: Math.max(getVideoTrackCount(base), rank),
    }), skipHistory, { base, exclude: [{ kind: 'clip', id: clipId }] })
  },

  reorderV1ClipToIndex: (clipId, targetIndex, skipHistory = false) => {
    const { project, trackLocks } = get()
    if (!project) return
    if (trackLocks.V1) return get().showToast('V1 主轨已锁定', 'info')
    const main = mainInOrder(project)
    const from = main.findIndex(c => c.id === clipId)
    const to = Math.max(0, Math.min(main.length - 1, targetIndex))
    if (from < 0 || from === to) return
    get().mutateProject(p => {
      const ordered = mainInOrder(p)
      // In free mode the gaps belong to the slots. Swapping only array positions
      // loses the edit when recomputeV1 orders clips by timestamp.
      let end = 0
      const gaps = ordered.map(c => {
        const gap = Math.max(0, c.timeline_start - end)
        end = c.timeline_start + (c.disabled ? 0 : clipDuration(c))
        return gap
      })
      const [moved] = ordered.splice(from, 1)
      ordered.splice(to, 0, moved)
      if (p.magnet_enabled === false) {
        let previous: TimelineClip | undefined
        end = 0
        ordered.forEach((clip, i) => {
          const overlap = !clip.disabled && gaps[i] < 0.002 ? computeTransitionOverlap(previous, clip) : 0
          clip.timeline_start = end + gaps[i] - overlap
          end = clip.timeline_start + (clip.disabled ? 0 : clipDuration(clip))
          if (!clip.disabled) previous = clip
        })
      }
      return { ...p, clips: [...ordered, ...p.clips.filter(c => c.track !== 'V1')] }
    }, skipHistory, {})
  },

  createCompoundClip: (clipIds) => {
    const cur = get().project
    if (!cur) return
    const targetIds = clipIds && clipIds.length ? clipIds : get().selectedClipIds
    const selClips = cur.clips.filter((c) => targetIds.includes(c.id) && !c.disabled)
    if (selClips.some(c => get().trackLocks[c.track])) return get().showToast('请先解锁所选轨道', 'info')
    if (selClips.length < 1) {
      get().showToast('请先选中至少 1 个片段（按住 Shift 多选或框选）再新建复合片段', 'info')
      return
    }
    const sorted = [...selClips].sort((a, b) => a.timeline_start - b.timeline_start)
    const primary = sorted[0]
    if (sorted.some((c, i) => c.track !== primary.track || c.is_compound ||
        (i > 0 && Math.abs(sorted[i-1].timeline_start + clipDuration(sorted[i-1]) - c.timeline_start -
          computeTransitionOverlap(sorted[i-1], c)) > 0.002))) {
      get().showToast('请选择同一轨道上连续的普通片段，避免复合改变原有位置', 'info')
      return
    }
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
    if (target && get().trackLocks[target.track]) return get().showToast('请先解锁所选轨道', 'info')
    if (!target || !target.is_compound || !target.compound_children?.length) {
      get().showToast('当前片段不是复合片段', 'info')
      return
    }
    const restored = expandCompoundClip(target).map((child) => ({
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
          const clamped = moveMotionKey(c.keyframes,kfId,newTime,dur,p.fps)
          const updated = c.keyframes
            .map((k) => (k.id === kfId ? { ...k, time: clamped } : k))
            .sort((a, b) => a.time - b.time)
          return { ...c, keyframes: updated }
        }),
      }),
      skipHistory,
    ),

  addEffectClip: (effectType, startTime, duration = 4.0) => {
    if (get().trackLocks.FX) {
      get().showToast('目标轨道已锁定', 'info')
      return ''
    }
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
      duration: Math.max(.2, Math.min(duration, 600, getTimelineDuration(cur.clips,cur)-s || duration)),
      region: hasRegion(effectType) ? initialRegion() : undefined,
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
        effect_clips: (p.effect_clips || []).map(e => {
          if (e.id !== id) return e
          const updated = {...e,...patch}
          updated.duration = Math.max(.2,Math.min(600,updated.duration))
          if (updated.duration < e.duration && patch.region === undefined)
            updated.region = sliceRegion(e.region,0,updated.duration)
          return updated
        }),
      }),
      skipHistory,
    ),

  deleteEffectClip: (id) => get().removeItems([{ kind: 'fx', id }]),

  addEmojiSticker: (emoji, name, startTime) => {
    if (get().trackLocks.STK) {
      get().showToast('目标轨道已锁定', 'info')
      return ''
    }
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
    if (get().trackLocks.STK) {
      get().showToast('目标轨道已锁定', 'info')
      return
    }
    const cur = get().project
    if (!cur) return
    try {
      await ensureTimelineSaved(cur)
      const s = startTime !== undefined ? startTime : get().playhead
      const res = await api.uploadSticker(cur.id, file, s, 3.5)
      if (get().project?.id !== res.project.id) return
      get().pushUndoSnapshot()
      if (!get().setProjectFromServer(res.project)) return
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

  deleteStickerClip: (id) => get().removeItems([{ kind: 'stk', id }]),

  addBgmVolumeKeyframe: (bgmId, localTime, volume) => {
    const id = `akf_${Math.random().toString(36).slice(2, 8)}`
    const t = Math.round(Math.max(0, localTime) * 1000) / 1000
    const v = Math.round(Math.max(0, Math.min(2, volume)) * 100) / 100
    get().mutateProject((p) => ({
      ...p,
      bgm_clips: p.bgm_clips.map((b) => {
        if (b.id !== bgmId) return b
        const prev = (b.volume_keyframes || []).filter((k) => !sameFrame(k.time,t,p.fps))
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
        const prev = (vo.volume_keyframes || []).filter((k) => !sameFrame(k.time,t,p.fps))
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
      await ensureTimelineSaved(cur)
      const t = timelineStart !== undefined ? timelineStart : get().playhead
      const ti = trackIndex !== undefined ? trackIndex : Math.min(7, Math.max(1, getAudioTrackCount(cur) - 1))
      const res = await api.addSfx(cur.id, sfxId, t, ti)
      if (get().project?.id !== res.project.id) return
      get().pushUndoSnapshot()
      if (!get().setProjectFromServer(res.project)) return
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
      await ensureTimelineSaved(cur)
      get().showToast('正在本地离线分析音乐鼓点与节拍...', 'info')
      const res = await api.detectBeats(cur.id, bgmId, sensitivity)
      if (get().project?.id !== res.project.id) return
      get().pushUndoSnapshot()
      if (!get().setProjectFromServer(res.project)) return
      get().showToast(`自动踩点完成！共标记 ${res.beats.length} 个节拍黄点（拖剪自动吸附卡点）`, 'success')
    } catch (e) {
      get().showToast(`自动踩点失败: ${String(e)}`, 'error')
    }
  },
}))

// Keep the last confirmed revision independent of undo snapshots and transient edits.
useEditorStore.subscribe((state, previous) => {
  if (state.project && state.saveStatus === 'saved' && state.project !== previous.project &&
      (state.project.id !== lastSynced?.id || state.project.assets !== previous.project?.assets))
    lastSynced = state.project
})
