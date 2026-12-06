export type AspectRatio = '16:9' | '9:16' | '4:3'
export type AudioMode = 'original' | 'vocals_only' | 'background_only' | 'custom'
export type FitMode = 'contain' | 'cover' | 'blur_bg'
export type DeviceType = 'dji_action5_log' | 'phone_log' | 'standard'

export interface LutPreset {
  id: string
  name: string
  filename: string
  path: string
  device_hint: 'dji_action5_log' | 'phone_log' | 'creative' | 'generic'
  is_builtin: boolean
  lut_size: number
}

export interface AudioClipSettings {
  mode: AudioMode
  vocals_volume: number
  background_volume: number
  fade_in: number
  fade_out: number
  audio_lead_in?: number
  audio_trail_out?: number
  mute_on_speedup: boolean
  denoise_enabled?: boolean
  denoise_strength?: number
  voice_enhance?: boolean
}

export interface HslChannel {
  hue: number
  sat: number
  lum: number
}

export type FilterPreset =
  | 'none'
  | 'teal_orange'
  | 'jp_fresh'
  | 'fuji_film'
  | 'black_gold'
  | 'warm_retro'
  | 'bw_doc'

export interface ToneCurvePoint {
  x: number
  y: number
}

export type HdrToneMapMode = 'none' | 'hlg_to_709' | 'pq_to_709'
export type KeyframeEasing = 'linear' | 'ease_in_out' | 'ease_in' | 'ease_out'

export interface ColorSettings {
  lut_id: string | null
  lut_enabled: boolean
  lut_intensity: number
  hdr_tone_map?: HdrToneMapMode
  brightness: number
  contrast: number
  saturation: number
  temperature: number
  tint?: number
  highlights?: number
  shadows?: number
  sharpness?: number
  video_denoise?: number
  vignette?: number
  enhance_quality?: boolean
  filter_preset?: FilterPreset
  hsl?: Record<string, HslChannel>
  tone_curve?: ToneCurvePoint[]
  tone_curve_r?: ToneCurvePoint[]
  tone_curve_g?: ToneCurvePoint[]
  tone_curve_b?: ToneCurvePoint[]
  wheel_shadows_r?: number
  wheel_shadows_g?: number
  wheel_shadows_b?: number
  wheel_shadows_y?: number
  wheel_mids_r?: number
  wheel_mids_g?: number
  wheel_mids_b?: number
  wheel_mids_y?: number
  wheel_highs_r?: number
  wheel_highs_g?: number
  wheel_highs_b?: number
  wheel_highs_y?: number
  beauty_smooth?: number
  beauty_whiten?: number
  beauty_rosy?: number
}

export type SpeedCurvePreset =
  | 'none'
  | 'montage'
  | 'hero'
  | 'bullet'
  | 'jump_cut'
  | 'flash_in'
  | 'flash_out'
  | 'custom'

export interface SpeedCurvePoint {
  x: number
  y: number
}

export interface NgCandidate {
  sub_id: string
  asset_id: string
  kind?: 'ng' | 'filler'
  text: string
  cleaned_text?: string
  matched_text: string
  reason: string
  confidence: number
  source_start: number
  source_end: number
  saved_sec: number
}

export interface VisualSearchHit {
  asset_id: string
  asset_name: string
  source_time: number
  timeline_time: number | null
  score: number
  reason: string
  thumbnail_url: string | null
}

export interface HighlightShot {
  asset_id: string
  asset_name: string
  source_start: number
  source_end: number
  score: number
  reason: string
  thumbnail_url: string | null
}

export interface VlogChapter {
  time: number
  timecode: string
  title: string
  summary: string
}

export interface ChaptersResult {
  chapters: VlogChapter[]
  bilibili_text: string
  title_suggestions: string[]
  tags: string[]
}

export type MaskType = 'none' | 'linear' | 'circle' | 'rect' | 'mirror'

export interface MaskSettings {
  type: MaskType
  center_x: number
  center_y: number
  size: number
  angle: number
  feather: number
  invert: boolean
}

export interface ChromaKeySettings {
  enabled: boolean
  color: string
  similarity: number
  smoothness: number
}

export interface ClipKeyframe {
  id: string
  time: number
  scale: number
  pos_x: number
  pos_y: number
  rotation: number
  opacity: number
  easing?: KeyframeEasing
}

