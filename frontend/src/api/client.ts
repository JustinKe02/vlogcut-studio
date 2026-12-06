import type {
  AiConfig,
  AiRoughCutPlan,
  AspectRatio,
  CacheStats,
  ChaptersResult,
  ColorSettings,
  HighlightShot,
  LutPreset,
  MediaAsset,
  NgCandidate,
  OfflineModelsStatus,
  ProjectState,
  ProjectSummary,
  SfxItem,
  StickerClip,
  SystemInfo,
  TaskInfo,
  TtsVoice,
  UserPresets,
  VisualSearchHit,
  WaveformData,
} from '../types'
import { resolveApiUrl } from '../utils/nativeBridge'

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

export const api = {
  getSystemInfo: () => req<SystemInfo>('/api/system/info'),

  // Projects
  listProjects: () => req<ProjectSummary[]>('/api/projects'),
  createProject: (name: string, aspect_ratio: AspectRatio = '16:9') =>
    req<ProjectState>('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, aspect_ratio }),
    }),
  getProject: (id: string) => req<ProjectState>(`/api/projects/${id}`),
  saveProject: (project: ProjectState) =>
    req<ProjectState>(`/api/projects/${project.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(project),
    }),
  deleteProject: (id: string) =>
    req<{ ok: boolean }>(`/api/projects/${id}`, { method: 'DELETE' }),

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
    modelSize: 'small' | 'medium' | 'large-v3-turbo' = 'medium',
    language = 'zh',
    minSilenceSec = 0.65,
  ) =>
    req<TaskInfo>(`/api/projects/${projectId}/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        asset_ids: assetIds,
        model_size: modelSize,
        language,
        detect_silence: true,
        min_silence_sec: minSilenceSec,
      }),
    }),

  // LUTs
  listLuts: () => req<LutPreset[]>('/api/luts'),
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

  // SVIP AI: Neural TTS, Bilingual Translation & Video Stabilization
  listTtsVoices: () => req<TtsVoice[]>('/api/tts/voices'),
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

  // Offline Status, Personal Presets, Glossary & F-Drive Cache
  getOfflineModelsStatus: () => req<OfflineModelsStatus>('/api/models/offline-status'),
  getPresets: () => req<UserPresets>('/api/presets'),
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
  exportSrtOnly: (projectId: string) =>
    req<{ srt_path: string; srt_url: string; count: number }>(`/api/projects/${projectId}/export/srt`, {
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
    opts: { clip_id: string; label_text: string; target_mode: 'person' | 'point'; init_x?: number; init_y?: number },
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
  cleanCache: (targets: Array<'proxies' | 'thumbs' | 'exports'>) =>
    req<{ freed_mb: number; cache: CacheStats }>('/api/system/cache/clean', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targets }),
    }),
  cancelTask: (taskId: string) =>
    req<TaskInfo>(`/api/tasks/${taskId}/cancel`, { method: 'POST' }),

  // Built-in Offline SFX, Beat Detection & Sticker Upload
  listSfx: () => req<{ items: SfxItem[] }>('/api/sfx'),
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

  // Export
  exportMp4: (
    projectId: string,
    opts: {
      filename?: string
      resolution: '1080p' | '4k' | '720p'
      fps?: 24 | 30 | 60
      quality?: 'high' | 'medium' | 'low'
      bit_depth: 8 | 10
      burn_subtitles: boolean
      export_srt: boolean
      use_hw_accel: boolean
      export_format?: 'mp4' | 'mp3' | 'wav' | 'gif'
      range_start?: number | null
      range_end?: number | null
    },
  ) =>
    req<TaskInfo>(`/api/projects/${projectId}/export/mp4`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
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
  ) =>
    req<TaskInfo>(`/api/projects/${projectId}/export/jianying`, {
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

  // Configurable AI Assistant API
  getAiConfig: () => req<AiConfig>('/api/ai/config'),
  saveAiConfig: (opts: {
    provider?: string
    base_url?: string
    api_key?: string
    model?: string
    temperature?: number
    max_tokens?: number
  }) =>
    req<AiConfig>('/api/ai/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    }),
  testAiConnection: (opts?: {
    provider?: string
    base_url?: string
    api_key?: string
    model?: string
  }) =>
    req<{ ok: boolean; model: string; latency_ms: number; reply: string }>('/api/ai/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts || {}),
    }),
  generateAiRoughCut: (
    projectId: string,
    opts: {
      instruction: string
      mode?: 'rough_cut' | 'polish_subtitles' | 'chapters_and_titles' | 'highlights'
      target_duration_sec?: number | null
      include_thumbnails?: boolean
    },
  ) =>
    req<AiRoughCutPlan>(`/api/projects/${projectId}/ai/rough-cut`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    }),

  listTasks: (projectId?: string) =>
    req<TaskInfo[]>(projectId ? `/api/tasks?project_id=${projectId}` : '/api/tasks'),
}
