import type { AudioClipSettings } from '../types'

// Percentages in the controls, unit intervals in project JSON. The pitch
// control is stored in semitones on both sides.
export type VoiceTuning = { wind: number; enhance: number; noise: number; deess: number; pitch: number }

export function tuningFromAudio(audio: AudioClipSettings): VoiceTuning {
  return {
    wind: Math.round((audio.wind_reduction ?? 0) * 100),
    enhance: audio.voice_enhance ? Math.round((audio.voice_enhance_strength ?? 0.7) * 100) : 0,
    noise: audio.denoise_enabled ? Math.round((audio.denoise_strength ?? 0.6) * 100) : 0,
    deess: Math.round((audio.deess_strength ?? 0) * 100),
    pitch: audio.pitch_semitones ?? 0,
  }
}

export function voicePatch(p: Partial<VoiceTuning>): Partial<AudioClipSettings> {
  const patch: Partial<AudioClipSettings> = {}
  if (p.wind != null) patch.wind_reduction = p.wind / 100
  if (p.deess != null) patch.deess_strength = p.deess / 100
  if (p.pitch != null) patch.pitch_semitones = p.pitch
  if (p.enhance != null) {
    patch.voice_enhance = p.enhance > 0
    if (p.enhance > 0) patch.voice_enhance_strength = p.enhance / 100
  }
  if (p.noise != null) {
    patch.denoise_enabled = p.noise > 0
    if (p.noise > 0) patch.denoise_strength = p.noise / 100
  }
  return patch
}

export function parseVoicePreset(raw: string | null): VoiceTuning | null {
  try {
    const p = JSON.parse(raw || 'null')
    if (!p) return null
    const { wind, enhance, noise, deess = 0, pitch = 0 } = p
    if (![wind, enhance, noise, deess].every(n => Number.isFinite(n) && n >= 0 && n <= 100)
        || !Number.isInteger(pitch) || Math.abs(pitch) > 12) return null
    return { wind, enhance, noise, deess, pitch }
  } catch { return null }
}
