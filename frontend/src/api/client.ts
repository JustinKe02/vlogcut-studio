import type {
  AdjustSegmentBoundaryRequest,
  AgentActionLog,
  AgentBridgeInfo,
  AgentIntentResponse,
  AgentNaturalIntentRequest,
  AspectRatio,
  BatchReviewRequest,
  CacheScope,
  CacheStats,
  CleanupPreview,
  ChaptersResult,
  ColorSettings,
  DeviceType,
  DuplicateGroup,
  EditPlan,
  ExportSelectionPackageRequest,
  GenerateEditPlanRequest,
  HighlightShot,
  InspectionSummary,
  LocalFontInfo,
  LutPreset,
  MediaAsset,
  NgCandidate,
  OfflineModelsStatus,
  ProjectBackupInfo,
  ProjectCommandLogEntry,
  ProjectCommandRequest,
  ProjectCommandResult,
  ProjectState,
  ProjectSummary,
  RescoreRequest,
  ReviewFeedbackRecord,
  ReviewStatus,
  RunInspectionRequest,
  SceneSegment,
  SegmentDetail,
  SegmentReviewRequest,
  SegmentSearchHit,
  SegmentSearchRequest,
  SelectionManifest,
  SelectionSummary,
  SfxItem,
  StickerClip,
  SystemInfo,
  TalkCutCandidate,
  TaskInfo,
  TtsVoice,
  UserPresets,
  VisualSearchHit,
  VramStatus,
  WaveformData,
} from '../types'
import { resolveApiUrl } from '../utils/nativeBridge'
import type { CaptionFiles, CaptionOptions } from '../utils/captionFiles'
import type { ExportOptions } from '../utils/exportSettings'

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(resolveApiUrl(url), init)
  if (!res.ok) {
    const text = await res.text()
    let detail = text
    try {
      const parsed = JSON.parse(text)
      detail = parsed.detail || text
    } catch {
      // keep raw
    }
    throw new Error(detail || `HTTP ${res.status}`)
  }
  return res.json() as Promise<T>
}

const revisionQuery = (revision?: number) => revision == null ? '' : '?expected_revision=' + revision

