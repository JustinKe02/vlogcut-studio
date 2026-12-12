export const FRAME_RATES = [24, 25, 29.97, 30, 50, 59.94, 60, 120] as const
export const FORMATS = ['mp4', 'mov', 'mxf', 'gif', 'mp3', 'wav', 'flac', 'm4a'] as const
export type ExportFps = typeof FRAME_RATES[number]
export type ExportFormat = typeof FORMATS[number]
export type DeliverySettings = {
  export_format: ExportFormat
  resolution: '480p' | '720p' | '1080p' | '2k' | '4k' | 'original'
  fps: ExportFps
  quality: 'high' | 'medium' | 'low'
  bit_depth: 8 | 10
  codec: 'auto' | 'h264' | 'hevc' | 'prores' | 'av1' | 'dnxhr'
  audio_bitrate: '128k' | '192k' | '256k' | '320k'
  audio_codec: 'aac' | 'pcm'
  audio_sample_rate: 44100 | 48000
  fast_start: boolean
  bitrate_mode: 'quality' | 'vbr' | 'cbr'
  video_bitrate_kbps: number | null
  custom_crf: number | null
  use_hw_accel: boolean
}
export type ExportOptions = DeliverySettings & {
  filename?: string
  output_dir?: string | null
  burn_subtitles: boolean
  export_srt: boolean
  sequence_id?: string | null
  range_start?: number | null
  range_end?: number | null
}

export const videoFormat = (fmt: ExportFormat) => fmt === 'mp4' || fmt === 'mov' || fmt === 'mxf'

export const defaultDelivery: DeliverySettings = {
  export_format: 'mp4', resolution: '1080p', fps: 30, quality: 'high', codec: 'auto', bit_depth: 8,
  audio_bitrate: '256k', audio_codec: 'aac', audio_sample_rate: 48000,
  bitrate_mode: 'quality', video_bitrate_kbps: null, custom_crf: null, fast_start: true, use_hw_accel: true,
}

export function closestRate(value = 30): ExportFps {
  return FRAME_RATES.reduce((best, rate) => Math.abs(rate-value) < Math.abs(best-value) ? rate : best, 30)
}

// Normalize on every change so toggling between formats can never submit stale hidden settings.
export function deliverySettings(previous: DeliverySettings, patch: Partial<DeliverySettings>): DeliverySettings {
  const s = { ...previous, ...patch }
  if (patch.codec === 'prores') s.export_format = 'mov'
  if (s.export_format === 'mxf') {
    s.codec = 'dnxhr'
    s.audio_codec = 'pcm'
    s.audio_sample_rate = 48000
    if (s.fps === 120) s.fps = 60
  } else {
    if (s.codec === 'dnxhr' || (s.codec === 'av1' && s.export_format !== 'mp4') ||
        (s.codec === 'prores' && s.export_format !== 'mov')) s.codec = 'auto'
    if (s.export_format !== 'mov') s.audio_codec = 'aac'
  }
  if (s.codec === 'prores') s.bit_depth = 10
  if (s.codec === 'h264') s.bit_depth = 8
  if (!videoFormat(s.export_format) || s.codec === 'prores' || s.codec === 'dnxhr') {
    s.bitrate_mode = 'quality'
    s.custom_crf = null
  }
  if (s.codec === 'av1' && s.bitrate_mode === 'cbr') s.bitrate_mode = 'vbr'
  if (s.bitrate_mode === 'quality') s.video_bitrate_kbps = null
  else {
    s.custom_crf = null
    if (patch.bitrate_mode && !s.video_bitrate_kbps) {
      s.video_bitrate_kbps = { '480p':2200, '720p':5000, '1080p':12000, '2k':24000, '4k':50000, original:16000 }[s.resolution]
    }
  }
  return s
}

export function validateDelivery(s: DeliverySettings) {
  const kbps = s.video_bitrate_kbps
  if (s.bitrate_mode !== 'quality' && (kbps == null || !Number.isInteger(kbps) || kbps < 100 || kbps > 250000))
    return '请输入 100 到 250000 之间的整数码率，单位为 kbps'
  return ''
}