export interface TtsVoice {
  id: string
  name: string
  lang: string
}

export interface CropSettings {
  top: number
  bottom: number
  left: number
  right: number
  ratio: 'free' | '16:9' | '9:16' | '4:3' | '3:4' | '1:1' | '2.35:1'
}

export type ClipAnimInType =
  | 'none'
  | 'fade'
  | 'zoom_in'
  | 'slide_left'
  | 'slide_right'
  | 'slide_up'
  | 'slide_down'
  | 'blur_in'

export type ClipAnimOutType =
  | 'none'
  | 'fade'
  | 'zoom_out'
  | 'slide_left'
  | 'slide_right'
  | 'slide_up'
  | 'slide_down'

export interface ClipAnimation {
  in_type: ClipAnimInType
  in_duration: number
  out_type: ClipAnimOutType
  out_duration: number
}

export interface AudioKeyframe {
  id: string
  time: number
  volume: number
}

export type BlendMode = 'normal' | 'screen' | 'overlay' | 'multiply' | 'lighten' | 'darken'
export type AudioEqPreset = 'none' | 'telephone' | 'echo' | 'bass_boost' | 'radio' | 'bright'
export type TextFontPreset = 'default' | 'neon' | 'gold' | 'variety' | 'bubble' | 'minimal'
export type EffectType =
  | 'cinema_bars'
  | 'blur'
  | 'shake'
  | 'film_grain'
  | 'rgb_split'
  | 'flash'
  | 'retro_vignette'

export interface EffectClip {
  id: string
  name: string
  effect_type: EffectType
  timeline_start: number
  duration: number
  intensity: number
  track_index?: number
  disabled?: boolean
}

export interface StickerClip {
  id: string
  name: string
  kind: 'emoji' | 'image'
  content: string
  file_path?: string | null
  timeline_start: number
  duration: number
  pos_x: number
  pos_y: number
  scale: number
  rotation: number
  opacity: number
  disabled?: boolean
}

export interface SfxItem {
  id: string
  name: string
  category: string
  duration: number
  audio_url: string
}

export interface TransformSettings {
  scale: number
  pos_x: number
  pos_y: number
  rotation: number
  flip_horizontal?: boolean
  opacity?: number
  fit_mode: FitMode
  crop?: CropSettings
  blend_mode?: BlendMode
}

export type TransitionType =
  | 'none'
  | 'fade'
  | 'fadeblack'
  | 'fadewhite'
  | 'wipeleft'
  | 'wiperight'
  | 'slideright'
  | 'slideleft'
  | 'circleopen'
  | 'zoomin'
  | 'dissolve'
  | 'smoothleft'
  | 'pixelize'

export interface TransitionSettings {
  type: TransitionType
  duration: number
}

export interface OverlayTrackKeyframe {
  time: number
  pos_x: number
  pos_y: number
}

export interface TextOverlay {
  id: string
  text: string
  subtext: string
  style: 'location_badge' | 'chapter_title' | 'lower_third' | 'center_big'
  font_preset?: TextFontPreset
  letter_spacing?: number
  vertical?: boolean
  scale?: number
  rotation?: number
  timeline_start: number
  duration: number
  pos_x: number
  pos_y: number
  color: string
  bg_color: string
  font_size: number
  animation?: ClipAnimation
  track_keyframes?: OverlayTrackKeyframe[]
}

export interface VoiceoverClip {
  id: string
  name: string
  file_path: string
  audio_url: string
  duration: number
  timeline_start: number
  source_start?: number
  source_end?: number
  volume: number
  speed?: number
  track_index?: number
  fade_in?: number
  fade_out?: number
  eq_preset?: AudioEqPreset
  volume_keyframes?: AudioKeyframe[]
  disabled?: boolean
}

export interface AdjustmentClip {
  id: string
  name: string
  timeline_start: number
  duration: number
  track_index?: number
  color: ColorSettings
  disabled?: boolean
}

export interface TimelineMarker {
  id: string
  time: number
  label: string
  color: string
}