export const api = {
  suggestSpeakerGroups: (id: string, ids: string[], count: number) =>
    req<{ groups: string[][]; skipped: number }>(`/api/projects/${id}/subtitles/speaker-groups?count=${count}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ids),
    }),
  compareVoice: (id: string, body: { asset_id: string; start: number; duration: number; audio: import('../types').AudioClipSettings }) =>
    req<{ before: string; after: string; target: number }>(`/api/projects/${id}/sound/compare`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
  syncCameras: (id: string, master_id: string, secondary_id: string) =>
    req<import('../utils/cameraCuts').CameraAlignment>(`/api/projects/${id}/sound/sync`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ master_id, secondary_id }),
    }),
  getSystemInfo: () => req<SystemInfo>('/api/system/info', { signal: AbortSignal.timeout(60000) }),
  listFonts: () => req<{ fonts: LocalFontInfo[] }>('/api/system/fonts', { signal: AbortSignal.timeout(30000) }),
  textMask: (text: string, text_font: string, text_bold: boolean) =>
    req<{ png: string; width: number; height: number }>('/api/system/text-mask', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'text', text, text_font, text_bold }),
    }),
  getVramStatus: () => req<VramStatus>('/api/system/vram'),
  unloadVram: () =>
    req<{ ok: boolean; unloaded: string[]; vram: VramStatus }>('/api/system/vram/unload', {
      method: 'POST',
    }),

  // Projects
  listProjects: () => req<ProjectSummary[]>('/api/projects', { signal: AbortSignal.timeout(30000) }),
  createProject: (name: string, aspect_ratio: AspectRatio = '16:9') =>
    req<ProjectState>('/api/projects', {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, aspect_ratio }),
    }),
  duplicateProject: (id: string, newName?: string) =>
    req<ProjectState>(`/api/projects/${id}/duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ new_name: newName || null }),
    }),
  listBackups: (id: string) =>
    req<{ backups: ProjectBackupInfo[] }>(`/api/projects/${id}/backups`),
  restoreBackupFile: (id: string, filename?: string) =>
    req<{ project: ProjectState }>(`/api/projects/${id}/backups/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: filename || null }),
    }),
  getProject: (id: string) => req<ProjectState>(`/api/projects/${id}`, { signal: AbortSignal.timeout(60000) }),
  recoverCopy: (project: ProjectState) =>
    req<ProjectState>(`/api/projects/${project.id}/recover-copy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(project),
      signal: AbortSignal.timeout(180000),
    }),
  saveEdits: (project: ProjectState, revision: number) =>
    req<ProjectState | { conflict: ProjectState }>(`/api/projects/${project.id}?expected_revision=${revision}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(project),
      signal: AbortSignal.timeout(30000),
    }),
  deleteProject: (id: string) =>
    req<{ ok: boolean }>(`/api/projects/${id}`, { method: 'DELETE' }),

  // Asset Management & Proxy Rebuild
  deleteAsset: (projectId: string, assetId: string) =>
    req<{ project: ProjectState }>(`/api/projects/${projectId}/assets/${assetId}`, {
      method: 'DELETE',
    }),
  updateAsset: (
    projectId: string,
    assetId: string,
    patch: {
      name?: string
      folder?: string
      tag?: 'none' | 'highlight' | 'maybe' | 'reject'
      ambient_protected?: boolean
      creation_time?: string
      device_type?: DeviceType
    },
  ) =>
    req<{ project: ProjectState; asset: MediaAsset }>(
      `/api/projects/${projectId}/assets/${assetId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      },
    ),
  rebuildProxies: (projectId: string, assetIds: string[] = [], force = false) =>
    req<{ project: ProjectState; tasks: TaskInfo[]; rebuilt: number }>(
      `/api/projects/${projectId}/assets/rebuild-proxies`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ asset_ids: assetIds, force }),
      },
    ),

  // Media Import
  uploadMedia: async (projectId: string, files: File[]) => {
    const fd = new FormData()
    files.forEach((f) => fd.append('files', f))
    return req<{ project: ProjectState; tasks: TaskInfo[] }>(
      `/api/projects/${projectId}/media/upload`,
      { method: 'POST', body: fd },
    )
  },
  importLocalPaths: (
    projectId: string,
    paths: string[],
    autoAddToTimeline = true,
    sortByCreationTime = true,
  ) =>
    req<{ project: ProjectState; tasks: TaskInfo[] }>(
      `/api/projects/${projectId}/media/import-paths`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths,
          auto_add_to_timeline: autoAddToTimeline,
          sort_by_creation_time: sortByCreationTime,
        }),
      },
    ),

  freezeFrame: (projectId: string, clipId: string, sourceTime: number, duration = 3.0) =>
    req<{ project: ProjectState; freeze_clip_id: string }>(
      `/api/projects/${projectId}/media/freeze-frame`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clip_id: clipId, source_time: sourceTime, duration }),
      },
    ),

  uploadBgm: async (projectId: string, file: File, trackIndex = 0, timelineStart = 0) => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('track_index', String(trackIndex))
    fd.append('timeline_start', String(timelineStart))
    return req<{ project: ProjectState }>(`/api/projects/${projectId}/bgm/upload`, {
      method: 'POST',
      body: fd,
    })
  },

  extractClipAudio: (
    projectId: string,
    clipId: string,
    kind: 'original' | 'vocals' | 'background' = 'original',
    trackIndex = 0,
  ) =>
    req<{ project: ProjectState; audio_clip: unknown }>(
      `/api/projects/${projectId}/clips/${clipId}/extract-audio`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, track_index: trackIndex }),
      },
    ),

  uploadVoiceover: async (
    projectId: string,
    blob: Blob,
    timelineStart: number,
    name = '后期旁白',
  ) => {
    const fd = new FormData()
    fd.append('file', blob, 'voiceover.webm')
    fd.append('timeline_start', String(timelineStart))
    fd.append('name', name)
    return req<{ project: ProjectState }>(`/api/projects/${projectId}/voiceover/upload`, {
      method: 'POST',
      body: fd,
    })
  },

  // Waveforms
  getWaveform: (url: string) => req<WaveformData>(url),

  // AI Operations
  separateAudio: (projectId: string, assetIds: string[], quality: 'fast' | 'high' = 'fast') =>
    req<TaskInfo>(`/api/projects/${projectId}/separate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset_ids: assetIds, quality }),
    }),

  transcribe: (
    projectId: string,
    assetIds: string[],
    modelSize: 'qwen3-asr' | 'sensevoice' | 'small' | 'medium' | 'large-v3-turbo' = 'small',
    language = 'zh',
    minSilenceSec = 0.65,
    clipIds?: string[],
    options?: {
      max_chars?: number | null
      punctuation_mode?: 'clean' | 'keep' | 'none'
      remove_fillers?: boolean
      denoise?: boolean
      clear_existing?: boolean
      clear_scope?: 'clips' | 'timeline'
      bilingual_target?: 'en' | 'zh-CN' | 'ja' | 'ko' | null
    },
  ) =>
    req<TaskInfo>(`/api/projects/${projectId}/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        asset_ids: assetIds,
        clip_id: clipIds?.length === 1 ? clipIds[0] : undefined,
        clip_ids: clipIds?.length === 1 ? undefined : clipIds,
        model_size: modelSize,
        language,
        detect_silence: true,
        min_silence_sec: minSilenceSec,
        ...(options?.max_chars ? { max_chars: options.max_chars } : {}),
        ...(options?.punctuation_mode && options.punctuation_mode !== 'clean' ? { punctuation_mode: options.punctuation_mode } : {}),
        ...(options?.remove_fillers ? { remove_fillers: true } : {}),
        ...(options?.denoise ? { denoise: true } : {}),
        ...(options?.clear_existing ? { clear_existing: true } : {}),
        ...(options?.clear_scope === 'timeline' ? { clear_scope: 'timeline' } : {}),
        ...(options?.bilingual_target ? { bilingual_target: options.bilingual_target } : {}),
      }),
    }),

  matchScript: (
    projectId: string,
    payload: {
      script_text: string
      max_chars?: number
      punctuation_mode?: 'clean' | 'keep' | 'none'
      clear_existing?: boolean
      retranscribe?: boolean
      model_size?: string
      language?: string
      denoise?: boolean
    },
  ) =>
    req<
      | {
          mode: 'preview'
          items: Array<{
            text: string
            start: number
            end: number
            confidence: number
            origin: 'matched' | 'interpolated'
            words: Array<{ word: string; start: number; end: number; deleted: boolean }>
          }>
          matched_count: number
          total_count: number
          match_ratio: number
        }
      | { mode: 'task'; task: TaskInfo }
    >(`/api/projects/${projectId}/subtitles/match-script`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  // LUTs
  listLuts: () => req<LutPreset[]>('/api/luts', { signal: AbortSignal.timeout(30000) }),
  uploadLut: async (file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return req<LutPreset>('/api/luts/upload', { method: 'POST', body: fd })
  },
  importLutPaths: (paths: string[]) =>
    req<{ imported: string[]; luts: LutPreset[] }>('/api/luts/import-paths', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    }),
  getLutText: async (lutId: string) => {
    const res = await fetch(resolveApiUrl(`/api/luts/${encodeURIComponent(lutId)}/raw`))
    if (!res.ok) throw new Error(`LUT 加载失败: ${lutId}`)
    return res.text()
  },
  deleteLut: (lutId: string) =>
    req<{ ok: boolean; luts: LutPreset[] }>(`/api/luts/${encodeURIComponent(lutId)}`, {
      method: 'DELETE',
    }),

  // SVIP AI: Neural TTS, Bilingual Translation & Video Stabilization
  listTtsVoices: () => req<TtsVoice[]>('/api/tts/voices', { signal: AbortSignal.timeout(30000) }),
  generateTts: (
    projectId: string,
    opts: { text: string; voice: string; rate: string; timeline_start: number; name?: string },
  ) =>
    req<{ project: ProjectState }>(`/api/projects/${projectId}/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    }),
  translateSubtitles: (projectId: string, targetLang: 'en' | 'zh-CN' | 'ja' | 'ko') =>
    req<TaskInfo>(`/api/projects/${projectId}/subtitles/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_lang: targetLang }),
    }),
  stabilizeClip: (projectId: string, clipId: string, strength: 'mild' | 'medium' | 'strong' = 'medium') =>
    req<TaskInfo>(`/api/projects/${projectId}/media/stabilize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clip_id: clipId, strength }),
    }),
  portraitMatting: (
    projectId: string,
    clipId: string,
    mode: 'transparent' | 'bokeh' | 'green_screen' = 'transparent',
    blurStrength = 24,
  ) =>
    req<TaskInfo>(`/api/projects/${projectId}/media/portrait-matting`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clip_id: clipId, mode, blur_strength: blurStrength }),
    }),
  detectNgRetakes: (projectId: string) =>
    req<{ candidates: NgCandidate[]; total_saved_sec: number }>(
      `/api/projects/${projectId}/script/detect-ng`,
      { method: 'POST' },
    ),
  generateChapters: (projectId: string, maxChapters = 6) =>
    req<ChaptersResult>(`/api/projects/${projectId}/script/generate-chapters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ max_chapters: maxChapters }),
    }),
  reverseClip: (projectId: string, clipId: string) =>
    req<TaskInfo>(`/api/projects/${projectId}/media/reverse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clip_id: clipId }),
    }),
  colorMatchClip: (projectId: string, targetClipId: string, referenceClipId: string) =>
    req<{ color_patch: Partial<ColorSettings> }>(`/api/projects/${projectId}/media/color-match`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_clip_id: targetClipId, reference_clip_id: referenceClipId }),
    }),
  relinkMedia: (projectId: string, newPath: string, assetId?: string) =>
    req<{ project: ProjectState; relinked: number }>(`/api/projects/${projectId}/media/relink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset_id: assetId || null, new_path: newPath }),
    }),
  saveCoverImage: (projectId: string, imageDataUrl: string, filename?: string) =>
    req<{ cover_path: string; cover_url: string }>(`/api/projects/${projectId}/media/save-cover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image_data_url: imageDataUrl, filename }),
    }),

  // Offline Model Hub, Personal Presets, Glossary & Cache
  getOfflineModelsStatus: () => req<OfflineModelsStatus>('/api/models/offline-status'),
  getSpeechModelsStatus: () =>
    req<
      Pick<
        OfflineModelsStatus,
        | 'qwen3_asr_cached'
        | 'sensevoice_cached'
        | 'ten_vad_cached'
        | 'gtcrn_cached'
        | 'whisper_small_cached'
        | 'whisper_medium_cached'
        | 'whisper_large_cached'
      >
    >('/api/models/offline-status?speech_only=true'),
  downloadOfflineModel: (modelKey: string) =>
    req<TaskInfo>('/api/models/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model_key: modelKey }),
    }),
  deleteOfflineModel: (modelKey: string) =>
    req<{ result: Record<string, unknown>; status: OfflineModelsStatus }>('/api/models/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model_key: modelKey }),
    }),
  setStrictOfflineMode: (enabled: boolean) =>
    req<{ strict_offline: boolean; status: OfflineModelsStatus }>('/api/models/strict-offline', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    }),
  privacyBlurClip: (
    projectId: string,
    opts: {
      clip_id: string
      x: number
      y: number
      radius?: number
      strength?: number
      track_motion?: boolean
    },
  ) =>
    req<TaskInfo>(`/api/projects/${projectId}/media/privacy-blur`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    }),
  objectRemovalClip: (
    projectId: string,
    opts: {
      clip_id: string
      x: number
      y: number
      w: number
      h: number
      mode?: 'delogo' | 'tracked_patch'
    },
  ) =>
    req<TaskInfo>(`/api/projects/${projectId}/media/object-removal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    }),
  getPresets: () => req<UserPresets>('/api/presets', { signal: AbortSignal.timeout(30000) }),
  updateGlossary: (terms: string[], replacements: Array<{ wrong: string; right: string }>) =>
    req<UserPresets>('/api/presets/glossary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ terms, replacements }),
    }),
  addSubtitlePreset: (name: string, payload: Record<string, unknown>) =>
    req<UserPresets>('/api/presets/subtitle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, payload }),
    }),
  addColorPreset: (name: string, payload: Record<string, unknown>) =>
    req<UserPresets>('/api/presets/color', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, payload }),
    }),
  addOverlayPreset: (name: string, payload: Record<string, unknown>) =>
    req<UserPresets>('/api/presets/overlay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, payload }),
    }),
  deletePreset: (kind: 'subtitle' | 'color' | 'overlay', presetId: string) =>
    req<UserPresets>(`/api/presets/${kind}/${presetId}`, { method: 'DELETE' }),
  restoreProjectBackup: (projectId: string) =>
    req<{ project: ProjectState }>(`/api/projects/${projectId}/restore-backup`, { method: 'POST' }),
  exportCaptions: (projectId: string, options: CaptionOptions) =>
    req<CaptionFiles>(`/api/projects/${projectId}/export/captions`, {
      method: 'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(options),
    }),
  exportSrtOnly: (projectId: string, language: 'display' | 'primary' | 'secondary' | 'both' = 'display', includeHidden = false) =>
    req<{ srt_path: string; srt_url: string; count: number; missing_translations: number }>(`/api/projects/${projectId}/export/srt?language=${language}&include_hidden=${includeHidden}`, {
      method: 'POST',
    }),
  autoReframeClip: (projectId: string, clipId: string, smoothness = 0.72) =>
    req<TaskInfo>(`/api/projects/${projectId}/media/auto-reframe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clip_id: clipId, smoothness }),
    }),
  trackSubject: (
    projectId: string,
    opts: {
      clip_id: string
      label_text: string
      target_mode: 'person' | 'point'
      init_x?: number
      init_y?: number
      overlay_id?: string | null
    },
  ) =>
    req<TaskInfo>(`/api/projects/${projectId}/media/track-subject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    }),
  indexProjectVisuals: (projectId: string) =>
    req<TaskInfo>(`/api/projects/${projectId}/search/index`, { method: 'POST' }),
  searchProjectVisuals: (projectId: string, query: string, topK = 8) =>
    req<{ hits: VisualSearchHit[]; indexed: boolean }>(`/api/projects/${projectId}/search/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, top_k: topK }),
    }),
  analyzeHighlightShots: (projectId: string, maxShots = 6, clipLenSec = 4.0) =>
    req<{ highlights: HighlightShot[] }>(`/api/projects/${projectId}/media/auto-highlights`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ max_shots: maxShots, clip_len_sec: clipLenSec }),
    }),
  getCacheStats: () => req<CacheStats>('/api/system/cache'),
  previewCleanup: (scope: CacheScope) =>
    req<CleanupPreview>('/api/system/cache/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(scope),
    }),
  cleanCache: (scope: CacheScope, token: string) =>
    req<{ freed_mb: number; removed_count: number; failed_count: number; affected_projects: number; cache: CacheStats }>('/api/system/cache/clean', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...scope, token }),
    }),
  cancelTask: (taskId: string) =>
    req<TaskInfo>(`/api/tasks/${taskId}/cancel`, { method: 'POST' }),

  // Built-in Offline SFX, Beat Detection & Sticker Upload
  listSfx: () => req<{ items: SfxItem[] }>('/api/sfx', { signal: AbortSignal.timeout(30000) }),
  listMusic: () => req<import('../types').MusicItem[]>('/api/music'),
  importMusic: (file: File) => {
    const body = new FormData()
    body.append('file', file)
    return req<import('../types').MusicItem>('/api/music', { method: 'POST', body })
  },
  addSfx: (projectId: string, sfxId: string, timelineStart = 0, trackIndex = 1) =>
    req<{ project: ProjectState }>(`/api/projects/${projectId}/sfx/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sfx_id: sfxId, timeline_start: timelineStart, track_index: trackIndex }),
    }),
  detectBeats: (projectId: string, bgmId: string, sensitivity = 0.55) =>
    req<{ project: ProjectState; beats: number[] }>(
      `/api/projects/${projectId}/audio/${bgmId}/detect-beats`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sensitivity }),
      },
    ),
  uploadSticker: async (projectId: string, file: File, timelineStart = 0, duration = 3.0) => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('timeline_start', String(timelineStart))
    fd.append('duration', String(duration))
    return req<{ project: ProjectState; sticker: StickerClip }>(
      `/api/projects/${projectId}/stickers/upload`,
      { method: 'POST', body: fd },
    )
  },

  preflight: (project: ProjectState, options: ExportOptions) =>
    req<{ duration: number; aspect: string; dimensions?: string; video_codec?: string; format?: string; tracks: string[]; free_gb: number | null; estimated_bytes: number; temp_bytes: number; warnings: string[]; errors: string[] }>(
      `/api/projects/${project.id}/export/preflight`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project, options }),
      }),
  // Export
  exportMp4: (
    projectId: string,
    opts: ExportOptions,
    revision?: number,
  ) =>
    req<TaskInfo>(`/api/projects/${projectId}/export/mp4${revisionQuery(revision)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    }),

  preflightSequences: (project: ProjectState, options: ExportOptions) =>
    req<Array<{id:string; sequence:string; duration:number; aspect:string; dimensions:string|null;
      estimated_bytes:number; temp_bytes:number; available_bytes:number|null; errors:string[]; warnings:string[]}>>(
      `/api/projects/${project.id}/export/preflight-sequences`, {
        method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify({project,options}),
      }),
  exportBatchSequences: (
    projectId: string,
    sequenceIds: string[],
    exportOpts: ExportOptions,
    revision?: number,
  ) =>
    req<TaskInfo>(`/api/projects/${projectId}/export/batch-sequences${revisionQuery(revision)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sequence_ids: sequenceIds, export_opts: exportOpts }),
    }),

  checkJianying: (project: ProjectState, log_mode: 'raw_log' | 'lut_baked', include_subtitles: boolean) =>
    req<{ clip_count: number; audio_count: number; subtitle_count: number; warnings: string[]; errors: string[] }>(
      `/api/projects/${project.id}/export/jianying/preflight`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project, options: { log_mode, include_subtitles } }),
      }),
  exportJianying: (
    projectId: string,
    opts: {
      draft_name?: string
      draft_root_dir?: string
      log_mode: 'raw_log' | 'lut_baked'
      include_subtitles: boolean
      export_srt_copy: boolean
      register_in_jianying?: boolean
    },
    revision?: number,
  ) =>
    req<TaskInfo>(`/api/projects/${projectId}/export/jianying${revisionQuery(revision)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    }),

  launchJianying: () =>
    req<{ ok: boolean; path?: string; message?: string }>('/api/system/launch-jianying', {
      method: 'POST',
    }),

  cropSaveImage: (
    projectId: string,
    assetId: string,
    opts: {
      top: number
      bottom: number
      left: number
      right: number
      rotation?: number
      flip_horizontal?: boolean
      ratio?: string
      replace_clip_id?: string | null
    },
  ) =>
    req<{ project: ProjectState; asset: MediaAsset }>(`/api/projects/${projectId}/assets/${assetId}/crop-save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    }),

  // Local AI Agent Control Bridge (MCP / CLI / HTTP Live Control)
  getAgentSchema: () => req<AgentBridgeInfo>('/api/agent/schema'),
  getAgentContext: (projectId?: string) =>
    req<Record<string, unknown>>(projectId ? `/api/agent/context?project_id=${projectId}` : '/api/agent/context'),
  getAgentLogs: () => req<{ logs: AgentActionLog[] }>('/api/agent/logs'),
  executeAgentActions: (opts: {
    project_id?: string
    action?: string
    params?: Record<string, unknown>
    actions?: Array<{ action: string; params?: Record<string, unknown> }>
    source?: string
  }) =>
    req<{
      ok: boolean
      project_id: string
      mutated: boolean
      summary: string
      results: Array<Record<string, unknown>>
      log_entry?: AgentActionLog
    }>('/api/agent/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    }),

  listTasks: (projectId?: string) =>
    req<TaskInfo[]>(projectId ? `/api/tasks?project_id=${projectId}` : '/api/tasks', { signal: AbortSignal.timeout(30000) }),
  activeTasks: () =>
    req<Pick<TaskInfo, 'id' | 'title' | 'kind' | 'status' | 'project_id'>[]>('/api/tasks?active_only=true', {
      signal: AbortSignal.timeout(5000),
    }),

  // =========================================================================
  // AI Media Inspection, Highlight Scoring, Duplicate Detection, Selection
  // Package Export, Auto Rough-Cut EditPlan & Unified ProjectCommand API
  // =========================================================================

  runInspection: (
    projectId: string,
    payload: RunInspectionRequest = {},
    sync = false,
  ) =>
    req<TaskInfo & { summary?: InspectionSummary; segments?: SceneSegment[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/inspection/run${sync ? '?sync=true' : ''}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    ),

  getInspectionSummary: (projectId: string) =>
    req<InspectionSummary>(`/api/projects/${encodeURIComponent(projectId)}/inspection/summary`),

  listInspectionSegments: async (
    projectId: string,
    params?: {
      preset?: string
      review_status?: ReviewStatus | string
      scene_type?: string
      subject?: string
      has_speech?: boolean
      has_issues?: boolean
      only_issues?: boolean
      duplicates_only?: boolean
      only_duplicates?: boolean
      only_unreviewed?: boolean
      only_favorites?: boolean
      min_score?: number
      asset_id?: string
      sort_by?: 'capture_time' | 'score' | 'overall_score' | 'quality' | 'duration' | 'selection_order'
      order?: 'asc' | 'desc'
      sort_desc?: boolean
    },
  ): Promise<{ segments: SceneSegment[]; total: number }> => {
    const qs = new URLSearchParams()
    if (params) {
      const normalized: Record<string, unknown> = { ...params }
      if (params.has_issues !== undefined && params.only_issues === undefined) {
        normalized.only_issues = params.has_issues
        delete normalized.has_issues
      }
      if (params.duplicates_only !== undefined && params.only_duplicates === undefined) {
        normalized.only_duplicates = params.duplicates_only
        delete normalized.duplicates_only
      }
      if (params.order !== undefined && params.sort_desc === undefined) {
        normalized.sort_desc = params.order === 'desc'
        delete normalized.order
      }
      Object.entries(normalized).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== '') {
          qs.set(k, String(v))
        }
      })
    }
    const q = qs.toString()
    const raw = await req<SceneSegment[] | { segments?: SceneSegment[]; items?: SceneSegment[]; total?: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/inspection/segments${q ? `?${q}` : ''}`,
    )
    if (Array.isArray(raw)) {
      return { segments: raw, total: raw.length }
    }
    const segments = raw.segments ?? raw.items ?? []
    return { segments, total: raw.total ?? segments.length }
  },

  getSegmentDetail: async (projectId: string, segmentId: string): Promise<SegmentDetail> => {
    const raw = await req<
      | (SegmentDetail & { feedback?: ReviewFeedbackRecord[] })
      | (SceneSegment & {
          frames?: SegmentDetail['frames']
          transcripts?: SegmentDetail['transcripts']
          feedback_history?: SegmentDetail['feedback_history']
          feedback?: SegmentDetail['feedback_history']
          duplicate_group?: SegmentDetail['duplicate_group']
        })
    >(`/api/projects/${encodeURIComponent(projectId)}/inspection/segments/${encodeURIComponent(segmentId)}`)
    if ('segment' in raw && raw.segment) {
      return {
        segment: raw.segment,
        frames: raw.frames ?? [],
        transcripts: raw.transcripts ?? [],
        feedback_history: raw.feedback_history ?? raw.feedback ?? [],
        duplicate_group: raw.duplicate_group ?? null,
      }
    }
    const seg = raw as SceneSegment & {
      frames?: SegmentDetail['frames']
      transcripts?: SegmentDetail['transcripts']
      feedback_history?: SegmentDetail['feedback_history']
      feedback?: SegmentDetail['feedback_history']
      duplicate_group?: SegmentDetail['duplicate_group']
    }
    return {
      segment: seg,
      frames: seg.frames ?? [],
      transcripts: seg.transcripts ?? [],
      feedback_history: seg.feedback_history ?? seg.feedback ?? [],
      duplicate_group: seg.duplicate_group ?? null,
    }
  },

  reviewSegment: (projectId: string, segmentId: string, payload: SegmentReviewRequest) =>
    req<{
      ok?: boolean
      segment?: SceneSegment
      feedback?: ReviewFeedbackRecord
      revision?: number
    }>(
      `/api/projects/${encodeURIComponent(projectId)}/inspection/segments/${encodeURIComponent(segmentId)}/review`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    ),

  batchReviewSegments: (projectId: string, payload: BatchReviewRequest) =>
    req<
      Partial<ProjectCommandResult> & {
        ok?: boolean
        updated?: number
        segments?: SceneSegment[]
        command?: ProjectCommandResult
      }
    >(`/api/projects/${encodeURIComponent(projectId)}/inspection/segments/batch-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  adjustSegmentBoundary: (
    projectId: string,
    segmentId: string,
    payload: AdjustSegmentBoundaryRequest,
  ) =>
    req<{ ok?: boolean; segments?: SceneSegment[]; segment?: SceneSegment; message?: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/inspection/segments/${encodeURIComponent(segmentId)}/boundary`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    ),

  searchInspectionSegments: async (
    projectId: string,
    payload: SegmentSearchRequest,
  ): Promise<{ query: string; hits: SegmentSearchHit[]; total: number }> => {
    const raw = await req<
      SegmentSearchHit[] | { query?: string; hits?: SegmentSearchHit[]; total?: number; total_hits?: number }
    >(
      `/api/projects/${encodeURIComponent(projectId)}/inspection/search`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    )
    if (Array.isArray(raw)) {
      return { query: payload.query, hits: raw, total: raw.length }
    }
    const hits = (raw.hits ?? []).map((h) => ({
      ...h,
      similarity: h.similarity ?? h.calibrated_confidence ?? h.score ?? 0,
      match_source: h.match_source ?? h.source_type,
    }))
    return { query: raw.query ?? payload.query, hits, total: raw.total ?? raw.total_hits ?? hits.length }
  },

  rescoreInspectionSegments: (projectId: string, payload: RescoreRequest) =>
    req<{
      ok?: boolean
      vlog_mode?: RescoreRequest['vlog_mode']
      weights?: RescoreRequest['weights']
      segments?: SceneSegment[]
      count?: number
      updated_count?: number
      summary?: InspectionSummary
    }>(`/api/projects/${encodeURIComponent(projectId)}/inspection/rescore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  listDuplicateGroups: async (projectId: string): Promise<{ groups: DuplicateGroup[] }> => {
    const raw = await req<
      DuplicateGroup[] | { groups?: DuplicateGroup[]; duplicate_groups?: DuplicateGroup[] }
    >(`/api/projects/${encodeURIComponent(projectId)}/inspection/duplicates`)
    if (Array.isArray(raw)) return { groups: raw }
    return { groups: raw.groups ?? raw.duplicate_groups ?? [] }
  },

  listTalkCutCandidates: async (
    projectId: string,
    padSec?: number,
  ): Promise<{ candidates: TalkCutCandidate[]; total_saved_sec: number }> => {
    const q = padSec !== undefined ? `?pad_sec=${encodeURIComponent(String(padSec))}` : ''
    const raw = await req<
      TalkCutCandidate[] | { candidates?: TalkCutCandidate[]; total_saved_sec?: number }
    >(`/api/projects/${encodeURIComponent(projectId)}/inspection/talk-cuts${q}`)
    const candidates = Array.isArray(raw) ? raw : raw.candidates ?? []
    const computedSaved = candidates.reduce(
      (acc, c) =>
        acc + Math.max(0, (c.padded_end ?? c.source_end) - (c.padded_start ?? c.source_start)),
      0,
    )
    const totalSaved = Array.isArray(raw) ? computedSaved : raw.total_saved_sec ?? computedSaved
    return { candidates, total_saved_sec: Number(totalSaved.toFixed(2)) }
  },

  getSelectionSummary: (
    projectId: string,
    includeMaybe = true,
    orderMode: 'custom' | 'capture_time' | 'score' = 'custom',
  ) => {
    const qs = new URLSearchParams({
      include_maybe: String(includeMaybe),
      order_mode: orderMode,
    })
    return req<SelectionSummary>(
      `/api/projects/${encodeURIComponent(projectId)}/selection?${qs.toString()}`,
    )
  },

  reorderSelection: (projectId: string, segmentIds: string[]) =>
    req<
      | SelectionSummary
      | { ok?: boolean; updated?: number; summary?: SelectionSummary; selection?: SelectionSummary; segment_ids?: string[] }
    >(
      `/api/projects/${encodeURIComponent(projectId)}/selection/reorder`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ segment_ids: segmentIds }),
      },
    ),

  exportSelectionPackage: (
    projectId: string,
    payload: ExportSelectionPackageRequest,
    sync = false,
  ) =>
    req<
      TaskInfo & {
        manifest?: SelectionManifest
        package_dir?: string
        manifest_path?: string
        report_html?: string
        exported_count?: number
        files?: { manifest?: string; html?: string; csv?: string; readme?: string }
        jianying_handoff?: Record<string, unknown> | null
      }
    >(
      `/api/projects/${encodeURIComponent(projectId)}/selection/export-package${sync ? '?sync=true' : ''}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    ),

  generateEditPlan: async (
    projectId: string,
    payload: GenerateEditPlanRequest,
  ): Promise<EditPlan> => {
    const raw = await req<EditPlan | { edit_plan?: EditPlan; plan?: EditPlan }>(
      `/api/projects/${encodeURIComponent(projectId)}/planning/edit-plan`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    )
    if ('edit_plan' in raw && raw.edit_plan) return raw.edit_plan
    if ('plan' in raw && raw.plan) return raw.plan
    return raw as EditPlan
  },

  executeProjectCommand: (projectId: string, payload: ProjectCommandRequest) =>
    req<ProjectCommandResult>(`/api/projects/${encodeURIComponent(projectId)}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  listCommandLogs: async (
    projectId: string,
    limit = 30,
  ): Promise<{ logs: ProjectCommandLogEntry[] }> => {
    const raw = await req<ProjectCommandLogEntry[] | { logs?: ProjectCommandLogEntry[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/commands/logs?limit=${encodeURIComponent(String(limit))}`,
    )
    const items = Array.isArray(raw) ? raw : raw.logs ?? []
    const normalized = items.map((lg) => ({
      ...lg,
      type: lg.type || lg.command_type || 'COMMAND',
      impactSummary: lg.impactSummary || lg.impact_summary || lg.after_summary || '',
    }))
    return { logs: normalized }
  },

  parseAgentIntent: async (
    projectId: string,
    payload: AgentNaturalIntentRequest,
  ): Promise<AgentIntentResponse> => {
    const raw = await req<AgentIntentResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/agent/parse-intent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    )
    const cmdResults = raw.command_results ?? raw.execution_results ?? (raw.command_result ? [raw.command_result] : [])
    const matched = (raw.matched_segments ?? []).map((m) => ({
      ...m,
      reason: m.reason || m.match_reason,
    }))
    return {
      ...raw,
      intent_type: raw.intent_type ?? raw.intent,
      summary: raw.summary || raw.impact_summary || raw.explanation || '',
      matched_count: raw.matched_count ?? matched.length,
      matched_segments: matched,
      command_results: cmdResults,
    }
  },
}
