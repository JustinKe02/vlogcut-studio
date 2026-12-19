export type AspectRatio = '16:9' | '9:16' | '4:3' | '3:4' | '1:1' | '4:5' | '2.35:1'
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

export type VoiceFxPreset =
  | 'none'
  | 'uncle'
  | 'loli'
  | 'chipmunk'
  | 'robot'
  | 'echo_valley'
  | 'radio'
  | 'telephone'
  | 'megaphone'
  | 'vinyl'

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
  denoise_algorithm?: 'auto' | 'rnnoise' | 'afftdn'
  voice_enhance?: boolean
  voice_enhance_strength?: number
  wind_reduction?: number
  deess_strength?: number
  pitch_semitones?: number
  voice_fx?: VoiceFxPreset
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
export type KeyframeEasing = 'linear' | 'ease_in_out' | 'ease_in' | 'ease_out' | 'hold' | 'bezier'

export type RelightMode = 'portrait' | 'backlight' | 'studio'

export type SelectiveChannel = 'hue_hue' | 'hue_sat' | 'hue_lum' | 'lum_sat' | 'sat_sat'

export interface ColorSettings {
  selective_curves?: Partial<Record<SelectiveChannel, ToneCurvePoint[]>>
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
  relight_intensity?: number
  relight_warmth?: number
  relight_mode?: RelightMode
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

export type MaskType = 'none' | 'linear' | 'circle' | 'rect' | 'mirror' | 'pen' | 'text'

export interface PenPoint { x: number; y: number; dx: number; dy: number }

export interface MaskKeyframe {
  points?: PenPoint[]
  id: string
  time: number
  center_x: number
  center_y: number
  size: number
  angle: number
  feather: number
}

export interface MaskSettings {
  text?: string
  text_font?: string
  text_bold?: boolean
  points?: PenPoint[]
  type: MaskType
  center_x: number
  center_y: number
  size: number
  angle: number
  feather: number
  invert: boolean
  keyframes?: MaskKeyframe[]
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
  bezier?: [number,number,number,number] | null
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
  ratio: 'free' | AspectRatio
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
  | 'mosaic'
  | 'region_blur'
  | 'spotlight'
  | 'mono'
  | 'sepia'
  | 'glow'
  | 'quad'

export interface EffectRegion {
  pos_x: number
  pos_y: number
  width: number
  height: number
  keyframes: OverlayTrackKeyframe[]
}

export interface EffectClip {
  region?: EffectRegion | null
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
  file_path: string
  id: string
  name: string
  category: string
  duration: number
  audio_url: string
}

export interface MusicItem {
  id: string
  name: string
  file_path: string
  duration: number
  audio_url: string
  bpm: number | null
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
  | 'wipeup'
  | 'wipedown'
  | 'slideup'
  | 'slidedown'
  | 'smoothright'
  | 'smoothup'
  | 'smoothdown'
  | 'circleclose'
  | 'vertopen'
  | 'vertclose'
  | 'horzopen'
  | 'horzclose'
  | 'wipetl'
  | 'wipetr'
  | 'wipebl'
  | 'wipebr'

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
  sync_master_id?: string | null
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
  speaker_id?: string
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
  highlight_terms?: string[]
  highlight_color?: string
  secondary_enabled?: boolean
  secondary_font_size?: number
  secondary_color?: string
  letter_spacing?: number
  bold?: boolean
  italic?: boolean
}

export interface TimelineGroup {
  id: string
  members: { kind: 'clip' | 'bgm' | 'vo' | 'sub' | 'ov' | 'adj' | 'fx' | 'stk'; id: string }[]
}

export interface TimelineSequence extends Partial<Pick<ProjectState,
  'aspect_ratio' | 'fps' | 'normalize_loudness' | 'magnet_enabled' | 'track_locks' | 'track_hidden'
  | 'track_muted' | 'track_solo' | 'track_volumes' | 'track_pans' | 'master_volume'
  | 'subtitle_style' | 'subtitle_track_styles'>> {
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
  timeline_groups?: TimelineGroup[]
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
  timeline_groups?: TimelineGroup[]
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

export type CacheTarget = 'proxies' | 'thumbs' | 'exports'
export interface CacheScope {
  targets: CacheTarget[]
  project_id: string | null
}
export interface CleanupPreview {
  token: string
  count: number
  bytes: number
  protected_count: number
  projects: { id: string; name: string; count: number; bytes: number; examples: string[] }[]
}
export interface ProjectCache {
  id: string
  name: string
  proxies_mb: number
  thumbs_mb: number
  audio_mb: number
  exports_mb: number
}
export interface CacheStats extends Omit<ProjectCache, 'id' | 'name'> {
  projects: ProjectCache[]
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
  qwen3_asr_cached?: boolean
  sensevoice_cached?: boolean
  ten_vad_cached?: boolean
  gtcrn_cached?: boolean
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

// ============================================================================
// AI Media Inspection, Highlight Scoring, Duplicate Detection, Selection
// Package Export, Auto Rough-Cut EditPlan & Unified ProjectCommand Contracts
// (Matches backend/inspection_schemas.py)
// ============================================================================

export type ReviewStatus = 'UNREVIEWED' | 'KEEP' | 'MAYBE' | 'REJECT'
export type FeedbackAction =
  | 'KEEP'
  | 'MAYBE'
  | 'REJECT'
  | 'FAVORITE'
  | 'TRIMMED'
  | 'REPLACED'
  | 'UNREVIEWED'
export type VlogMode = 'daily' | 'travel' | 'walk' | 'talking_head' | 'food' | 'mixed'
export type AnalysisStatus = 'pending' | 'running' | 'done' | 'error'
export type CameraMotionType =
  | 'static'
  | 'handheld'
  | 'pan'
  | 'zoom_in'
  | 'zoom_out'
  | 'tilt'
  | 'unknown'
export type ShotScaleType = 'wide' | 'medium' | 'close_up' | 'extreme_close_up' | 'unknown'
export type OrientationType = 'landscape' | 'portrait' | 'square'
export type ExportCopyMode = 'reference_only' | 'stream_copy' | 'standard_mp4'
export type CommandType =
  | 'SET_SEGMENT_STATUS'
  | 'TRIM_SEGMENT'
  | 'CREATE_SELECTION'
  | 'APPLY_EDIT_PLAN'
  | 'MOVE_CLIP'
  | 'UNDO'

export interface QualityMetrics {
  blur_score: number
  exposure_score: number
  overexposed_ratio: number
  underexposed_ratio: number
  noise_score: number
  stability_score: number
  shake_intensity: number
  pan_speed: number
  audio_snr_db: number
  audio_rms_db: number
  audio_clipping_ratio: number
  speech_ratio: number
  ambient_score: number
  issues: string[]
  algorithm: string
}

export interface FrameAnalysis {
  frame_id: string
  segment_id: string
  asset_id: string
  timestamp_us: number
  timestamp: number
  image_path: string
  image_url: string
  caption: string
  objects: string[]
  persons: {
    count_estimate?: number
    area_ratio?: number
    center_x?: number
    center_y?: number
    [key: string]: unknown
  }
  actions: string[]
  shot_scale: ShotScaleType
  composition: string
  blur_score: number
  exposure_score: number
  motion_score: number
  phash: string
  confidence: number
}

export interface TranscriptWordItem {
  word: string
  start_us: number
  end_us: number
  start: number
  end: number
  confidence: number
}

export interface TranscriptSegmentItem {
  transcript_id: string
  asset_id: string
  segment_id?: string | null
  start_us: number
  end_us: number
  start_time: number
  end_time: number
  text: string
  words: TranscriptWordItem[]
  speaker_id: string
  is_silence: boolean
  confidence: number
}

export interface ScoreWeights {
  quality: number
  content: number
  visual: number
  audio: number
  editing_fit: number
}

export interface HighlightScoreBreakdown {
  overall: number
  quality: number
  content: number
  visual: number
  audio: number
  editing_fit: number
  vlog_mode: VlogMode
  scorer_version: string
  weights: ScoreWeights
  reasons: string[]
  suggested_role: 'opener' | 'body' | 'broll' | 'transition' | 'ending'
  suggested_in_us?: number | null
  suggested_out_us?: number | null
}

export interface SceneSegment {
  segment_id: string
  project_id: string
  asset_id: string
  asset_name: string
  media_type: 'video' | 'image'
  capture_time: string
  source_start_us: number
  source_end_us: number
  source_start: number
  source_end: number
  start_pts: number
  end_pts: number
  time_base: string
  trim_start_us?: number | null
  trim_end_us?: number | null
  trim_start?: number | null
  trim_end?: number | null
  keyframe_paths: string[]
  keyframe_urls: string[]
  scene_type: string
  subjects: string[]
  actions: string[]
  shot_scale: ShotScaleType
  camera_motion: CameraMotionType
  orientation: OrientationType
  motion_intensity: number
  summary: string
  tags: string[]
  tag_confidences: Record<string, number>
  has_speech: boolean
  transcript_snippet: string
  ambient_protected: boolean
  quality: QualityMetrics
  score: HighlightScoreBreakdown
  duplicate_group_id?: string | null
  is_duplicate_recommended: boolean
  review_status: ReviewStatus
  is_favorite: boolean
  selection_order?: number | null
  analysis_status: AnalysisStatus
  confidence: number
  model_version: string
  caption_key?: string
  updated_at: string
}

export interface DuplicateGroup {
  duplicate_group_id: string
  project_id: string
  segment_ids: string[]
  similarity: number
  phash_similarity: number
  embedding_similarity: number
  recommended_keep_segment: string
  reason: string
}

export interface ReviewFeedbackRecord {
  feedback_id: string
  project_id: string
  segment_id: string
  action: FeedbackAction
  previous_status: string
  new_status: string
  original_score: number
  scorer_version: string
  trim_start_us?: number | null
  trim_end_us?: number | null
  note: string
  created_at: string
}

export interface TalkCutCandidate {
  candidate_id: string
  asset_id: string
  segment_id?: string | null
  subtitle_id?: string | null
  kind: 'silence' | 'filler' | 'retake' | 'false_start'
  source_start: number
  source_end: number
  padded_start: number
  padded_end: number
  text: string
  reason: string
  confidence: number
  ambient_protected: boolean
}

export interface SelectionItem {
  segment_id: string
  asset_id: string
  asset_name: string
  source_path: string
  file_hash: string
  media_type: 'video' | 'image'
  review_status: ReviewStatus
  is_favorite: boolean
  order_index: number
  capture_time: string
  source_start_us: number
  source_end_us: number
  effective_start_us: number
  effective_end_us: number
  effective_duration: number
  original_duration: number
  preserve_audio: boolean
  score: number
  score_breakdown: Record<string, number>
  reasons: string[]
  summary: string
  tags: string[]
  quality_issues: string[]
  keyframe_url: string
}

export interface SelectionSummary {
  project_id: string
  total_segments: number
  keep_count: number
  maybe_count: number
  reject_count: number
  unreviewed_count: number
  favorite_count: number
  original_total_duration: number
  selected_keep_duration: number
  selected_maybe_duration: number
  reduction_ratio: number
  items: SelectionItem[]
}

export interface ExportSelectionPackageRequest {
  output_dir?: string | null
  package_name?: string | null
  include_maybe?: boolean
  include_photos?: boolean
  export_retained_audio?: boolean
  copy_mode?: ExportCopyMode
  order_mode?: 'custom' | 'capture_time' | 'score'
  also_export_jianying_draft?: boolean
  jianying_draft_name?: string | null
  jianying_draft_root_dir?: string | null
  register_in_jianying?: boolean
}

export interface SelectionManifestEntry {
  index: number
  segment_id: string
  asset_id: string
  asset_name: string
  media_type: 'video' | 'image'
  original_path: string
  file_hash: string
  source_start_us: number
  source_end_us: number
  source_start: number
  source_end: number
  review_status: ReviewStatus
  is_favorite: boolean
  ai_score: number
  score_breakdown: Record<string, number>
  reasons: string[]
  tags: string[]
  summary: string
  quality_issues: string[]
  user_feedback_history: Array<Record<string, unknown>>
  exported_rel_path: string
  audio_rel_path?: string | null
  thumbnail_rel_path?: string | null
  copy_mode: string
}

export interface SelectionManifest {
  schema_version: string
  project_id: string
  project_name: string
  exported_at: string
  package_dir: string
  order_mode: string
  copy_mode: string
  summary: Record<string, unknown>
  entries: SelectionManifestEntry[]
  jianying_handoff?: Record<string, unknown> | null
}

export interface PlannedClipEntry {
  order: number
  segment_id: string
  asset_id: string
  asset_name: string
  thumbnail_url?: string | null
  track: string
  source_start_us: number
  source_end_us: number
  source_start: number
  source_end: number
  timeline_start: number
  timeline_end: number
  role: 'opener' | 'body' | 'broll' | 'transition' | 'ending'
  score: number
  audio_policy: 'keep_original' | 'vocals_focus' | 'ambient_bed' | 'mute_broll'
  transition_in: 'none' | 'fade' | 'dissolve' | 'fadeblack'
  transition_duration: number
  subtitle_ids: string[]
  generated_subtitles?: SubtitleSegment[]
  reason: string
}

export interface EditPlan {
  plan_id: string
  project_id: string
  vlog_mode: VlogMode
  target_duration_sec: number
  estimated_duration_sec: number
  sequence_name: string
  project_settings: Record<string, unknown> & {
    story_mode?: boolean
    story_brief?: string
    project_revision?: number
    avoid_sensitive?: boolean
    duration_mode?: 'content' | 'target'
    music_id?: string
    music?: Omit<MusicItem, 'file_path'> & { target_bpm: number; volume: number }
    official_lut?: string
    action_lut?: boolean
    auto_subtitles?: boolean
    refine_moments?: boolean
    target_aspect?: 'auto' | AspectRatio
    analysis_count?: number
    deep_count?: number
  }
  selected_segments: string[]
  clips: PlannedClipEntry[]
  audio_policy: Record<string, unknown>
  transition_policy: Record<string, unknown>
  subtitle_references: string[]
  warnings: string[]
  explanation: string
  created_at: string
}

export interface ProjectCommandRequest {
  commandId?: string
  projectId?: string | null
  expectedRevision?: number | null
  type: CommandType
  payload: Record<string, unknown>
  source?: string
  dry_run?: boolean
}

export interface ProjectCommandResult {
  ok: boolean
  commandId: string
  projectId: string
  type: CommandType
  dry_run: boolean
  previousRevision: number
  newRevision: number
  impactSummary: string
  affectedIds: string[]
  details: Record<string, unknown>
  canUndo: boolean
  warnings: string[]
}

export interface ProjectCommandLogEntry {
  commandId?: string
  command_id?: string
  projectId?: string
  project_id?: string
  type: CommandType | string
  command_type?: CommandType | string
  source?: string
  previousRevision?: number
  previous_revision?: number
  newRevision?: number
  new_revision?: number
  impactSummary?: string
  impact_summary?: string
  after_summary?: string
  affectedIds?: string[]
  affected_ids?: string[]
  created_at?: string
  timestamp?: string
  undone?: boolean
  payload?: Record<string, unknown>
}

export interface InspectionSummary {
  project_id: string
  asset_count?: number
  analyzed_asset_count?: number
  total_assets?: number
  analyzed_assets?: number
  total_segments: number
  analyzed_segments?: number
  status_counts?: Partial<Record<ReviewStatus, number>>
  keep_count?: number
  maybe_count?: number
  reject_count?: number
  unreviewed_count?: number
  favorite_count?: number
  issue_count?: number
  issues_count?: number
  duplicate_group_count?: number
  duplicate_groups_count?: number
  duplicate_segment_count?: number
  speech_segment_count?: number
  high_score_count?: number
  avg_score?: number
  original_total_duration?: number
  selected_keep_duration?: number
  selected_maybe_duration?: number
  reduction_ratio?: number
  vlog_mode?: VlogMode
  weights?: ScoreWeights
  last_run_at?: string | null
  last_inspected_at?: string | null
  has_inspection?: boolean
}

export interface SegmentSearchHit {
  segment_id: string
  asset_id: string
  asset_name?: string
  source_start: number
  source_end: number
  similarity?: number
  score?: number
  calibrated_confidence?: number
  raw_similarity?: number | null
  highlight_score?: number
  source_type?: string
  match_source?: string
  reason?: string
  matched_reasons?: string[]
  review_status?: ReviewStatus
  summary?: string
  tags?: string[]
  keyframe_url?: string | null
  segment?: SceneSegment
}

export interface SegmentDetail {
  segment: SceneSegment
  frames: FrameAnalysis[]
  transcripts: TranscriptSegmentItem[]
  feedback_history: ReviewFeedbackRecord[]
  duplicate_group?: DuplicateGroup | null
}

export interface AgentIntentMatchedSegment {
  segment_id: string
  asset_id?: string
  asset_name?: string
  source_start?: number
  source_end?: number
  score?: number
  review_status?: ReviewStatus
  proposed_status?: ReviewStatus | null
  summary?: string
  reason?: string
  match_reason?: string
  reasons?: string[]
  tags?: string[]
  quality_issues?: string[]
  keyframe_url?: string
  similarity?: number
}

export interface AgentIntentResponse {
  ok?: boolean
  project_id?: string
  instruction: string
  intent?: string
  intent_type?: string
  summary: string
  impact_summary?: string
  explanation?: string
  matched_count?: number
  matched_segments?: AgentIntentMatchedSegment[]
  proposed_commands?: ProjectCommandRequest[]
  proposed_command?: ProjectCommandRequest | null
  executed?: boolean
  auto_confirm?: boolean
  requires_confirmation?: boolean
  project_revision?: number
  command_results?: ProjectCommandResult[]
  execution_results?: ProjectCommandResult[]
  command_result?: ProjectCommandResult | null
  edit_plan?: EditPlan | null
  warnings?: string[]
}

export interface RunInspectionRequest {
  deep_segment_ids?: string[]
  asset_ids?: string[] | null
  vlog_mode?: VlogMode
  weights?: ScoreWeights | null
  run_scene_detect?: boolean
  run_vision_tagging?: boolean
  run_quality_analysis?: boolean
  run_duplicate_detect?: boolean
  run_highlight_scoring?: boolean
  force_reanalyze?: boolean
}

export interface SegmentReviewRequest {
  review_status?: ReviewStatus | null
  is_favorite?: boolean | null
  trim_start?: number | null
  trim_end?: number | null
  note?: string
}

export interface BatchReviewRequest {
  segment_ids: string[]
  review_status: ReviewStatus
  note?: string
  expected_revision?: number | null
  dry_run?: boolean
}

export interface AdjustSegmentBoundaryRequest {
  action: 'split' | 'merge_next' | 'update_range'
  split_time?: number | null
  source_start?: number | null
  source_end?: number | null
}

export interface SegmentSearchRequest {
  query: string
  top_k?: number
  review_status?: ReviewStatus[] | null
  min_score?: number | null
}

export interface RescoreRequest {
  vlog_mode: VlogMode
  weights?: ScoreWeights | null
}

export interface GenerateEditPlanRequest {
  duration_mode?: 'content' | 'target'
  music_id?: string
  action_lut?: boolean
  auto_subtitles?: boolean
  story_mode?: boolean
  story_brief?: string
  target_aspect?: 'auto' | AspectRatio
  avoid_sensitive?: boolean
  refine_moments?: boolean
  vlog_mode?: VlogMode
  target_duration_sec?: number
  include_maybe?: boolean
  only_reviewed_keep?: boolean
  sequence_name?: string | null
  transition_style?: 'cut_only' | 'gentle_dissolve' | 'rhythmic'
}

export interface AgentNaturalIntentRequest {
  instruction: string
  vlog_mode?: VlogMode
  auto_confirm?: boolean
  expected_revision?: number | null
}