export interface MediaAsset {
  id: string
  name: string
  source_path: string
  proxy_url: string | null
  thumbnail_url: string | null
  filmstrip_url: string | null
  waveform_url: string | null
  duration: number
  width: number
  height: number
  fps: number
  codec: string
  pix_fmt: string
  bit_depth: number
  device_type: DeviceType
  device_label: string
  creation_time: string
  tag: 'none' | 'highlight' | 'maybe' | 'reject'
  ambient_protected?: boolean
  source_missing?: boolean
  has_audio: boolean
  audio_wav_path: string | null
  vocals_wav_path: string | null
  background_wav_path: string | null
  audio_url: string | null
  vocals_url: string | null
  background_url: string | null
  proxy_status: 'pending' | 'running' | 'done' | 'error'
  separation_status: 'idle' | 'running' | 'done' | 'error'
  separation_model: string | null
  transcription_status: 'idle' | 'running' | 'done' | 'error'
  default_lut_id: string | null
  alpha_packed?: boolean
  media_type?: 'video' | 'image'
  image_url?: string | null
  folder?: string
}

export interface TimelineClip {
  id: string
  asset_id: string
  track: string
  source_start: number
  source_end: number
  timeline_start: number
  speed: number
  speed_curve_preset?: SpeedCurvePreset
  speed_curve?: SpeedCurvePoint[]
  disabled: boolean
  is_silence: boolean
  ambient_protected?: boolean
  audio: AudioClipSettings
  color: ColorSettings
  transform: TransformSettings
  transition_in?: TransitionSettings
  mask?: MaskSettings
  chroma_key?: ChromaKeySettings
  keyframes?: ClipKeyframe[]
  animation?: ClipAnimation
  optical_flow?: boolean
  overlay_audio_enabled?: boolean
  is_compound?: boolean
  compound_label?: string
  compound_children?: Array<Record<string, unknown>>
}

export interface BgmClip {
  id: string
  name: string
  file_path: string
  audio_url: string
  duration: number
  timeline_start: number
  source_start: number
  source_end: number
  volume: number
  speed?: number
  loop?: boolean
  ducking_enabled: boolean
  ducking_volume: number
  fade_in: number
  fade_out: number
  track_index?: number
  kind?: 'bgm' | 'sfx' | 'extracted' | 'voiceover'
  eq_preset?: AudioEqPreset
  volume_keyframes?: AudioKeyframe[]
  beat_markers?: number[]
  waveform_url?: string | null
  disabled?: boolean
}

export interface TranscriptWord {
  word: string
  start: number
  end: number
  deleted: boolean
}

export interface SubtitleSegment {
  id: string
  asset_id: string
  source_start: number
  source_end: number
  timeline_start?: number | null
  timeline_end?: number | null
  track_index?: number
  text: string
  secondary_text?: string
  words: TranscriptWord[]
  is_silence: boolean
  deleted: boolean
  style_override?: Partial<SubtitleStyle> | null
}

export interface SubtitleStyle {
  enabled: boolean
  preset: 'classic' | 'box' | 'yellow' | 'minimal'
  font_family: string
  font_size: number
  color: string
  outline_color: string
  outline_width: number
  shadow_enabled?: boolean
  bg_color: string
  bg_enabled: boolean
  pos_y: number
  animation?: 'none' | 'karaoke' | 'pop' | 'highlight'
  highlight_color?: string
  secondary_enabled?: boolean
  secondary_font_size?: number
  secondary_color?: string
  letter_spacing?: number
  bold?: boolean
  italic?: boolean
}

export interface TimelineSequence {
  id: string
  name: string
  clips: TimelineClip[]
  bgm_clips: BgmClip[]
  voiceover_clips?: VoiceoverClip[]
  text_overlays?: TextOverlay[]
  adjustment_clips?: AdjustmentClip[]
  effect_clips?: EffectClip[]
  sticker_clips?: StickerClip[]
  markers?: TimelineMarker[]
  subtitles: SubtitleSegment[]
  video_track_count?: number
  audio_track_count?: number
  subtitle_track_count?: number
}

export interface ProjectState {
  id: string
  name: string
  revision?: number
  created_at: string
  updated_at: string
  aspect_ratio: AspectRatio
  fps: number
  normalize_loudness: boolean
  magnet_enabled?: boolean
  assets: MediaAsset[]
  media_folders?: string[]
  clips: TimelineClip[]
  bgm_clips: BgmClip[]
  voiceover_clips?: VoiceoverClip[]
  text_overlays?: TextOverlay[]
  adjustment_clips?: AdjustmentClip[]
  effect_clips?: EffectClip[]
  sticker_clips?: StickerClip[]
  markers?: TimelineMarker[]
  subtitles: SubtitleSegment[]
  video_track_count?: number
  audio_track_count?: number
  subtitle_track_count?: number
  active_sequence_id?: string
  active_sequence_name?: string
  sequences?: TimelineSequence[]
  subtitle_style: SubtitleStyle
  subtitle_track_styles?: Record<string, Partial<SubtitleStyle>>
  track_locks?: Record<string, boolean>
  track_hidden?: Record<string, boolean>
  track_muted?: Record<string, boolean>
  track_solo?: Record<string, boolean>
  track_volumes?: Record<string, number>
  track_pans?: Record<string, number>
  master_volume?: number
  device_lut_rules: Record<string, string | null>
}

export interface ProjectSummary {
  id: string
  name: string
  aspect_ratio: AspectRatio
  updated_at: string
  created_at: string
  asset_count: number
  clip_count: number
  duration: number
  thumbnail_url: string | null
}

export interface WaveformData {
  duration: number
  points_per_sec: number
  original: number[]
  vocals: number[]
  background: number[]
}

export interface TaskInfo {
  id: string
  kind: string
  project_id: string
  title: string
  status: 'queued' | 'running' | 'done' | 'error' | 'cancelled'
  progress: number
  message: string
  result: Record<string, unknown> | null
  error: string | null
  created_at: number
  updated_at: number
}

export interface UserPresets {
  glossary_terms: string[]
  glossary_replacements: Array<{ wrong: string; right: string }>
  subtitle_presets: Array<{ id: string; name: string; style: Partial<SubtitleStyle> }>
  color_presets: Array<{ id: string; name: string; color: Partial<ColorSettings> }>
  overlay_presets?: Array<{ id: string; name: string; overlay: Partial<TextOverlay> }>
}

export interface CacheStats {
  proxies_mb: number
  thumbs_mb: number
  audio_mb: number
  exports_mb: number
  models_mb: number
  total_mb: number
  models_dir: string
  projects_dir: string
}

export interface OfflineModelItem {
  key: string
  name: string
  category: string
  ready: boolean
  size_mb: number
  est_mb: number
  deletable?: boolean
}

export interface OfflineModelsStatus {
  whisper_cached: boolean
  whisper_small_cached?: boolean
  whisper_medium_cached?: boolean
  whisper_large_cached?: boolean
  demucs_cached?: boolean
  bs_roformer_cached?: boolean
  rvm_matting_cached: boolean
  cn_clip_cached?: boolean
  melo_tts_cached: boolean
  windows_tts_ready: boolean
  translate_zh_en_cached: boolean
  translate_en_zh_cached: boolean
  translate_nllb_cached: boolean
  strict_offline?: boolean
  models?: OfflineModelItem[]
}

export interface VramStatus {
  active_slot: string | null
  registered_slots: string[]
  allocated_mb: number
  reserved_mb: number
  total_mb: number
}

export interface LocalFontInfo {
  family: string
  label: string
  path: string
}

export interface ProjectBackupInfo {
  filename: string
  updated_at: string
  size_kb: number
  is_latest?: boolean
}

export interface SystemInfo {
  gpu_name: string
  cuda_available: boolean
  nvenc_h264: boolean
  nvenc_hevc: boolean
  ffmpeg_ok: boolean
  jianying_draft_dir: string
  luts_dir: string
  projects_dir: string
  models_dir?: string
  strict_offline?: boolean
  vram?: VramStatus
}

export interface AgentActionSpec {
  action: string
  desc: string
  params: Record<string, string>
}

export interface AgentBridgeInfo {
  api_base: string
  endpoints: Record<string, string>
  python_exe: string
  mcp_script: string
  cli_script: string
  mcp_config: Record<string, unknown>
  prompt_template: string
  actions: AgentActionSpec[]
}

export interface AgentActionLog {
  id: string
  timestamp: string
  source: string
  project_id: string
  actions: string[]
  summary: string
  ok: boolean
}

export interface AgentUiCommand {
  type: 'switch_project' | 'select_clip' | 'seek_playhead' | 'open_crop_modal'
  project_id?: string
  clip_id?: string
  time?: number
}

export interface AgentSyncEvent {
  event: 'agent_sync'
  project_id: string
  mutated: boolean
  summary: string
  log_entry?: AgentActionLog
  ui_commands?: AgentUiCommand[]
}
