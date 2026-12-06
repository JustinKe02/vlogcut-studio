import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Camera,
  Columns2,
  Crop,
  Crosshair,
  Eye,
  EyeOff,
  Film,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  SkipBack,
  SkipForward,
  Sliders,
  Volume2,
} from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import type {
  AudioEqPreset,
  BgmClip,
  ColorSettings,
  CropSettings,
  MediaAsset,
  SubtitleStyle,
  TextFontPreset,
  VoiceoverClip,
} from '../types'
import { resolveApiUrl } from '../utils/nativeBridge'
import {
  clipDuration,
  evaluateAudioVolume,
  evaluateClipAnimation,
  evaluateClipTransform,
  findActiveAdjustmentAtTime,
  findActiveV1AtTime,
  findActiveVideoOverlaysAtTime,
  formatTimecode,
  getActiveSpeechWindows,
  getTimelineDuration,
  mapSubtitlesToTimeline,
  type ActiveClipHit,
} from '../utils/timeline'
import { parseCubeLut, registerPreviewCanvas, WebGLLutRenderer, type ParsedCubeLut } from '../utils/webglLut'

const lutCache = new Map<string, ParsedCubeLut>()

function cropToClipPath(crop?: CropSettings): string | undefined {
  if (!crop) return undefined
  const t = Math.max(0, Math.min(45, (crop.top || 0) * 100))
  const r = Math.max(0, Math.min(45, (crop.right || 0) * 100))
  const b = Math.max(0, Math.min(45, (crop.bottom || 0) * 100))
  const l = Math.max(0, Math.min(45, (crop.left || 0) * 100))
  if (t < 0.05 && r < 0.05 && b < 0.05 && l < 0.05) return undefined
  return `inset(${t.toFixed(2)}% ${r.toFixed(2)}% ${b.toFixed(2)}% ${l.toFixed(2)}%)`
}

function getTextPresetStyle(
  preset: TextFontPreset | undefined,
  baseColor: string,
  baseBg: string,
): React.CSSProperties {
  if (preset === 'neon') {
    return {
      color: '#00F5FF',
      backgroundColor: 'rgba(10, 8, 28, 0.55)',
      textShadow: '0 0 8px #00F5FF, 0 0 18px #FF2A85',
      border: '1px solid rgba(0, 245, 255, 0.5)',
    }
  }
  if (preset === 'gold') {
    return {
      color: '#FFD75E',
      backgroundColor: 'rgba(28, 18, 4, 0.65)',
      textShadow: '0 2px 6px rgba(90, 51, 0, 0.95), 0 0 12px rgba(255, 215, 94, 0.45)',
      border: '1px solid rgba(255, 215, 94, 0.45)',
    }
  }
  if (preset === 'variety') {
    return {
      color: '#FFE600',
      backgroundColor: 'rgba(217, 30, 24, 0.85)',
      textShadow: '2px 2px 0 #111, -1px -1px 0 #111, 1px -1px 0 #111, -1px 1px 0 #111',
      border: '2px solid #FFFFFF',
    }
  }
  if (preset === 'bubble') {
    return {
      color: '#FFFFFF',
      backgroundColor: 'rgba(255, 111, 165, 0.88)',
      textShadow: '0 1px 3px rgba(130, 20, 60, 0.8)',
      borderRadius: 999,
      border: '2px solid #FFF5F8',
    }
  }
  if (preset === 'minimal') {
    return {
      color: baseColor,
      backgroundColor: 'transparent',
      textShadow: '0 2px 6px rgba(0,0,0,0.85)',
    }
  }
  return {
    color: baseColor,
    backgroundColor: baseBg,
  }
}

const DEFAULT_COLOR: ColorSettings = {
  lut_id: null,
  lut_enabled: false,
  lut_intensity: 1,
  brightness: 0,
  contrast: 1,
  saturation: 1,
  temperature: 0,
}

function mergeAdjustmentColor(base: ColorSettings, adj?: ColorSettings | null): ColorSettings {
  if (!adj) return base
  return {
    ...base,
    lut_id: adj.lut_enabled && adj.lut_id ? adj.lut_id : base.lut_id,
    lut_enabled: (adj.lut_enabled && Boolean(adj.lut_id)) || base.lut_enabled,
    lut_intensity: adj.lut_enabled && adj.lut_id ? adj.lut_intensity : base.lut_intensity,
    hdr_tone_map: adj.hdr_tone_map && adj.hdr_tone_map !== 'none' ? adj.hdr_tone_map : base.hdr_tone_map,
    brightness: (base.brightness || 0) + (adj.brightness || 0),
    contrast: (base.contrast ?? 1) * (adj.contrast ?? 1),
    saturation: (base.saturation ?? 1) * (adj.saturation ?? 1),
    temperature: (base.temperature || 0) + (adj.temperature || 0),
    tint: (base.tint || 0) + (adj.tint || 0),
    highlights: (base.highlights || 0) + (adj.highlights || 0),
    shadows: (base.shadows || 0) + (adj.shadows || 0),
    vignette: Math.min(1, (base.vignette || 0) + (adj.vignette || 0)),
    filter_preset: adj.filter_preset && adj.filter_preset !== 'none' ? adj.filter_preset : base.filter_preset,
    tone_curve: adj.tone_curve && adj.tone_curve.length >= 2 ? adj.tone_curve : base.tone_curve,
    tone_curve_r: adj.tone_curve_r && adj.tone_curve_r.length >= 2 ? adj.tone_curve_r : base.tone_curve_r,
    tone_curve_g: adj.tone_curve_g && adj.tone_curve_g.length >= 2 ? adj.tone_curve_g : base.tone_curve_g,
    tone_curve_b: adj.tone_curve_b && adj.tone_curve_b.length >= 2 ? adj.tone_curve_b : base.tone_curve_b,
    wheel_shadows_r: (base.wheel_shadows_r || 0) + (adj.wheel_shadows_r || 0),
    wheel_shadows_g: (base.wheel_shadows_g || 0) + (adj.wheel_shadows_g || 0),
    wheel_shadows_b: (base.wheel_shadows_b || 0) + (adj.wheel_shadows_b || 0),
    wheel_shadows_y: (base.wheel_shadows_y || 0) + (adj.wheel_shadows_y || 0),
    wheel_mids_r: (base.wheel_mids_r || 0) + (adj.wheel_mids_r || 0),
    wheel_mids_g: (base.wheel_mids_g || 0) + (adj.wheel_mids_g || 0),
    wheel_mids_b: (base.wheel_mids_b || 0) + (adj.wheel_mids_b || 0),
    wheel_mids_y: (base.wheel_mids_y || 0) + (adj.wheel_mids_y || 0),
    wheel_highs_r: (base.wheel_highs_r || 0) + (adj.wheel_highs_r || 0),
    wheel_highs_g: (base.wheel_highs_g || 0) + (adj.wheel_highs_g || 0),
    wheel_highs_b: (base.wheel_highs_b || 0) + (adj.wheel_highs_b || 0),
    wheel_highs_y: (base.wheel_highs_y || 0) + (adj.wheel_highs_y || 0),
  }
}

function applyEqNodeParams(eq: AudioEqPreset | undefined, hp: BiquadFilterNode, lp: BiquadFilterNode, peak: BiquadFilterNode) {
  if (eq === 'telephone') {
    hp.frequency.value = 420
    lp.frequency.value = 3200
    peak.frequency.value = 1500
    peak.gain.value = 4
  } else if (eq === 'radio') {
    hp.frequency.value = 320
    lp.frequency.value = 4200
    peak.frequency.value = 2200
    peak.gain.value = 5.5
  } else if (eq === 'bass_boost') {
    hp.frequency.value = 20
    lp.frequency.value = 20000
    peak.frequency.value = 110
    peak.gain.value = 6.5
  } else if (eq === 'bright') {
    hp.frequency.value = 60
    lp.frequency.value = 20000
    peak.frequency.value = 3800
    peak.gain.value = 4.5
  } else {
    hp.frequency.value = 20
    lp.frequency.value = 20000
    peak.frequency.value = 1000
    peak.gain.value = 0
  }
}

/** Synced extra video/image overlay layer for simultaneous V3..V8 multi-track compositing (with crop, blend mode, animation & embedded audio!) */
const ExtraVideoOverlayLayer: React.FC<{
  projectId?: string
  hit: ActiveClipHit
  asset: MediaAsset
  isPlaying: boolean
  shuttleSpeed: number
  selected: boolean
  zIndex: number
  onMouseDown: (e: React.MouseEvent) => void
}> = ({ projectId, hit, asset, isPlaying, shuttleSpeed, selected, zIndex, onMouseDown }) => {
  const vRef = useRef<HTMLVideoElement>(null)
  const isImg = asset.media_type === 'image'
  const imgFallback = projectId ? `/api/projects/${projectId}/assets/${asset.id}/image` : null
  const src = resolveApiUrl(isImg ? asset.image_url || imgFallback || asset.thumbnail_url : asset.proxy_url)
  const tr = evaluateClipTransform(hit.clip, hit.clipLocalTime)
  const anim = evaluateClipAnimation(hit.clip.animation, hit.clipLocalTime, clipDuration(hit.clip))

  useEffect(() => {
    if (isImg) return
    const v = vRef.current
    if (!v || !src) return
    if (v.getAttribute('data-src') !== src) {
      v.setAttribute('data-src', src)
      v.src = src
      v.load()
    }
  }, [src, isImg])

  useEffect(() => {
    if (isImg) return
    const v = vRef.current
    if (!v || v.readyState < 1) return
    if (!isPlaying || Math.abs(v.currentTime - hit.sourceTime) > 0.3) {
      try {
        v.currentTime = hit.sourceTime
      } catch {
        // ignore
      }
    }
    const wantAudio =
      isPlaying &&
      shuttleSpeed > 0 &&
      asset.has_audio &&
      (hit.clip.overlay_audio_enabled ?? true) &&
      hit.clip.audio.vocals_volume > 0.01
    v.muted = !wantAudio
    if (wantAudio) v.volume = Math.max(0, Math.min(1, hit.clip.audio.vocals_volume))
    v.playbackRate = Math.max(0.25, Math.min(8, hit.instantSpeed * Math.max(0.25, Math.abs(shuttleSpeed))))
    if (isPlaying && shuttleSpeed > 0) v.play().catch(() => {})
    else v.pause()
  }, [isImg, hit.sourceTime, hit.instantSpeed, hit.clip.overlay_audio_enabled, hit.clip.audio.vocals_volume, asset.has_audio, isPlaying, shuttleSpeed])

  if (!src) return null
  const tx = (tr.pos_x || 0) * 50 + anim.txPct
  const ty = (tr.pos_y || 0) * 50 + anim.tyPct
  const sx = (tr.scale || 1) * anim.scale * (tr.flip_horizontal ? -1 : 1)
  const sy = (tr.scale || 1) * anim.scale
  const blend = hit.clip.transform.blend_mode || 'normal'
  return (
    <div
      onMouseDown={onMouseDown}
      style={{
        zIndex,
        opacity: (tr.opacity ?? 1) * anim.opacity,
        mixBlendMode: blend as React.CSSProperties['mixBlendMode'],
        filter: anim.blurPx > 0.2 ? `blur(${anim.blurPx.toFixed(1)}px)` : undefined,
        transform: `translate(${tx}%, ${ty}%) scaleX(${sx}) scaleY(${sy}) rotate(${tr.rotation || 0}deg)`,
      }}
      className="absolute inset-0 flex items-center justify-center pointer-events-auto cursor-move"
    >
      {isImg ? (
        <img
          src={src}
          alt={asset.name}
          draggable={false}
          crossOrigin="anonymous"
          style={{ clipPath: cropToClipPath(hit.clip.transform.crop) }}
          className={`max-w-full max-h-full object-contain rounded shadow-2xl ${
            selected ? 'ring-2 ring-[#00D4DA]' : 'ring-1 ring-white/25'
          }`}
        />
      ) : (
        <video
          ref={vRef}
          playsInline
          preload="auto"
          crossOrigin="anonymous"
          style={{ clipPath: cropToClipPath(hit.clip.transform.crop) }}
          className={`max-w-full max-h-full object-contain rounded shadow-2xl ${
            selected ? 'ring-2 ring-[#00D4DA]' : 'ring-1 ring-white/25'
          }`}
        />
      )}
    </div>
  )
}

/** Synced independent audio track player for multi-track A1..A8 BGM / SFX / Extracted Audio (with Web Audio Gain >100%, Pan, EQ, Loop & Ducking!) */
const MultiAudioTrackItem: React.FC<{
  bgm: BgmClip
  playhead: number
  totalDuration: number
  isPlaying: boolean
  shuttleSpeed: number
  muted: boolean
  isSpeaking: boolean
  trackVolume: number
  trackPan: number
  masterVolume: number
}> = ({
  bgm,
  playhead,
  totalDuration,
  isPlaying,
  shuttleSpeed,
  muted,
  isSpeaking,
  trackVolume,
  trackPan,
  masterVolume,
}) => {
  const aRef = useRef<HTMLAudioElement>(null)
  const webAudioRef = useRef<{
    ctx: AudioContext
    gain: GainNode
    panner: StereoPannerNode
    hp: BiquadFilterNode
    lp: BiquadFilterNode
    peak: BiquadFilterNode
  } | null>(null)
  const src = resolveApiUrl(bgm.audio_url)
  const s0 = bgm.source_start || 0
  const s1 = bgm.source_end > s0 ? bgm.source_end : bgm.duration
  const spd = Math.max(0.5, Math.min(3.0, bgm.speed || 1.0))
  const singleDur = Math.max(0.1, (s1 - s0) / spd)
  const effectiveDur = bgm.loop ? Math.max(singleDur, totalDuration - bgm.timeline_start) : singleDur
  const active =
    !bgm.disabled && playhead >= bgm.timeline_start && playhead <= bgm.timeline_start + effectiveDur

  useEffect(() => {
    const el = aRef.current
    if (!el || !src) return
    if (el.getAttribute('data-src') !== src) {
      el.setAttribute('data-src', src)
      el.src = src
      el.load()
    }
  }, [src])

  useEffect(() => {
    return () => {
      try {
        webAudioRef.current?.ctx.close()
      } catch {
        // ignore
      }
      webAudioRef.current = null
    }
  }, [])

  useEffect(() => {
    const el = aRef.current
    if (!el) return
    if (!active || muted) {
      el.volume = 0
      el.pause()
      return
    }
    const local = Math.max(0, playhead - bgm.timeline_start)
    let env = 1
    if (bgm.fade_in > 0.01 && local < bgm.fade_in) env = Math.min(env, local / bgm.fade_in)
    if (bgm.fade_out > 0.01 && effectiveDur - local < bgm.fade_out) {
      env = Math.min(env, Math.max(0, (effectiveDur - local) / bgm.fade_out))
    }
    const kfVol = evaluateAudioVolume(bgm.volume, bgm.volume_keyframes, local)
    const baseVol = bgm.ducking_enabled && isSpeaking ? Math.min(kfVol, bgm.ducking_volume) : kfVol
    const totalGain = Math.max(0, Math.min(3.0, baseVol * env * trackVolume * masterVolume))

    const needWebAudio =
      totalGain > 1.0 ||
      Math.abs(trackPan) > 0.02 ||
      (bgm.eq_preset && bgm.eq_preset !== 'none')
    if (needWebAudio && !webAudioRef.current && typeof AudioContext !== 'undefined') {
      try {
        const ctx = new AudioContext()
        const srcNode = ctx.createMediaElementSource(el)
        const hp = ctx.createBiquadFilter()
        hp.type = 'highpass'
        const lp = ctx.createBiquadFilter()
        lp.type = 'lowpass'
        const peak = ctx.createBiquadFilter()
        peak.type = 'peaking'
        peak.Q.value = 1.2
        const gain = ctx.createGain()
        const panner = ctx.createStereoPanner()
        srcNode.connect(hp)
        hp.connect(lp)
        lp.connect(peak)
        peak.connect(gain)
        gain.connect(panner)
        panner.connect(ctx.destination)
        webAudioRef.current = { ctx, gain, panner, hp, lp, peak }
      } catch {
        // ignore
      }
    }
    const wa = webAudioRef.current
    if (wa) {
      if (isPlaying && wa.ctx.state === 'suspended') wa.ctx.resume().catch(() => {})
      applyEqNodeParams(bgm.eq_preset, wa.hp, wa.lp, wa.peak)
      wa.gain.gain.value = totalGain
      wa.panner.pan.value = Math.max(-1, Math.min(1, trackPan))
      el.volume = 1
    } else {
      el.volume = Math.max(0, Math.min(1, totalGain))
    }

    try {
      el.playbackRate = Math.max(0.25, Math.min(4, spd * Math.max(0.25, Math.abs(shuttleSpeed || 1))))
    } catch {
      // ignore
    }

    const spanSrc = Math.max(0.1, s1 - s0)
    const offsetInSrc = bgm.loop ? (local * spd) % spanSrc : local * spd
    const targetT = Math.min(bgm.duration, s0 + offsetInSrc)
    if (el.readyState >= 1 && (!isPlaying || Math.abs(el.currentTime - targetT) > 0.35)) {
      try {
        el.currentTime = targetT
      } catch {
        // ignore
      }
    }
    if (isPlaying && shuttleSpeed > 0) el.play().catch(() => {})
    else el.pause()
  }, [
    active,
    muted,
    playhead,
    isPlaying,
    shuttleSpeed,
    isSpeaking,
    bgm,
    s0,
    s1,
    effectiveDur,
    spd,
    trackVolume,
    trackPan,
    masterVolume,
  ])

  return <audio ref={aRef} preload="auto" crossOrigin="anonymous" className="hidden" />
}

/** Synced independent Voiceover track player supporting simultaneous overlapping voiceovers, fades, keyframes, EQ, pan & >100% gain! */
const MultiVoiceoverTrackItem: React.FC<{
  vo: VoiceoverClip
  playhead: number
  isPlaying: boolean
  shuttleSpeed: number
  muted: boolean
  trackVolume: number
  trackPan: number
  masterVolume: number
}> = ({ vo, playhead, isPlaying, shuttleSpeed, muted, trackVolume, trackPan, masterVolume }) => {
  const aRef = useRef<HTMLAudioElement>(null)
  const webAudioRef = useRef<{
    ctx: AudioContext
    gain: GainNode
    panner: StereoPannerNode
    hp: BiquadFilterNode
    lp: BiquadFilterNode
    peak: BiquadFilterNode
  } | null>(null)
  const src = resolveApiUrl(vo.audio_url)
  const s0 = vo.source_start ?? 0
  const s1 = vo.source_end && vo.source_end > s0 ? vo.source_end : vo.duration
  const spd = Math.max(0.5, Math.min(3.0, vo.speed || 1.0))
  const dur = Math.max(0.1, (s1 - s0) / spd)
  const active = !vo.disabled && playhead >= vo.timeline_start && playhead <= vo.timeline_start + dur

  useEffect(() => {
    const el = aRef.current
    if (!el || !src) return
    if (el.getAttribute('data-src') !== src) {
      el.setAttribute('data-src', src)
      el.src = src
      el.load()
    }
  }, [src])

  useEffect(() => {
    return () => {
      try {
        webAudioRef.current?.ctx.close()
      } catch {
        // ignore
      }
      webAudioRef.current = null
    }
  }, [])

  useEffect(() => {
    const el = aRef.current
    if (!el) return
    if (!active || muted || shuttleSpeed < 0) {
      el.volume = 0
      el.pause()
      return
    }
    const local = Math.max(0, playhead - vo.timeline_start)
    let env = 1
    const fi = vo.fade_in || 0
    const fo = vo.fade_out || 0
    if (fi > 0.01 && local < fi) env = Math.min(env, local / fi)
    if (fo > 0.01 && dur - local < fo) env = Math.min(env, Math.max(0, (dur - local) / fo))
    const kfVol = evaluateAudioVolume(vo.volume, vo.volume_keyframes, local)
    const totalGain = Math.max(0, Math.min(3.0, kfVol * env * trackVolume * masterVolume))

    const needWebAudio =
      totalGain > 1.0 || Math.abs(trackPan) > 0.02 || (vo.eq_preset && vo.eq_preset !== 'none')
    if (needWebAudio && !webAudioRef.current && typeof AudioContext !== 'undefined') {
      try {
        const ctx = new AudioContext()
        const srcNode = ctx.createMediaElementSource(el)
        const hp = ctx.createBiquadFilter()
        hp.type = 'highpass'
        const lp = ctx.createBiquadFilter()
        lp.type = 'lowpass'
        const peak = ctx.createBiquadFilter()
        peak.type = 'peaking'
        peak.Q.value = 1.2
        const gain = ctx.createGain()
        const panner = ctx.createStereoPanner()
        srcNode.connect(hp)
        hp.connect(lp)
        lp.connect(peak)
        peak.connect(gain)
        gain.connect(panner)
        panner.connect(ctx.destination)
        webAudioRef.current = { ctx, gain, panner, hp, lp, peak }
      } catch {
        // ignore
      }
    }
    const wa = webAudioRef.current
    if (wa) {
      if (isPlaying && wa.ctx.state === 'suspended') wa.ctx.resume().catch(() => {})
      applyEqNodeParams(vo.eq_preset, wa.hp, wa.lp, wa.peak)
      wa.gain.gain.value = totalGain
      wa.panner.pan.value = Math.max(-1, Math.min(1, trackPan))
      el.volume = 1
    } else {
      el.volume = Math.max(0, Math.min(1, totalGain))
    }

    try {
      el.playbackRate = Math.max(0.25, Math.min(4, spd * Math.max(0.25, Math.abs(shuttleSpeed || 1))))
    } catch {
      // ignore
    }

    const targetT = Math.min(vo.duration, s0 + local * spd)
    if (el.readyState >= 1 && (!isPlaying || Math.abs(el.currentTime - targetT) > 0.3)) {
      try {
        el.currentTime = targetT
      } catch {
        // ignore
      }
    }
    if (isPlaying && shuttleSpeed > 0) el.play().catch(() => {})
    else el.pause()
  }, [active, muted, playhead, isPlaying, shuttleSpeed, vo, s0, dur, spd, trackVolume, trackPan, masterVolume])

  return <audio ref={aRef} preload="auto" crossOrigin="anonymous" className="hidden" />
}

async function fetchCachedLut(lutId: string): Promise<ParsedCubeLut> {
  const cached = lutCache.get(lutId)
  if (cached) return cached
  const text = await api.getLutText(lutId)
  const parsed = parseCubeLut(text)
  lutCache.set(lutId, parsed)
  return parsed
}

export const PreviewPlayer: React.FC = () => {
  const {
    project,
    selectedClipId,
    selectedStickerId,
    selectedOverlayId,
    previewMode,
    sourcePreviewAssetId,
    sourcePlayhead,
    sourceIn,
    sourceOut,
    playhead,
    skimmerEnabled,
    skimmerTime,
    isPlaying,
    shuttleSpeed,
    globalLutBypass,
    audioAbBypass,
    stabilizeCropPreview,
    splitCompare,
    splitPos,
    previewFullscreen,
    trackMuted,
    mutedSubTracks,
    trackHidden,
    trackSolo,
    audioMixerOpen,
    trackPointPickMode,
    setPreviewMode,
    setSourcePlayhead,
    setSourceIn,
    setSourceOut,
    addAssetToTimeline,
    setPlayhead,
    setIsPlaying,
    togglePlay,
    setGlobalLutBypass,
    setSplitCompare,
    setSplitPos,
    setPreviewFullscreen,
    setAudioMixerOpen,
    setTrackPointPickMode,
    setPickedTrackPoint,
    openCoverMaker,
    openCropModal,
    pushUndoSnapshot,
    trimClip,
    updateClipTransform,
    selectClip,
    selectSticker,
    selectOverlay,
    updateStickerClip,
    updateTextOverlay,
    showToast,
  } = useEditorStore()

  // V1 refs
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rendererRef = useRef<WebGLLutRenderer | null>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)

  // V2 B-roll PiP refs
  const v2CanvasRef = useRef<HTMLCanvasElement>(null)
  const v2RendererRef = useRef<WebGLLutRenderer | null>(null)
  const v2VideoRef = useRef<HTMLVideoElement>(null)
  const v2ImageRef = useRef<HTMLImageElement>(null)

  // Audio refs + Web Audio API Real-Time Denoise / Voice Enhance / Gain (>100%) / Pan / Stereo VU Analyser
  const vocalsAudioRef = useRef<HTMLAudioElement>(null)
  const bgAudioRef = useRef<HTMLAudioElement>(null)
  const audioFxRef = useRef<{
    ctx: AudioContext
    hp: BiquadFilterNode
    lp: BiquadFilterNode
    lowEq: BiquadFilterNode
    highEq: BiquadFilterNode
    comp: DynamicsCompressorNode
    v1Gain: GainNode
    v1Pan: StereoPannerNode
    bgGain: GainNode
    masterGain: GainNode
    analyserL: AnalyserNode
    analyserR: AnalyserNode
    bufL: Uint8Array<ArrayBuffer>
    bufR: Uint8Array<ArrayBuffer>
  } | null>(null)

  const stageRef = useRef<HTMLDivElement>(null)
  const trimBarRef = useRef<HTMLDivElement>(null)

  const [draggingSplit, setDraggingSplit] = useState(false)
  const [videoReady, setVideoReady] = useState(false)
  const [imageReady, setImageReady] = useState(false)
  const [v2Ready, setV2Ready] = useState(false)
  const [v2ImageReady, setV2ImageReady] = useState(false)
  const [barDrag, setBarDrag] = useState<null | 'in' | 'out' | 'scrub'>(null)
  const [vuLevel, setVuLevel] = useState<{ l: number; r: number }>({ l: 0, r: 0 })

  // Direct on-canvas drag, 4-corner scale & rotation knob interaction state
  const [canvasDrag, setCanvasDrag] = useState<{
    clipId: string
    mode: 'move' | 'scale' | 'rotate'
    startX: number
    startY: number
    origPosX: number
    origPosY: number
    origScale: number
    origRotation: number
    centerX?: number
    centerY?: number
    startAngle?: number
  } | null>(null)
  const [itemDrag, setItemDrag] = useState<{
    kind: 'overlay' | 'sticker'
    id: string
    mode: 'move' | 'scale' | 'rotate'
    startX: number
    startY: number
    origX: number
    origY: number
    origScale: number
    origRot: number
  } | null>(null)
  const [editingOverlayId, setEditingOverlayId] = useState<string | null>(null)
  const [snapGuide, setSnapGuide] = useState<{ x: boolean; y: boolean }>({ x: false, y: false })

  // Jianying Skimmer (预览轴): scrub preview live on hover without moving playhead
  const effectiveTime =
    previewMode === 'timeline' && skimmerEnabled && skimmerTime !== null && !isPlaying
      ? skimmerTime
      : playhead

  const totalDuration = useMemo(
    () => (project ? getTimelineDuration(project.clips, project) : 0),
    [project],
  )
  const mappedSubtitles = useMemo(
    () => (project ? mapSubtitlesToTimeline(project) : []),
    [project],
  )
  const speechWindows = useMemo(
    () =>
      project
        ? getActiveSpeechWindows(
            project.subtitles,
            project.clips,
            project.magnet_enabled ?? true,
            project.voiceover_clips || [],
          )
        : [],
    [project],
  )

  const activeHit = useMemo(
    () => (project ? findActiveV1AtTime(project.clips, effectiveTime) : null),
    [project, effectiveTime],
  )
  const activeClip = previewMode === 'timeline' ? activeHit?.clip ?? null : null

  const activeOverlayHits = useMemo(() => {
    if (!project || previewMode !== 'timeline') return []
    return findActiveVideoOverlaysAtTime(project.clips, effectiveTime).filter(
      (h) => !trackHidden[h.clip.track] && !(h.clip.track === 'V2' && trackMuted.V2),
    )
  }, [project, previewMode, effectiveTime, trackHidden, trackMuted.V2])

  const activeV2Hit = activeOverlayHits[0] ?? null
  const extraOverlayHits = useMemo(() => activeOverlayHits.slice(1), [activeOverlayHits])
  const activeV2Clip = activeV2Hit?.clip ?? null
  const activeV2Asset = useMemo(
    () =>
      project && activeV2Clip
        ? project.assets.find((a) => a.id === activeV2Clip.asset_id) ?? null
        : null,
    [project, activeV2Clip],
  )

  const activeAdjustment = useMemo(
    () =>
      project && previewMode === 'timeline' && !trackHidden['ADJ']
        ? findActiveAdjustmentAtTime(project, effectiveTime)
        : null,
    [project, previewMode, trackHidden, effectiveTime],
  )

  const activeEffects = useMemo(() => {
    if (!project || previewMode !== 'timeline' || trackHidden['FX']) return []
    return (project.effect_clips || []).filter(
      (ef) => !ef.disabled && effectiveTime >= ef.timeline_start && effectiveTime <= ef.timeline_start + ef.duration,
    )
  }, [project, previewMode, trackHidden, effectiveTime])

  const activeStickers = useMemo(() => {
    if (!project || previewMode !== 'timeline' || trackHidden['STK']) return []
    return (project.sticker_clips || []).filter(
      (st) => !st.disabled && effectiveTime >= st.timeline_start && effectiveTime <= st.timeline_start + st.duration,
    )
  }, [project, previewMode, trackHidden, effectiveTime])

  const activeAsset = useMemo(() => {
    if (!project) return null
    if (previewMode === 'source') {
      return (
        project.assets.find((a) => a.id === sourcePreviewAssetId) ??
        project.assets[0] ??
        null
      )
    }
    return activeClip ? project.assets.find((a) => a.id === activeClip.asset_id) ?? null : null
  }, [project, previewMode, sourcePreviewAssetId, activeClip])

  const activeColor: ColorSettings = useMemo(() => {
    if (previewMode === 'timeline' && activeClip) {
      return mergeAdjustmentColor(activeClip.color, activeAdjustment?.color)
    }
    if (previewMode === 'source' && activeAsset) {
      const lutId = activeAsset.default_lut_id ?? project?.device_lut_rules[activeAsset.device_type] ?? null
      return { ...DEFAULT_COLOR, lut_id: lutId, lut_enabled: Boolean(lutId) }
    }
    return DEFAULT_COLOR
  }, [previewMode, activeClip, activeAdjustment, activeAsset, project])

  const activeSubtitles = useMemo(
    () =>
      previewMode === 'timeline'
        ? mappedSubtitles.filter(
            (s) =>
              s.text.trim().length > 0 &&
              effectiveTime >= s.start &&
              effectiveTime <= s.end &&
              !mutedSubTracks[s.track_index ?? 0],
          )
        : [],
    [previewMode, mappedSubtitles, effectiveTime, mutedSubTracks],
  )

  const activeOverlays = useMemo(() => {
    if (!project || previewMode !== 'timeline' || trackMuted.OV) return []
    return (project.text_overlays || []).filter(
      (o) => effectiveTime >= o.timeline_start && effectiveTime <= o.timeline_start + o.duration,
    )
  }, [project, previewMode, effectiveTime, trackMuted.OV])

  const activeVoiceover = useMemo(() => {
    if (!project || previewMode !== 'timeline') return null
    return (
      (project.voiceover_clips || []).find((v) => {
        if (v.disabled) return false
        const vs = v.source_start ?? 0
        const ve = v.source_end && v.source_end > vs ? v.source_end : v.duration
        const vSpd = Math.max(0.5, Math.min(3.0, v.speed || 1.0))
        const vDur = Math.max(0.1, (ve - vs) / vSpd)
        return playhead >= v.timeline_start && playhead <= v.timeline_start + vDur
      }) ?? null
    )
  }, [project, previewMode, playhead])

  // Compute live visual transition across all 12 Jianying transitions!
  const transitionVisual = useMemo(() => {
    if (previewMode !== 'timeline' || !activeHit || !activeClip?.transition_in) {
      return { opacity: 1, fadeBlack: 0, fadeWhite: 0, scaleMul: 1, txPct: 0, clipPath: undefined as string | undefined }
    }
    const tr = activeClip.transition_in
    if (tr.type === 'none' || activeHit.clipLocalTime >= tr.duration) {
      return { opacity: 1, fadeBlack: 0, fadeWhite: 0, scaleMul: 1, txPct: 0, clipPath: undefined as string | undefined }
    }
    const p = Math.max(0, Math.min(1, activeHit.clipLocalTime / Math.max(0.05, tr.duration)))
    if (tr.type === 'fadeblack') return { opacity: 1, fadeBlack: 1 - p, fadeWhite: 0, scaleMul: 1, txPct: 0, clipPath: undefined }
    if (tr.type === 'fadewhite') return { opacity: 1, fadeBlack: 0, fadeWhite: 1 - p, scaleMul: 1, txPct: 0, clipPath: undefined }
    if (tr.type === 'wipeleft' || tr.type === 'smoothleft') {
      return { opacity: 1, fadeBlack: 0, fadeWhite: 0, scaleMul: 1, txPct: 0, clipPath: `inset(0 ${(1 - p) * 100}% 0 0)` }
    }
    if (tr.type === 'wiperight') {
      return { opacity: 1, fadeBlack: 0, fadeWhite: 0, scaleMul: 1, txPct: 0, clipPath: `inset(0 0 0 ${(1 - p) * 100}%)` }
    }
    if (tr.type === 'circleopen') {
      return { opacity: 1, fadeBlack: 0, fadeWhite: 0, scaleMul: 1, txPct: 0, clipPath: `circle(${Math.round(p * 85)}% at 50% 50%)` }
    }
    if (tr.type === 'zoomin') {
      return { opacity: 0.35 + 0.65 * p, fadeBlack: 0, fadeWhite: 0, scaleMul: 0.78 + 0.22 * p, txPct: 0, clipPath: undefined }
    }
    if (tr.type === 'slideright') {
      return { opacity: 1, fadeBlack: 0, fadeWhite: 0, scaleMul: 1, txPct: -(1 - p) * 55, clipPath: undefined }
    }
    if (tr.type === 'slideleft') {
      return { opacity: 1, fadeBlack: 0, fadeWhite: 0, scaleMul: 1, txPct: (1 - p) * 55, clipPath: undefined }
    }
    return { opacity: 0.25 + 0.75 * p, fadeBlack: 0, fadeWhite: 0, scaleMul: 1, txPct: 0, clipPath: undefined }
  }, [previewMode, activeHit, activeClip])

  const drawCurrentFrame = useCallback(() => {
    const vid = videoRef.current
    const img = imageRef.current
    const renderer = rendererRef.current
    const st = useEditorStore.getState()
    const proj = st.project
    if (!renderer || !proj) return
    const curT = st.previewMode === 'timeline' && st.skimmerEnabled && st.skimmerTime !== null && !st.isPlaying
      ? st.skimmerTime
      : st.playhead

    if (st.previewMode === 'source') {
      const asset = proj.assets.find((a) => a.id === st.sourcePreviewAssetId) ?? proj.assets[0]
      const isImg = asset?.media_type === 'image'
      const mediaEl: HTMLVideoElement | HTMLImageElement | null = isImg ? img : vid
      const ready = isImg
        ? Boolean(img && img.complete && img.naturalWidth > 0)
        : Boolean(vid && vid.readyState >= 2 && vid.videoWidth > 0)
      if (asset && mediaEl && ready) {
        const lutId = asset.default_lut_id ?? proj.device_lut_rules[asset.device_type] ?? null
        renderer.renderFrame(
          mediaEl,
          { ...DEFAULT_COLOR, lut_id: lutId, lut_enabled: Boolean(lutId) },
          st.globalLutBypass,
          st.splitCompare,
          st.splitPos,
          undefined,
          undefined,
          Boolean(asset.alpha_packed),
          undefined,
        )
      }
    } else {
      const hit = findActiveV1AtTime(proj.clips, curT)
      if (hit) {
        const v1Asset = proj.assets.find((a) => a.id === hit.clip.asset_id)
        const isImg = v1Asset?.media_type === 'image'
        const mediaEl: HTMLVideoElement | HTMLImageElement | null = isImg ? img : vid
        const ready = isImg
          ? Boolean(img && img.complete && img.naturalWidth > 0)
          : Boolean(vid && vid.readyState >= 2 && vid.videoWidth > 0)
        if (mediaEl && ready) {
          const adj = !st.trackHidden['ADJ'] ? findActiveAdjustmentAtTime(proj, curT) : null
          const mergedCol = mergeAdjustmentColor(hit.clip.color, adj?.color)
          renderer.renderFrame(
            mediaEl,
            mergedCol,
            st.globalLutBypass,
            st.splitCompare,
            st.splitPos,
            hit.clip.mask,
            hit.clip.chroma_key,
            Boolean(v1Asset?.alpha_packed),
            hit.clip.transform.crop,
          )
        }
      }
    }

    // Also render primary overlay canvas (V2..V8 bottom overlay) with full WebGL LUT + Crop + Mask + Chroma Key + AI Alpha!
    const v2Vid = v2VideoRef.current
    const v2Img = v2ImageRef.current
    const v2Ren = v2RendererRef.current
    if (st.previewMode === 'timeline' && v2Ren) {
      const ovHits = findActiveVideoOverlaysAtTime(proj.clips, curT).filter(
        (h) => !st.trackHidden[h.clip.track] && !(h.clip.track === 'V2' && st.trackMuted.V2),
      )
      const v2Hit = ovHits[0]
      if (v2Hit) {
        const v2Asset = proj.assets.find((a) => a.id === v2Hit.clip.asset_id)
        const isV2Img = v2Asset?.media_type === 'image'
        const v2MediaEl: HTMLVideoElement | HTMLImageElement | null = isV2Img ? v2Img : v2Vid
        const v2Ok = isV2Img
          ? Boolean(v2Img && v2Img.complete && v2Img.naturalWidth > 0)
          : Boolean(v2Vid && v2Vid.readyState >= 2 && v2Vid.videoWidth > 0)
        if (v2MediaEl && v2Ok) {
          const adj = !st.trackHidden['ADJ'] ? findActiveAdjustmentAtTime(proj, curT) : null
          v2Ren.renderFrame(
            v2MediaEl,
            mergeAdjustmentColor(v2Hit.clip.color, adj?.color),
            st.globalLutBypass,
            false,
            0.5,
            v2Hit.clip.mask,
            v2Hit.clip.chroma_key,
            Boolean(v2Asset?.alpha_packed),
            v2Hit.clip.transform.crop,
          )
        }
      }
    }
  }, [])

  // Permanently mounted WebGL LUT renderers for V1 and V2
  useEffect(() => {
    if (canvasRef.current) {
      rendererRef.current = new WebGLLutRenderer(canvasRef.current)
      registerPreviewCanvas(canvasRef.current)
    }
    if (v2CanvasRef.current) {
      v2RendererRef.current = new WebGLLutRenderer(v2CanvasRef.current)
    }
    return () => {
      registerPreviewCanvas(null)
      rendererRef.current?.dispose()
      rendererRef.current = null
      v2RendererRef.current?.dispose()
      v2RendererRef.current = null
    }
  }, [])

  // Load V1 LUT
  const activeLutId = activeColor.lut_id
  useEffect(() => {
    let cancelled = false
    if (!activeLutId) {
      rendererRef.current?.setLut(null, null)
      drawCurrentFrame()
      return
    }
    fetchCachedLut(activeLutId)
      .then((parsed) => {
        if (cancelled) return
        rendererRef.current?.setLut(activeLutId, parsed)
        drawCurrentFrame()
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [activeLutId, drawCurrentFrame])

  // Load V2 LUT
  const activeV2LutId = activeV2Clip?.color.lut_id ?? null
  useEffect(() => {
    let cancelled = false
    if (!activeV2LutId) {
      v2RendererRef.current?.setLut(null, null)
      return
    }
    fetchCachedLut(activeV2LutId)
      .then((parsed) => {
        if (cancelled) return
        v2RendererRef.current?.setLut(activeV2LutId, parsed)
        drawCurrentFrame()
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [activeV2LutId, drawCurrentFrame])

  const isActiveImage = activeAsset?.media_type === 'image'
  const isV2Image = activeV2Asset?.media_type === 'image'
  const imageSrc = isActiveImage
    ? resolveApiUrl(
        activeAsset?.image_url ||
          (project && activeAsset ? `/api/projects/${project.id}/assets/${activeAsset.id}/image` : null) ||
          activeAsset?.thumbnail_url,
      )
    : ''
  const v2ImageSrc = isV2Image
    ? resolveApiUrl(
        activeV2Asset?.image_url ||
          (project && activeV2Asset ? `/api/projects/${project.id}/assets/${activeV2Asset.id}/image` : null) ||
          activeV2Asset?.thumbnail_url,
      )
    : ''
  const proxySrc = isActiveImage ? '' : resolveApiUrl(activeAsset?.proxy_url)
  const v2ProxySrc = isV2Image ? '' : resolveApiUrl(activeV2Asset?.proxy_url)
  const mediaSrcReady = isActiveImage ? Boolean(imageSrc) : Boolean(proxySrc)
  const frameReady = isActiveImage ? imageReady : videoReady
  const v2MediaSrcReady = isV2Image ? Boolean(v2ImageSrc) : Boolean(v2ProxySrc)
  const vocalsSrc = resolveApiUrl(activeAsset?.vocals_url)
  const bgSrc = resolveApiUrl(activeAsset?.background_url)

  const useStems = Boolean(
    previewMode === 'timeline' &&
      activeClip &&
      !isActiveImage &&
      vocalsSrc &&
      bgSrc &&
      (activeClip.audio.mode !== 'original' || trackMuted.A1 || trackMuted.A2),
  )

  useEffect(() => {
    const img = imageRef.current
    if (!img) return
    if (!imageSrc) {
      img.removeAttribute('src')
      img.removeAttribute('data-src')
      setImageReady(false)
      return
    }
    if (img.getAttribute('data-src') !== imageSrc) {
      setImageReady(false)
      img.setAttribute('data-src', imageSrc)
      img.src = imageSrc
      if (img.complete && img.naturalWidth > 0) {
        setImageReady(true)
        drawCurrentFrame()
      }
    } else if (img.complete && img.naturalWidth > 0) {
      setImageReady(true)
      drawCurrentFrame()
    }
  }, [imageSrc, drawCurrentFrame])

  useEffect(() => {
    const v2Img = v2ImageRef.current
    if (!v2Img) return
    if (!v2ImageSrc) {
      v2Img.removeAttribute('src')
      v2Img.removeAttribute('data-src')
      setV2ImageReady(false)
      return
    }
    if (v2Img.getAttribute('data-src') !== v2ImageSrc) {
      setV2ImageReady(false)
      v2Img.setAttribute('data-src', v2ImageSrc)
      v2Img.src = v2ImageSrc
      if (v2Img.complete && v2Img.naturalWidth > 0) {
        setV2ImageReady(true)
        drawCurrentFrame()
      }
    } else if (v2Img.complete && v2Img.naturalWidth > 0) {
      setV2ImageReady(true)
      drawCurrentFrame()
    }
  }, [v2ImageSrc, drawCurrentFrame])

  useEffect(() => {
    const vid = videoRef.current
    if (!vid) return
    if (!proxySrc) {
      vid.pause()
      vid.removeAttribute('src')
      vid.removeAttribute('data-src')
      setVideoReady(false)
      return
    }
    if (vid.getAttribute('data-src') !== proxySrc) {
      setVideoReady(false)
      vid.setAttribute('data-src', proxySrc)
      vid.src = proxySrc
      vid.load()
    }
  }, [proxySrc])

  useEffect(() => {
    const v2 = v2VideoRef.current
    if (!v2) return
    if (!v2ProxySrc) {
      v2.pause()
      v2.removeAttribute('src')
      v2.removeAttribute('data-src')
      setV2Ready(false)
      return
    }
    if (v2.getAttribute('data-src') !== v2ProxySrc) {
      setV2Ready(false)
      v2.setAttribute('data-src', v2ProxySrc)
      v2.src = v2ProxySrc
      v2.load()
    }
  }, [v2ProxySrc])

  useEffect(() => {
    const va = vocalsAudioRef.current
    const ba = bgAudioRef.current
    if (va && vocalsSrc && va.getAttribute('data-src') !== vocalsSrc) {
      va.setAttribute('data-src', vocalsSrc)
      va.src = vocalsSrc
      va.load()
    }
    if (ba && bgSrc && ba.getAttribute('data-src') !== bgSrc) {
      ba.setAttribute('data-src', bgSrc)
      ba.src = bgSrc
      ba.load()
    }
  }, [vocalsSrc, bgSrc])

  // Clean up Web AudioContext on unmount
  useEffect(() => {
    return () => {
      try {
        audioFxRef.current?.ctx.close()
      } catch {
        // ignore
      }
      audioFxRef.current = null
    }
  }, [])

  // Real-time audio volumes, fades, Web Audio Gain (>100%), Pan, Denoise/Voice Enhance, and J/K/L playback rate
  useEffect(() => {
    const vid = videoRef.current
    const va = vocalsAudioRef.current
    const ba = bgAudioRef.current
    if (!vid) return

    const baseSpd =
      previewMode === 'timeline' && activeClip
        ? activeHit?.instantSpeed ?? activeClip.speed ?? 1
        : 1
    const absShuttle = Math.max(0.25, Math.min(8, Math.abs(shuttleSpeed || 1)))
    const effRate = Math.min(8, Math.max(0.25, baseSpd * absShuttle))
    try {
      vid.playbackRate = effRate
      if (va) va.playbackRate = effRate
      if (ba) ba.playbackRate = effRate
      if (v2VideoRef.current && activeV2Clip) {
        const v2Spd = activeV2Hit?.instantSpeed ?? activeV2Clip.speed ?? 1
        v2VideoRef.current.playbackRate = Math.min(8, Math.max(0.25, v2Spd * absShuttle))
      }
    } catch {
      // ignore
    }

    const masterVol = project?.master_volume ?? 1.0
    const v1TrackVol = project?.track_volumes?.['V1_AUDIO'] ?? 1.0
    const v1TrackPan = project?.track_pans?.['V1_AUDIO'] ?? 0.0

    // Lazily mount Web Audio graph once playback starts (or if gain/pan/denoise/enhance needed) for >100% gain + real stereo VU meter
    const denoiseOn = previewMode === 'timeline' && Boolean(activeClip) && !audioAbBypass && Boolean(activeClip?.audio.denoise_enabled)
    const denoiseStr = activeClip?.audio.denoise_strength ?? 0.6
    const enhanceOn = previewMode === 'timeline' && Boolean(activeClip) && !audioAbBypass && Boolean(activeClip?.audio.voice_enhance)
    const needFx =
      isPlaying ||
      denoiseOn ||
      enhanceOn ||
      Math.abs(v1TrackPan) > 0.01 ||
      v1TrackVol > 1.0 ||
      masterVol !== 1.0 ||
      (activeClip?.audio.vocals_volume ?? 1) > 1.0

    if (needFx && !audioFxRef.current && typeof AudioContext !== 'undefined') {
      try {
        const ctx = new AudioContext()
        const hp = ctx.createBiquadFilter()
        hp.type = 'highpass'
        hp.frequency.value = 20
        const lp = ctx.createBiquadFilter()
        lp.type = 'lowpass'
        lp.frequency.value = 20000
        const lowEq = ctx.createBiquadFilter()
        lowEq.type = 'peaking'
        lowEq.frequency.value = 180
        lowEq.Q.value = 1.2
        lowEq.gain.value = 0
        const highEq = ctx.createBiquadFilter()
        highEq.type = 'peaking'
        highEq.frequency.value = 3200
        highEq.Q.value = 1.4
        highEq.gain.value = 0
        const comp = ctx.createDynamicsCompressor()
        comp.threshold.value = -2
        comp.ratio.value = 1
        const v1Gain = ctx.createGain()
        const v1Pan = ctx.createStereoPanner()
        const bgGain = ctx.createGain()
        const masterGain = ctx.createGain()
        const splitter = ctx.createChannelSplitter(2)
        const analyserL = ctx.createAnalyser()
        const analyserR = ctx.createAnalyser()
        analyserL.fftSize = 256
        analyserR.fftSize = 256

        const srcVid = ctx.createMediaElementSource(vid)
        srcVid.connect(hp)
        if (va) {
          const srcVoc = ctx.createMediaElementSource(va)
          srcVoc.connect(hp)
        }
        hp.connect(lp)
        lp.connect(lowEq)
        lowEq.connect(highEq)
        highEq.connect(comp)
        comp.connect(v1Gain)
        v1Gain.connect(v1Pan)
        v1Pan.connect(masterGain)

        if (ba) {
          const srcBg = ctx.createMediaElementSource(ba)
          srcBg.connect(bgGain)
          bgGain.connect(v1Pan)
        }

        masterGain.connect(ctx.destination)
        masterGain.connect(splitter)
        splitter.connect(analyserL, 0)
        splitter.connect(analyserR, 1)

        audioFxRef.current = {
          ctx,
          hp,
          lp,
          lowEq,
          highEq,
          comp,
          v1Gain,
          v1Pan,
          bgGain,
          masterGain,
          analyserL,
          analyserR,
          bufL: new Uint8Array(analyserL.fftSize),
          bufR: new Uint8Array(analyserR.fftSize),
        }
      } catch {
        // ignore if already bound or blocked
      }
    }

    const fx = audioFxRef.current
    if (fx) {
      if (isPlaying && fx.ctx.state === 'suspended') {
        fx.ctx.resume().catch(() => {})
      }
      fx.hp.frequency.value = denoiseOn ? 85 + denoiseStr * 45 : 20
      fx.lp.frequency.value = denoiseOn ? Math.max(6500, 14000 - denoiseStr * 5500) : 20000
      fx.lowEq.gain.value = enhanceOn ? 2.5 : 0
      fx.highEq.gain.value = enhanceOn ? 3.2 : 0
      fx.comp.threshold.value = enhanceOn ? -18 : -1
      fx.comp.ratio.value = enhanceOn ? 3.5 : 1
      fx.masterGain.gain.value = Math.max(0, Math.min(2, masterVol))
    }

    if (shuttleSpeed < 0) {
      vid.muted = true
      if (va) va.volume = 0
      if (ba) ba.volume = 0
      if (fx) {
        fx.v1Gain.gain.value = 0
        fx.bgGain.gain.value = 0
      }
      return
    }

    if (previewMode === 'source' || !activeClip) {
      vid.muted = false
      vid.volume = 1
      if (va) va.volume = 0
      if (ba) ba.volume = 0
      if (fx) {
        fx.v1Gain.gain.value = 1
        fx.v1Pan.pan.value = 0
        fx.bgGain.gain.value = 0
      }
      return
    }

    // Apply clip fade_in / fade_out envelope live in preview!
    let env = 1.0
    if (activeHit) {
      const cDur = Math.max(0.05, clipDuration(activeClip))
      if (activeClip.audio.fade_in > 0.01 && activeHit.clipLocalTime < activeClip.audio.fade_in) {
        env = Math.min(env, activeHit.clipLocalTime / activeClip.audio.fade_in)
      }
      if (activeClip.audio.fade_out > 0.01 && cDur - activeHit.clipLocalTime < activeClip.audio.fade_out) {
        env = Math.min(env, Math.max(0, (cDur - activeHit.clipLocalTime) / activeClip.audio.fade_out))
      }
    }

    const muteSpeed = activeClip.audio.mute_on_speedup && baseSpd >= 1.5
    const anySolo = Object.values(trackSolo).some(Boolean)
    const v1MutedByTrack =
      Boolean(trackHidden['V1_AUDIO']) ||
      Boolean(trackMuted['V1_AUDIO']) ||
      (anySolo && !trackSolo['V1_AUDIO'])

    if (muteSpeed || v1MutedByTrack) {
      vid.muted = true
      if (va) va.volume = 0
      if (ba) ba.volume = 0
      if (fx) {
        fx.v1Gain.gain.value = 0
        fx.bgGain.gain.value = 0
      }
    } else if (useStems && va && ba) {
      vid.muted = true
      let vVol = activeClip.audio.vocals_volume
      let bVol = activeClip.audio.background_volume
      if (activeClip.audio.mode === 'vocals_only') bVol = 0
      if (activeClip.audio.mode === 'background_only') vVol = 0
      if (trackMuted.A1) vVol = 0
      if (trackMuted.A2) bVol = 0
      const vGainVal = Math.max(0, Math.min(2.5, vVol * env * v1TrackVol))
      const bGainVal = Math.max(0, Math.min(2.5, bVol * env * v1TrackVol))
      if (fx) {
        va.volume = 1
        ba.volume = 1
        fx.v1Gain.gain.value = vGainVal
        fx.bgGain.gain.value = bGainVal
        fx.v1Pan.pan.value = Math.max(-1, Math.min(1, v1TrackPan))
      } else {
        va.volume = Math.min(1, vGainVal * masterVol)
        ba.volume = Math.min(1, bGainVal * masterVol)
      }
    } else {
      vid.muted = false
      const gainVal = Math.max(0, Math.min(2.5, activeClip.audio.vocals_volume * env * v1TrackVol))
      if (fx) {
        vid.volume = 1
        fx.v1Gain.gain.value = gainVal
        fx.bgGain.gain.value = 0
        fx.v1Pan.pan.value = Math.max(-1, Math.min(1, v1TrackPan))
      } else {
        vid.volume = Math.min(1, gainVal * masterVol)
      }
      if (va) va.volume = 0
      if (ba) ba.volume = 0
    }

    // V2 Overlay Embedded Audio Playback (overlay_audio_enabled)
    const v2El = v2VideoRef.current
    if (v2El) {
      const wantV2Audio =
        previewMode === 'timeline' &&
        Boolean(activeV2Clip) &&
        Boolean(activeV2Asset?.has_audio) &&
        (activeV2Clip?.overlay_audio_enabled ?? true) &&
        (activeV2Clip?.audio.vocals_volume ?? 1) > 0.01 &&
        !trackHidden[activeV2Clip?.track || 'V2'] &&
        !(anySolo && !trackSolo[activeV2Clip?.track || 'V2']) &&
        shuttleSpeed > 0
      v2El.muted = !wantV2Audio
      if (wantV2Audio && activeV2Clip) {
        v2El.volume = Math.max(0, Math.min(1, activeV2Clip.audio.vocals_volume * masterVol))
      }
    }
  }, [
    previewMode,
    activeClip,
    activeHit,
    activeV2Clip,
    activeV2Hit,
    activeV2Asset,
    shuttleSpeed,
    useStems,
    trackMuted,
    trackHidden,
    trackSolo,
    project?.master_volume,
    project?.track_volumes,
    project?.track_pans,
    playhead,
    audioAbBypass,
    isPlaying,
  ])

  const targetSourceTime =
    previewMode === 'source' ? sourcePlayhead : activeHit ? activeHit.sourceTime : 0

  // Sync V1, V2, and dual stem audio seeking
  useEffect(() => {
    const vid = videoRef.current
    const v2 = v2VideoRef.current
    const va = vocalsAudioRef.current
    const ba = bgAudioRef.current
    if (!vid || !activeAsset) return

    const forceSeek = !isPlaying || shuttleSpeed < 0 || barDrag !== null
    if (!isActiveImage && vid.readyState >= 1 && (forceSeek || Math.abs(vid.currentTime - targetSourceTime) > 0.28)) {
      try {
        vid.currentTime = targetSourceTime
      } catch {
        // ignore
      }
    }
    if (v2 && activeV2Hit && !isV2Image && v2.readyState >= 1) {
      if (forceSeek || Math.abs(v2.currentTime - activeV2Hit.sourceTime) > 0.28) {
        try {
          v2.currentTime = activeV2Hit.sourceTime
        } catch {
          // ignore
        }
      }
    }
    if (useStems && va && ba && shuttleSpeed > 0) {
      if (va.readyState >= 1 && (!isPlaying || Math.abs(va.currentTime - targetSourceTime) > 0.25)) {
        try {
          va.currentTime = targetSourceTime
          ba.currentTime = targetSourceTime
        } catch {
          // ignore
        }
      }
    }
    drawCurrentFrame()
  }, [
    activeAsset?.id,
    activeHit?.clip.id,
    activeV2Hit?.clip.id,
    activeV2Hit?.sourceTime,
    targetSourceTime,
    isPlaying,
    shuttleSpeed,
    barDrag,
    useStems,
    playhead,
    videoReady,
    imageReady,
    v2Ready,
    v2ImageReady,
    isActiveImage,
    isV2Image,
    drawCurrentFrame,
  ])

  // Play / Pause HTML media elements
  useEffect(() => {
    const vid = videoRef.current
    const v2 = v2VideoRef.current
    const va = vocalsAudioRef.current
    const ba = bgAudioRef.current

    if (isPlaying && shuttleSpeed > 0 && activeAsset) {
      if (!isActiveImage) vid?.play().catch(() => {})
      else vid?.pause()
      if (activeV2Hit && v2ProxySrc && !isV2Image) v2?.play().catch(() => {})
      else v2?.pause()
      if (useStems) {
        va?.play().catch(() => {})
        ba?.play().catch(() => {})
      } else {
        va?.pause()
        ba?.pause()
      }
    } else {
      vid?.pause()
      v2?.pause()
      va?.pause()
      ba?.pause()
    }
  }, [
    isPlaying,
    shuttleSpeed,
    activeAsset?.id,
    activeHit?.clip.id,
    activeV2Hit?.clip.id,
    v2ProxySrc,
    useStems,
    videoReady,
    isActiveImage,
    isV2Image,
  ])

  // On-demand WebGL redraw when PAUSED (0% idle GPU usage!)
  useEffect(() => {
    if (!isPlaying) {
      drawCurrentFrame()
    }
  }, [
    isPlaying,
    project,
    effectiveTime,
    previewMode,
    sourcePreviewAssetId,
    sourcePlayhead,
    globalLutBypass,
    splitCompare,
    splitPos,
    trackHidden,
    trackMuted,
    videoReady,
    imageReady,
    v2Ready,
    v2ImageReady,
    drawCurrentFrame,
  ])

  // Playback-only RAF loop (playhead advance + live WebGL draw + real Web Audio Stereo VU Meter!)
  useEffect(() => {
    if (!isPlaying) {
      setVuLevel({ l: 0, r: 0 })
      return
    }
    let rafId = 0
    let lastTs = performance.now()
    let vuTick = 0

    const computeRms = (analyser: AnalyserNode, buf: Uint8Array<ArrayBuffer>) => {
      analyser.getByteTimeDomainData(buf)
      let sum = 0
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i] - 128) / 128
        sum += v * v
      }
      return Math.min(1, Math.sqrt(sum / buf.length) * 2.6)
    }

    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - lastTs) / 1000)
      lastTs = now

      const st = useEditorStore.getState()
      const proj = st.project

      if (st.isPlaying && proj) {
        const rate = st.shuttleSpeed || 1
        if (st.previewMode === 'source') {
          const nextS = st.sourcePlayhead + dt * rate
          if (rate > 0 && nextS >= st.sourceOut) {
            st.setSourcePlayhead(st.sourceOut)
            st.setIsPlaying(false)
          } else if (rate < 0 && nextS <= st.sourceIn) {
            st.setSourcePlayhead(st.sourceIn)
            st.setIsPlaying(false)
          } else {
            st.setSourcePlayhead(nextS)
          }
        } else {
          const dur = getTimelineDuration(proj.clips, proj)
          const nextT = st.playhead + dt * rate
          if (rate > 0 && nextT >= dur) {
            st.setPlayhead(dur)
            st.setIsPlaying(false)
          } else if (rate < 0 && nextT <= 0) {
            st.setPlayhead(0)
            st.setIsPlaying(false)
          } else {
            st.setPlayhead(nextT)
          }
        }
      }

      drawCurrentFrame()

      // Sample real Web Audio stereo AnalyserNode ~15fps while playing
      vuTick++
      if (vuTick % 4 === 0) {
        const fx = audioFxRef.current
        if (fx && st.shuttleSpeed > 0) {
          const l = computeRms(fx.analyserL, fx.bufL)
          const r = computeRms(fx.analyserR, fx.bufR)
          setVuLevel({ l, r })
        } else {
          setVuLevel({ l: 0, r: 0 })
        }
      }

      rafId = requestAnimationFrame(tick)
    }

    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [isPlaying, drawCurrentFrame])

  // Direct On-Canvas Move, 4-Corner Scale & Rotation Handle
  useEffect(() => {
    if (!canvasDrag) return
    const onMove = (e: MouseEvent) => {
      const rect = stageRef.current?.getBoundingClientRect()
      if (!rect) return
      const dx = e.clientX - canvasDrag.startX
      const dy = e.clientY - canvasDrag.startY

      if (canvasDrag.mode === 'move') {
        let nx = canvasDrag.origPosX + (dx / Math.max(1, rect.width)) * 2
        let ny = canvasDrag.origPosY + (dy / Math.max(1, rect.height)) * 2
        const snapX = Math.abs(nx) < 0.04
        const snapY = Math.abs(ny) < 0.04
        if (snapX) nx = 0
        if (snapY) ny = 0
        setSnapGuide({ x: snapX, y: snapY })
        updateClipTransform(
          canvasDrag.clipId,
          {
            pos_x: Math.round(Math.max(-1, Math.min(1, nx)) * 1000) / 1000,
            pos_y: Math.round(Math.max(-1, Math.min(1, ny)) * 1000) / 1000,
          },
          true,
        )
      } else if (canvasDrag.mode === 'rotate') {
        const cx = canvasDrag.centerX ?? rect.left + rect.width / 2
        const cy = canvasDrag.centerY ?? rect.top + rect.height / 2
        const curAng = (Math.atan2(e.clientY - cy, e.clientX - cx) * 180) / Math.PI
        let nextRot = canvasDrag.origRotation + (curAng - (canvasDrag.startAngle ?? 0))
        // Normalize to [-180, 180] and snap near cardinal angles
        while (nextRot > 180) nextRot -= 360
        while (nextRot < -180) nextRot += 360
        for (const snapDeg of [-180, -90, 0, 90, 180]) {
          if (Math.abs(nextRot - snapDeg) < 3.5) {
            nextRot = snapDeg
            break
          }
        }
        updateClipTransform(canvasDrag.clipId, { rotation: Math.round(nextRot * 10) / 10 }, true)
      } else {
        const delta = (dx + dy) / Math.max(120, rect.width * 0.7)
        const ns = Math.max(0.2, Math.min(3.0, canvasDrag.origScale + delta))
        updateClipTransform(canvasDrag.clipId, { scale: Math.round(ns * 100) / 100 }, true)
      }
    }
    const onUp = () => {
      setCanvasDrag(null)
      setSnapGuide({ x: false, y: false })
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [canvasDrag, updateClipTransform])

  // Direct On-Canvas Drag / Scale / Rotate for Text Overlays & Stickers
  useEffect(() => {
    if (!itemDrag) return
    const onMove = (e: MouseEvent) => {
      const rect = stageRef.current?.getBoundingClientRect()
      if (!rect) return
      const dx = e.clientX - itemDrag.startX
      const dy = e.clientY - itemDrag.startY
      if (itemDrag.mode === 'move') {
        let nx = Math.max(0.02, Math.min(0.98, itemDrag.origX + dx / Math.max(1, rect.width)))
        let ny = Math.max(0.02, Math.min(0.98, itemDrag.origY + dy / Math.max(1, rect.height)))
        const snapX = Math.abs(nx - 0.5) < 0.025
        const snapY = Math.abs(ny - 0.5) < 0.025
        if (snapX) nx = 0.5
        if (snapY) ny = 0.5
        setSnapGuide({ x: snapX, y: snapY })
        if (itemDrag.kind === 'sticker') {
          updateStickerClip(itemDrag.id, { pos_x: Math.round(nx * 1000) / 1000, pos_y: Math.round(ny * 1000) / 1000 }, true)
        } else {
          updateTextOverlay(itemDrag.id, { pos_x: Math.round(nx * 1000) / 1000, pos_y: Math.round(ny * 1000) / 1000 }, true)
        }
      } else if (itemDrag.mode === 'scale') {
        const delta = (dx + dy) / Math.max(100, rect.width * 0.45)
        const ns = Math.round(Math.max(0.3, Math.min(3.5, itemDrag.origScale + delta)) * 100) / 100
        if (itemDrag.kind === 'sticker') updateStickerClip(itemDrag.id, { scale: ns }, true)
        else updateTextOverlay(itemDrag.id, { scale: ns }, true)
      } else {
        const rot = Math.round((itemDrag.origRot + dx * 0.8) * 10) / 10
        if (itemDrag.kind === 'sticker') updateStickerClip(itemDrag.id, { rotation: rot }, true)
        else updateTextOverlay(itemDrag.id, { rotation: rot }, true)
      }
    }
    const onUp = () => {
      setItemDrag(null)
      setSnapGuide({ x: false, y: false })
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [itemDrag, updateStickerClip, updateTextOverlay])

  // Preview Filmstrip Range Trimmer Bar drag logic
  useEffect(() => {
    if (!barDrag) return
    const onMove = (e: MouseEvent) => {
      const el = trimBarRef.current
      if (!el || !activeAsset || activeAsset.duration <= 0) return
      const rect = el.getBoundingClientRect()
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)))
      const srcSec = ratio * activeAsset.duration
      const st = useEditorStore.getState()

      if (st.previewMode === 'source') {
        if (barDrag === 'in') {
          st.setSourceIn(srcSec)
          st.setSourcePlayhead(srcSec)
        } else if (barDrag === 'out') {
          st.setSourceOut(srcSec)
          st.setSourcePlayhead(srcSec)
        } else {
          st.setSourcePlayhead(srcSec)
        }
      } else if (activeClip) {
        const curClip = st.project?.clips.find((c) => c.id === activeClip.id)
        if (!curClip) return
        if (barDrag === 'in') {
          const nextStart = Math.max(0, Math.min(srcSec, curClip.source_end - 0.1))
          st.trimClip(curClip.id, nextStart, curClip.source_end, true)
          st.setPlayhead(curClip.timeline_start)
        } else if (barDrag === 'out') {
          const nextEnd = Math.min(activeAsset.duration, Math.max(srcSec, curClip.source_start + 0.1))
          st.trimClip(curClip.id, curClip.source_start, nextEnd, true)
          const newDur = (nextEnd - curClip.source_start) / Math.max(curClip.speed, 0.05)
          st.setPlayhead(curClip.timeline_start + Math.max(0, newDur - 0.02))
        } else {
          const clampedSrc = Math.max(curClip.source_start, Math.min(curClip.source_end, srcSec))
          const tlT = curClip.timeline_start + (clampedSrc - curClip.source_start) / Math.max(curClip.speed, 0.05)
          st.setPlayhead(tlT)
        }
      }
    }
    const onUp = () => setBarDrag(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [barDrag, activeAsset, activeClip])

  const handleStagePointer = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingSplit || !stageRef.current) return
    const rect = stageRef.current.getBoundingClientRect()
    setSplitPos((e.clientX - rect.left) / Math.max(1, rect.width))
  }

  // Decide which visible clip is interactively controlled on canvas (prefer V2 if selected & visible!)
  const interactiveClip =
    previewMode === 'timeline'
      ? activeV2Clip && selectedClipId === activeV2Clip.id
        ? activeV2Clip
        : activeClip && selectedClipId === activeClip.id
          ? activeClip
          : activeV2Clip ?? activeClip
      : null

  const startCanvasMove = (e: React.MouseEvent, clip = interactiveClip) => {
    if (!clip || draggingSplit || splitCompare) return
    e.stopPropagation()
    selectClip(clip.id)
    pushUndoSnapshot()
    setCanvasDrag({
      clipId: clip.id,
      mode: 'move',
      startX: e.clientX,
      startY: e.clientY,
      origPosX: clip.transform.pos_x,
      origPosY: clip.transform.pos_y,
      origScale: clip.transform.scale,
      origRotation: clip.transform.rotation || 0,
    })
  }

  const startCanvasScale = (e: React.MouseEvent, clip = interactiveClip) => {
    if (!clip) return
    e.stopPropagation()
    selectClip(clip.id)
    pushUndoSnapshot()
    setCanvasDrag({
      clipId: clip.id,
      mode: 'scale',
      startX: e.clientX,
      startY: e.clientY,
      origPosX: clip.transform.pos_x,
      origPosY: clip.transform.pos_y,
      origScale: clip.transform.scale,
      origRotation: clip.transform.rotation || 0,
    })
  }

  const startCanvasRotate = (e: React.MouseEvent, clip = interactiveClip) => {
    if (!clip || !stageRef.current) return
    e.stopPropagation()
    selectClip(clip.id)
    pushUndoSnapshot()
    const rect = stageRef.current.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const startAngle = (Math.atan2(e.clientY - cy, e.clientX - cx) * 180) / Math.PI
    setCanvasDrag({
      clipId: clip.id,
      mode: 'rotate',
      startX: e.clientX,
      startY: e.clientY,
      origPosX: clip.transform.pos_x,
      origPosY: clip.transform.pos_y,
      origScale: clip.transform.scale,
      origRotation: clip.transform.rotation || 0,
      centerX: cx,
      centerY: cy,
      startAngle,
    })
  }

  const aspectCls =
    project?.aspect_ratio === '9:16'
      ? 'aspect-[9/16] h-full max-h-full'
      : project?.aspect_ratio === '4:3'
        ? 'aspect-[4/3] max-h-full max-w-full'
        : 'aspect-video w-full max-w-full max-h-full'

  const audioModeBadge =
    activeClip?.audio.mode === 'vocals_only'
      ? { text: '仅保留人声', cls: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40' }
      : activeClip?.audio.mode === 'background_only'
        ? { text: '仅保留背景', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40' }
        : activeClip?.audio.mode === 'custom'
          ? {
              text: `人声${Math.round(activeClip.audio.vocals_volume * 100)}% · 背景${Math.round(activeClip.audio.background_volume * 100)}%`,
              cls: 'bg-violet-500/20 text-violet-300 border-violet-500/40',
            }
          : { text: '原声', cls: 'bg-zinc-800 text-zinc-300 border-zinc-700' }

  const assetDur = Math.max(0.1, activeAsset?.duration || 1)
  const rangeStart = previewMode === 'source' ? sourceIn : activeClip?.source_start ?? 0
  const rangeEnd = previewMode === 'source' ? sourceOut : activeClip?.source_end ?? assetDur
  const startPct = Math.max(0, Math.min(100, (rangeStart / assetDur) * 100))
  const endPct = Math.max(startPct, Math.min(100, (rangeEnd / assetDur) * 100))
  const curPct = Math.max(0, Math.min(100, (targetSourceTime / assetDur) * 100))

  // Evaluate live keyframed transforms + In/Out Animations for V1 and V2
  const v1Eff = activeClip && activeHit ? evaluateClipTransform(activeClip, activeHit.clipLocalTime) : null
  const v1Anim = activeClip && activeHit ? evaluateClipAnimation(activeClip.animation, activeHit.clipLocalTime, clipDuration(activeClip)) : { opacity: 1, scale: 1, txPct: 0, tyPct: 0, blurPx: 0 }
  const shakeEf = activeEffects.find((e) => e.effect_type === 'shake')
  const shakeDx = shakeEf ? Math.sin(effectiveTime * 28) * 1.4 * shakeEf.intensity : 0
  const shakeDy = shakeEf ? Math.cos(effectiveTime * 23) * 1.4 * shakeEf.intensity : 0

  const v1ScaleTotal = (v1Eff?.scale ?? 1) * v1Anim.scale * transitionVisual.scaleMul * (shakeEf ? 1.05 : 1)
  const v1FlipX = (v1Eff?.flip_horizontal ? -1 : 1) * v1ScaleTotal
  const v1ScaleY = v1ScaleTotal
  const v1Tx = (v1Eff?.pos_x ?? 0) * 50 + v1Anim.txPct + transitionVisual.txPct + shakeDx
  const v1Ty = (v1Eff?.pos_y ?? 0) * 50 + v1Anim.tyPct + shakeDy
  const v1Rot = v1Eff?.rotation ?? 0
  const v1Op = (v1Eff?.opacity ?? 1) * transitionVisual.opacity * v1Anim.opacity
  const v1ClipPath = transitionVisual.clipPath

  const v2Eff = activeV2Clip && activeV2Hit ? evaluateClipTransform(activeV2Clip, activeV2Hit.clipLocalTime) : null
  const v2Anim = activeV2Clip && activeV2Hit ? evaluateClipAnimation(activeV2Clip.animation, activeV2Hit.clipLocalTime, clipDuration(activeV2Clip)) : { opacity: 1, scale: 1, txPct: 0, tyPct: 0, blurPx: 0 }
  const v2ScaleTotal = (v2Eff?.scale ?? 0.52) * v2Anim.scale
  const v2FlipX = (v2Eff?.flip_horizontal ? -1 : 1) * v2ScaleTotal
  const v2ScaleY = v2ScaleTotal
  const v2Tx = (v2Eff?.pos_x ?? 0) * 50 + v2Anim.txPct
  const v2Ty = (v2Eff?.pos_y ?? 0) * 50 + v2Anim.tyPct
  const v2Rot = v2Eff?.rotation ?? 0
  const v2Op = (v2Eff?.opacity ?? 1) * v2Anim.opacity
  const v2Blend = (activeV2Clip?.transform.blend_mode || 'normal') as React.CSSProperties['mixBlendMode']

  const isTransformModified =
    interactiveClip &&
    (Math.abs(interactiveClip.transform.pos_x) > 0.01 ||
      Math.abs(interactiveClip.transform.pos_y) > 0.01 ||
      Math.abs(interactiveClip.transform.rotation || 0) > 0.5 ||
      Math.abs(interactiveClip.transform.scale - (interactiveClip.track !== 'V1' ? 0.52 : 1)) > 0.02)

  return (
    <section
      className={`${
        previewFullscreen
          ? 'fixed inset-0 z-50 bg-[#0A0B0D]'
          : 'flex-1 min-w-0 h-full bg-[#0D0E10]'
      } flex flex-col select-none`}
    >
      {/* Monitor Top Bar */}
      <div className="h-9 px-3 border-b border-[#1E2026] flex items-center justify-between text-[11px] shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex items-center bg-[#181A20] p-0.5 rounded border border-[#282C35]">
            <button
              onClick={() => setPreviewMode('timeline')}
              className={`px-2 py-0.5 rounded text-[11px] font-medium transition ${
                previewMode === 'timeline'
                  ? 'bg-[#282C36] text-[#00D4DA]'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              时间轴预览
            </button>
            <button
              onClick={() => setPreviewMode('source')}
              className={`px-2 py-0.5 rounded text-[11px] font-medium transition flex items-center gap-1 ${
                previewMode === 'source'
                  ? 'bg-amber-500/20 text-amber-300'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Film className="w-3 h-3" />
              <span>素材预剪</span>
            </button>
          </div>

          {previewMode === 'timeline' && activeClip && (
            <span className={`px-1.5 py-0.5 rounded border text-[10px] ${audioModeBadge.cls}`}>
              {audioModeBadge.text}
            </span>
          )}

          {activeColor.lut_id && activeColor.lut_enabled && !globalLutBypass && (
            <span className="hidden md:inline-block px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-[10px] truncate max-w-[140px]">
              LUT: {activeColor.lut_id.replace('.cube', '').replace('Builtin_', '')}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {isTransformModified && interactiveClip && (
            <button
              onClick={() =>
                updateClipTransform(interactiveClip.id, {
                  pos_x: 0,
                  pos_y: 0,
                  rotation: 0,
                  scale: interactiveClip.track !== 'V1' ? 0.52 : 1,
                })
              }
              className="flex items-center gap-1 px-1.5 py-1 rounded bg-[#1A1C21] border border-[#2A2D35] text-zinc-400 hover:text-white text-[10px]"
              title="重置画布位置与缩放"
            >
              <RotateCcw className="w-3 h-3" />
              <span>复位</span>
            </button>
          )}

          {previewMode === 'timeline' && interactiveClip && (
            <button
              onClick={() => openCropModal(interactiveClip.id)}
              className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] border transition ${
                isActiveImage ||
                (interactiveClip.transform.crop &&
                  (interactiveClip.transform.crop.top > 0.001 ||
                    interactiveClip.transform.crop.bottom > 0.001 ||
                    interactiveClip.transform.crop.left > 0.001 ||
                    interactiveClip.transform.crop.right > 0.001))
                  ? 'bg-[#00D4DA]/20 border-[#00D4DA]/60 text-[#00D4DA] hover:bg-[#00D4DA]/30 font-medium'
                  : 'bg-[#1A1C21] border-[#2A2D35] text-zinc-300 hover:text-[#00D4DA] hover:border-[#00D4DA]/50'
              }`}
              title="打开可视化裁剪框（支持 4:3 → 16:9 / 9:16 / 1:1 / 自由框选与水平拉直）"
            >
              <Crop className="w-3 h-3" />
              <span>裁剪</span>
            </button>
          )}

          <button
            onClick={() => {
              drawCurrentFrame()
              const c = canvasRef.current
              if (!c || !activeAsset) {
                showToast('请先在预览器加载视频画面再制作封面', 'info')
                return
              }
              try {
                // Full-stage composite capture (aspect ratio + V1 transform + V2 + cinema bars)
                const ar = project?.aspect_ratio || '16:9'
                const outW = ar === '9:16' ? 1080 : ar === '4:3' ? 1440 : 1920
                const outH = ar === '9:16' ? 1920 : 1080
                const comp = document.createElement('canvas')
                comp.width = outW
                comp.height = outH
                const ctx = comp.getContext('2d')
                if (!ctx) {
                  openCoverMaker(c.toDataURL('image/png'))
                  return
                }
                ctx.fillStyle = '#000000'
                ctx.fillRect(0, 0, outW, outH)

                const drawLayer = (
                  srcCanvas: HTMLCanvasElement,
                  fitMode: string,
                  txPct: number,
                  tyPct: number,
                  sx: number,
                  sy: number,
                  rotDeg: number,
                  op: number,
                ) => {
                  const sw = srcCanvas.width || outW
                  const sh = srcCanvas.height || outH
                  const scaleFit =
                    fitMode === 'cover'
                      ? Math.max(outW / sw, outH / sh)
                      : Math.min(outW / sw, outH / sh)
                  const dw = sw * scaleFit
                  const dh = sh * scaleFit
                  ctx.save()
                  ctx.globalAlpha = Math.max(0, Math.min(1, op))
                  ctx.translate(outW / 2 + (txPct / 100) * outW, outH / 2 + (tyPct / 100) * outH)
                  ctx.rotate((rotDeg * Math.PI) / 180)
                  ctx.scale(sx, sy)
                  ctx.drawImage(srcCanvas, -dw / 2, -dh / 2, dw, dh)
                  ctx.restore()
                }

                if (activeClip?.transform.fit_mode === 'blur_bg') {
                  ctx.save()
                  ctx.filter = 'blur(26px) brightness(0.75)'
                  drawLayer(c, 'cover', 0, 0, 1.08, 1.08, 0, 1)
                  ctx.restore()
                }
                drawLayer(c, activeClip?.transform.fit_mode || 'contain', v1Tx, v1Ty, v1FlipX, v1ScaleY, v1Rot, v1Op)

                const v2c = v2CanvasRef.current
                if (activeV2Clip && v2c && v2c.width > 0 && v2c.height > 0) {
                  drawLayer(v2c, 'contain', v2Tx, v2Ty, v2FlipX, v2ScaleY, v2Rot, v2Op)
                }

                for (const ef of activeEffects) {
                  if (ef.effect_type === 'cinema_bars') {
                    const barH = Math.round((Math.max(4, Math.min(18, ef.intensity * 13)) / 100) * outH)
                    ctx.fillStyle = '#000000'
                    ctx.fillRect(0, 0, outW, barH)
                    ctx.fillRect(0, outH - barH, outW, barH)
                  }
                }
                openCoverMaker(comp.toDataURL('image/png'))
              } catch (e) {
                showToast(`截取当前帧失败: ${String(e)}`, 'error')
              }
            }}
            className="flex items-center gap-1 px-2 py-1 rounded text-[11px] border bg-[#1A1C21] border-[#2A2D35] text-zinc-300 hover:text-[#00D4DA] hover:border-[#00D4DA]/50 transition"
            title="截取当前全画面合成帧制作 Vlog 高清封面图"
          >
            <Camera className="w-3 h-3" />
            <span>做封面</span>
          </button>

          <button
            onClick={() => setGlobalLutBypass(!globalLutBypass)}
            className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] border transition ${
              globalLutBypass
                ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                : 'bg-[#1A1C21] border-[#2A2D35] text-zinc-300 hover:text-white'
            }`}
          >
            {globalLutBypass ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3 text-[#00D4DA]" />}
            <span>{globalLutBypass ? '原灰片' : 'LUT 已开'}</span>
          </button>

          <button
            onClick={() => setSplitCompare(!splitCompare)}
            className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] border transition ${
              splitCompare
                ? 'bg-[#00D4DA]/20 border-[#00D4DA] text-[#00D4DA]'
                : 'bg-[#1A1C21] border-[#2A2D35] text-zinc-300 hover:text-white'
            }`}
          >
            <Columns2 className="w-3 h-3" />
            <span>分屏对比</span>
          </button>

          <button
            onClick={() => setPreviewFullscreen(!previewFullscreen)}
            className="p-1 rounded bg-[#1A1C21] border border-[#2A2D35] text-zinc-300 hover:text-white transition"
            title="切换预览全屏 (~)"
          >
            {previewFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* Main Stage + Broadcast Stereo VU Meter */}
      <div className="flex-1 min-h-0 p-2.5 flex items-center justify-center gap-2 overflow-hidden">
        <div
          ref={stageRef}
          onPointerMove={handleStagePointer}
          onPointerUp={() => setDraggingSplit(false)}
          onPointerLeave={() => setDraggingSplit(false)}
          onDoubleClick={() => {
            if (interactiveClip) {
              updateClipTransform(interactiveClip.id, {
                pos_x: 0,
                pos_y: 0,
                scale: interactiveClip.track === 'V2' ? 0.42 : 1,
              })
            }
          }}
          className={`relative bg-black rounded-md overflow-hidden shadow-2xl ring-1 ring-[#262930] flex items-center justify-center ${aspectCls}`}
        >
          {/* Off-screen Media Elements */}
          <video
            ref={videoRef}
            playsInline
            preload="auto"
            crossOrigin="anonymous"
            onLoadedMetadata={() => {
              const vid = videoRef.current
              if (vid) {
                try {
                  vid.currentTime = targetSourceTime
                } catch {
                  // ignore
                }
              }
            }}
            onLoadedData={() => {
              setVideoReady(true)
              drawCurrentFrame()
            }}
            onSeeked={() => drawCurrentFrame()}
            onCanPlay={() => {
              setVideoReady(true)
              drawCurrentFrame()
            }}
            className="fixed -left-[9999px] top-0 w-px h-px opacity-0 pointer-events-none"
          />
          <video
            ref={v2VideoRef}
            playsInline
            preload="auto"
            crossOrigin="anonymous"
            onLoadedData={() => {
              setV2Ready(true)
              drawCurrentFrame()
            }}
            onSeeked={() => drawCurrentFrame()}
            className="fixed -left-[9999px] top-0 w-px h-px opacity-0 pointer-events-none"
          />
          <img
            ref={imageRef}
            alt=""
            crossOrigin="anonymous"
            onLoad={() => {
              setImageReady(true)
              drawCurrentFrame()
            }}
            onError={() => setImageReady(false)}
            className="fixed -left-[9999px] top-0 w-px h-px opacity-0 pointer-events-none"
          />
          <img
            ref={v2ImageRef}
            alt=""
            crossOrigin="anonymous"
            onLoad={() => {
              setV2ImageReady(true)
              drawCurrentFrame()
            }}
            onError={() => setV2ImageReady(false)}
            className="fixed -left-[9999px] top-0 w-px h-px opacity-0 pointer-events-none"
          />
          <audio ref={vocalsAudioRef} preload="auto" crossOrigin="anonymous" className="hidden" />
          <audio ref={bgAudioRef} preload="auto" crossOrigin="anonymous" className="hidden" />
          {/* Multi-Track Independent Audio Players (A1..A8 simultaneous BGM / SFX / Extracted Audio + Loop + EQ + Mixer) */}
          {previewMode === 'timeline' &&
            (project?.bgm_clips || []).map((bgm) => {
              const aKey = `A${(bgm.track_index ?? 0) + 1}`
              const anySolo = Object.values(trackSolo).some(Boolean)
              const muted =
                Boolean(trackHidden[aKey]) ||
                Boolean(trackMuted[aKey]) ||
                (anySolo && !trackSolo[aKey])
              const isSpeaking =
                Boolean(activeVoiceover) || speechWindows.some(([s, e]) => playhead >= s && playhead <= e)
              return (
                <MultiAudioTrackItem
                  key={bgm.id}
                  bgm={bgm}
                  playhead={playhead}
                  totalDuration={totalDuration}
                  isPlaying={isPlaying}
                  shuttleSpeed={shuttleSpeed}
                  muted={muted}
                  isSpeaking={isSpeaking}
                  trackVolume={project?.track_volumes?.[aKey] ?? 1.0}
                  trackPan={project?.track_pans?.[aKey] ?? 0.0}
                  masterVolume={project?.master_volume ?? 1.0}
                />
              )
            })}
          {/* Multi-Track Simultaneous Voiceover Players (supports overlapping voiceovers, fades, keyframes, EQ & mixer!) */}
          {previewMode === 'timeline' &&
            (project?.voiceover_clips || []).map((vo) => {
              const aKey = `A${(vo.track_index ?? 1) + 1}`
              const anySolo = Object.values(trackSolo).some(Boolean)
              const muted =
                Boolean(trackHidden[aKey]) ||
                Boolean(trackMuted[aKey]) ||
                (anySolo && !trackSolo[aKey])
              return (
                <MultiVoiceoverTrackItem
                  key={vo.id}
                  vo={vo}
                  playhead={playhead}
                  isPlaying={isPlaying}
                  shuttleSpeed={shuttleSpeed}
                  muted={muted}
                  trackVolume={project?.track_volumes?.[aKey] ?? 1.0}
                  trackPan={project?.track_pans?.[aKey] ?? 0.0}
                  masterVolume={project?.master_volume ?? 1.0}
                />
              )
            })}

          {/* Blur-BG Backdrop when fit_mode === 'blur_bg' */}
          {previewMode === 'timeline' && activeClip?.transform.fit_mode === 'blur_bg' && activeAsset && (
            <div
              className="absolute inset-0 pointer-events-none overflow-hidden"
              style={{
                backgroundImage:
                  isActiveImage && imageSrc
                    ? `url(${imageSrc})`
                    : activeAsset.thumbnail_url
                      ? `url(${resolveApiUrl(activeAsset.thumbnail_url)})`
                      : undefined,
                backgroundSize: 'cover',
                backgroundPosition: 'center',
                filter: 'blur(26px) brightness(0.68)',
                transform: 'scale(1.12)',
              }}
            />
          )}

          {/* V1 Main WebGL Canvas (draggable in select mode, with WebGL crop + animation!) */}
          <canvas
            ref={canvasRef}
            onMouseDown={(e) => activeClip && startCanvasMove(e, activeClip)}
            className={`relative z-[1] w-full h-full ${
              activeClip?.transform.fit_mode === 'cover' ? 'object-cover' : 'object-contain'
            } ${activeAsset && mediaSrcReady ? 'block' : 'invisible'} ${
              !splitCompare && previewMode === 'timeline' ? 'cursor-move' : ''
            }`}
            style={{
              opacity: v1Op,
              clipPath: v1ClipPath,
              filter: v1Anim.blurPx > 0.2 ? `blur(${v1Anim.blurPx.toFixed(1)}px)` : undefined,
              transform: `translate(${v1Tx}%, ${v1Ty}%) scaleX(${v1FlipX}) scaleY(${v1ScaleY}) rotate(${v1Rot}deg)`,
            }}
          />

          {/* Fade-to-Black / Fade-to-White Transition Veils */}
          {transitionVisual.fadeBlack > 0.01 && (
            <div
              style={{ opacity: transitionVisual.fadeBlack }}
              className="absolute inset-0 bg-black pointer-events-none z-10"
            />
          )}
          {transitionVisual.fadeWhite > 0.01 && (
            <div
              style={{ opacity: transitionVisual.fadeWhite }}
              className="absolute inset-0 bg-white pointer-events-none z-10"
            />
          )}

          {/* Primary Video Overlay (V2..V8 lowest active overlay, WebGL LUT + Crop + Mask + Chroma + Alpha + Blend Mode!) */}
          <div
            onMouseDown={(e) => activeV2Clip && startCanvasMove(e, activeV2Clip)}
            className={`absolute inset-0 flex items-center justify-center z-10 ${
              activeV2Clip && v2MediaSrcReady ? 'pointer-events-auto cursor-move' : 'pointer-events-none hidden'
            }`}
            style={{
              opacity: v2Op,
              mixBlendMode: v2Blend,
              filter: v2Anim.blurPx > 0.2 ? `blur(${v2Anim.blurPx.toFixed(1)}px)` : undefined,
              transform: `translate(${v2Tx}%, ${v2Ty}%) scaleX(${v2FlipX}) scaleY(${v2ScaleY}) rotate(${v2Rot}deg)`,
            }}
          >
            <canvas
              ref={v2CanvasRef}
              className={`w-full h-full object-contain rounded shadow-2xl ${
                selectedClipId === activeV2Clip?.id ? 'ring-2 ring-[#00D4DA]' : 'ring-1 ring-white/25'
              }`}
            />
          </div>

          {/* Additional Simultaneous Video Overlay Tracks (V3..V8 stacked above V2!) */}
          {extraOverlayHits.map((hit, idx) => {
            const ovAsset = project?.assets.find((a) => a.id === hit.clip.asset_id)
            if (!ovAsset) return null
            return (
              <ExtraVideoOverlayLayer
                key={hit.clip.id}
                projectId={project?.id}
                hit={hit}
                asset={ovAsset}
                isPlaying={isPlaying}
                shuttleSpeed={shuttleSpeed}
                selected={selectedClipId === hit.clip.id}
                zIndex={11 + idx}
                onMouseDown={(e) => startCanvasMove(e, hit.clip)}
              />
            )
          })}

          {/* Dedicated Effects Track Live FX Overlays (cinema_bars / blur / film_grain / rgb_split / flash / retro_vignette) */}
          {activeEffects.map((ef) => {
            if (ef.effect_type === 'cinema_bars') {
              const barPct = Math.max(4, Math.min(18, ef.intensity * 13))
              return (
                <React.Fragment key={ef.id}>
                  <div style={{ height: `${barPct}%` }} className="absolute top-0 left-0 right-0 bg-black pointer-events-none z-20" />
                  <div style={{ height: `${barPct}%` }} className="absolute bottom-0 left-0 right-0 bg-black pointer-events-none z-20" />
                </React.Fragment>
              )
            }
            if (ef.effect_type === 'blur') {
              return (
                <div
                  key={ef.id}
                  style={{ backdropFilter: `blur(${(ef.intensity * 10).toFixed(1)}px)` }}
                  className="absolute inset-0 pointer-events-none z-20"
                />
              )
            }
            if (ef.effect_type === 'film_grain') {
              return (
                <div
                  key={ef.id}
                  style={{
                    opacity: Math.min(0.45, ef.intensity * 0.45),
                    backgroundImage:
                      'repeating-radial-gradient(circle at 20% 30%, rgba(255,255,255,0.22) 0, rgba(0,0,0,0.18) 2px, transparent 3px)',
                    backgroundSize: '6px 6px',
                    mixBlendMode: 'overlay',
                  }}
                  className="absolute inset-0 pointer-events-none z-20"
                />
              )
            }
            if (ef.effect_type === 'rgb_split') {
              const px = Math.max(2, Math.round(ef.intensity * 10))
              return (
                <div
                  key={ef.id}
                  style={{
                    boxShadow: `inset ${px}px 0 ${px * 2}px rgba(255,0,80,0.26), inset -${px}px 0 ${px * 2}px rgba(0,240,255,0.28)`,
                    mixBlendMode: 'screen',
                  }}
                  className="absolute inset-0 pointer-events-none z-20"
                />
              )
            }
            if (ef.effect_type === 'flash') {
              const op = Math.min(0.65, ef.intensity * 0.55 * Math.abs(Math.sin(effectiveTime * 12)))
              return (
                <div
                  key={ef.id}
                  style={{ opacity: op }}
                  className="absolute inset-0 bg-white pointer-events-none z-20"
                />
              )
            }
            if (ef.effect_type === 'retro_vignette') {
              return (
                <div
                  key={ef.id}
                  style={{
                    background: `radial-gradient(circle, transparent 42%, rgba(32,16,4,${(0.35 + ef.intensity * 0.45).toFixed(2)}) 100%)`,
                  }}
                  className="absolute inset-0 pointer-events-none z-20"
                />
              )
            }
            return null
          })}

          {/* Interactive 4-Corner Scale Handles + Top Rotation Knob when selecting a clip on canvas */}
          {previewMode === 'timeline' && interactiveClip && !splitCompare && frameReady && (
            <div className="absolute inset-2 pointer-events-none z-20">
              {snapGuide.x && (
                <div className="absolute top-0 bottom-0 left-1/2 w-px bg-[#00D4DA] shadow-[0_0_6px_#00D4DA]" />
              )}
              {snapGuide.y && (
                <div className="absolute left-0 right-0 top-1/2 h-px bg-[#00D4DA] shadow-[0_0_6px_#00D4DA]" />
              )}
              {/* Top-Center On-Canvas Rotation Handle */}
              <div
                onMouseDown={(e) => startCanvasRotate(e, interactiveClip)}
                className="pointer-events-auto absolute top-1 left-1/2 -translate-x-1/2 flex flex-col items-center cursor-grab active:cursor-grabbing group"
                title="左右拖动自由旋转画面（靠近 0°/90°/180° 自动吸附）"
              >
                <div className="w-6 h-6 rounded-full bg-[#111318]/90 border-2 border-[#00D4DA] text-[#00D4DA] flex items-center justify-center text-[11px] font-bold shadow-lg group-hover:scale-110 transition">
                  ↻
                </div>
                {canvasDrag?.mode === 'rotate' && (
                  <span className="mt-1 px-1.5 py-0.5 rounded bg-black/85 border border-[#00D4DA]/60 text-[10px] font-mono text-[#00D4DA]">
                    {(interactiveClip.transform.rotation || 0).toFixed(1)}°
                  </span>
                )}
              </div>
              <div
                onMouseDown={(e) => startCanvasScale(e, interactiveClip)}
                className="pointer-events-auto absolute bottom-0 right-0 w-3.5 h-3.5 rounded-sm bg-[#00D4DA] border-2 border-[#090B0E] cursor-nwse-resize shadow hover:scale-125 transition"
                title="拖动缩放当前画面（拖动画面移动位置，双击画布复位）"
              />
              <div
                onMouseDown={(e) => startCanvasScale(e, interactiveClip)}
                className="pointer-events-auto absolute top-0 left-0 w-3 h-3 rounded-sm bg-[#00D4DA]/80 border-2 border-[#090B0E] cursor-nwse-resize shadow hover:scale-125 transition"
                title="拖动缩放当前画面"
              />
            </div>
          )}

          {/* Live Stabilize Crop Boundary Guide (Section VI: 显示裁切范围) */}
          {stabilizeCropPreview !== null && stabilizeCropPreview > 0 && (
            <div
              className="absolute pointer-events-none z-20 border-2 border-dashed border-emerald-400/90 rounded-sm shadow-[0_0_0_9999px_rgba(0,0,0,0.38)]"
              style={{
                inset: `${(stabilizeCropPreview / 2).toFixed(1)}%`,
              }}
            >
              <span className="absolute top-1 left-1.5 px-1.5 py-0.5 rounded bg-emerald-500/90 text-[#090B0E] text-[9px] font-bold">
                防抖裁切安全区 (-{stabilizeCropPreview}%)
              </span>
            </div>
          )}

          {/* Directly Draggable / Scalable / Rotatable Stickers Layer */}
          {activeStickers.map((stk) => {
            const isSel = selectedStickerId === stk.id
            return (
              <div
                key={stk.id}
                onMouseDown={(e) => {
                  e.stopPropagation()
                  selectSticker(stk.id)
                  pushUndoSnapshot()
                  setItemDrag({
                    kind: 'sticker',
                    id: stk.id,
                    mode: 'move',
                    startX: e.clientX,
                    startY: e.clientY,
                    origX: stk.pos_x,
                    origY: stk.pos_y,
                    origScale: stk.scale,
                    origRot: stk.rotation,
                  })
                }}
                style={{
                  left: `${stk.pos_x * 100}%`,
                  top: `${stk.pos_y * 100}%`,
                  opacity: stk.opacity,
                  transform: `translate(-50%, -50%) scale(${stk.scale}) rotate(${stk.rotation}deg)`,
                }}
                className={`absolute z-20 cursor-move select-none p-1 rounded ${
                  isSel ? 'ring-2 ring-[#00D4DA] bg-[#00D4DA]/10' : 'hover:ring-1 hover:ring-white/40'
                }`}
              >
                {stk.kind === 'image' ? (
                  <img
                    src={resolveApiUrl(stk.content)}
                    alt={stk.name}
                    draggable={false}
                    className="w-20 h-20 object-contain pointer-events-none drop-shadow-lg"
                  />
                ) : (
                  <div className="text-5xl leading-none drop-shadow-lg pointer-events-none">{stk.content}</div>
                )}
                {isSel && (
                  <>
                    <div
                      onMouseDown={(e) => {
                        e.stopPropagation()
                        pushUndoSnapshot()
                        setItemDrag({
                          kind: 'sticker',
                          id: stk.id,
                          mode: 'scale',
                          startX: e.clientX,
                          startY: e.clientY,
                          origX: stk.pos_x,
                          origY: stk.pos_y,
                          origScale: stk.scale,
                          origRot: stk.rotation,
                        })
                      }}
                      className="absolute -bottom-1.5 -right-1.5 w-3 h-3 rounded-sm bg-[#00D4DA] border border-[#090B0E] cursor-nwse-resize"
                      title="拖动缩放贴纸"
                    />
                    <div
                      onMouseDown={(e) => {
                        e.stopPropagation()
                        pushUndoSnapshot()
                        setItemDrag({
                          kind: 'sticker',
                          id: stk.id,
                          mode: 'rotate',
                          startX: e.clientX,
                          startY: e.clientY,
                          origX: stk.pos_x,
                          origY: stk.pos_y,
                          origScale: stk.scale,
                          origRot: stk.rotation,
                        })
                      }}
                      className="absolute -top-5 left-1/2 -translate-x-1/2 w-4 h-4 rounded-full bg-[#111318] border border-[#00D4DA] text-[#00D4DA] text-[9px] flex items-center justify-center cursor-ew-resize"
                      title="左右拖动旋转贴纸"
                    >
                      ↻
                    </div>
                  </>
                )}
              </div>
            )
          })}

          {/* Directly Draggable / Scalable / Rotatable & Double-Click Editable Vlog Text Overlays */}
          {activeOverlays.map((ov) => {
            const tkfs = ov.track_keyframes
            let px = ov.pos_x
            let py = ov.pos_y
            const hasTrack = Boolean(tkfs && tkfs.length >= 2)
            if (hasTrack && tkfs) {
              const localT = Math.max(0, effectiveTime - ov.timeline_start)
              const sorted = [...tkfs].sort((a, b) => a.time - b.time)
              if (localT <= sorted[0].time) {
                px = sorted[0].pos_x
                py = sorted[0].pos_y
              } else if (localT >= sorted[sorted.length - 1].time) {
                px = sorted[sorted.length - 1].pos_x
                py = sorted[sorted.length - 1].pos_y
              } else {
                for (let i = 0; i < sorted.length - 1; i++) {
                  const a = sorted[i]
                  const b = sorted[i + 1]
                  if (localT >= a.time && localT <= b.time) {
                    const frac = (localT - a.time) / Math.max(0.001, b.time - a.time)
                    px = a.pos_x + (b.pos_x - a.pos_x) * frac
                    py = a.pos_y + (b.pos_y - a.pos_y) * frac
                    break
                  }
                }
              }
            }
            const isSel = selectedOverlayId === ov.id
            const isEditing = editingOverlayId === ov.id
            const ovLocalT = Math.max(0, effectiveTime - ov.timeline_start)
            const ovAnim = evaluateClipAnimation(ov.animation, ovLocalT, ov.duration)
            const ovScale = (ov.scale ?? 1) * ovAnim.scale
            const ovRot = ov.rotation ?? 0
            const presetStyle = getTextPresetStyle(ov.font_preset, ov.color, ov.bg_color)
            const isCenter = !hasTrack && (ov.style === 'chapter_title' || ov.style === 'center_big') && Math.abs(ov.pos_x - 0.5) < 0.02
            return (
              <div
                key={ov.id}
                onMouseDown={(e) => {
                  if (isEditing) return
                  e.stopPropagation()
                  selectOverlay(ov.id)
                  pushUndoSnapshot()
                  setItemDrag({
                    kind: 'overlay',
                    id: ov.id,
                    mode: 'move',
                    startX: e.clientX,
                    startY: e.clientY,
                    origX: px,
                    origY: py,
                    origScale: ov.scale ?? 1,
                    origRot: ovRot,
                  })
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation()
                  selectOverlay(ov.id)
                  setEditingOverlayId(ov.id)
                }}
                style={{
                  left: `calc(${px * 100}% + ${ovAnim.txPct * 0.4}%)`,
                  top: `calc(${py * 100}% + ${ovAnim.tyPct * 0.4}%)`,
                  opacity: ovAnim.opacity,
                  filter: ovAnim.blurPx > 0.2 ? `blur(${ovAnim.blurPx.toFixed(1)}px)` : undefined,
                  transform: `${isCenter || hasTrack ? 'translate(-50%, -50%)' : ''} scale(${ovScale}) rotate(${ovRot}deg)`,
                }}
                className={`absolute z-20 cursor-move rounded-lg px-2 py-1 shadow-lg transition-shadow ${
                  isCenter || hasTrack ? 'text-center' : 'text-left'
                } ${isSel ? 'ring-2 ring-[#00D4DA]' : 'hover:ring-1 hover:ring-white/40'}`}
                title="拖动调整位置 · 双击直接编辑文字"
              >
                <div
                  className="font-bold leading-tight drop-shadow"
                  style={{
                    ...presetStyle,
                    fontSize: `${Math.max(12, Math.round(ov.font_size * 0.44))}px`,
                    letterSpacing: ov.letter_spacing ? `${ov.letter_spacing}px` : undefined,
                    writingMode: ov.vertical ? 'vertical-rl' : undefined,
                    padding: '4px 10px',
                    borderRadius: presetStyle.borderRadius ?? 6,
                  }}
                >
                  {isEditing ? (
                    <input
                      autoFocus
                      value={ov.text}
                      onChange={(e) => updateTextOverlay(ov.id, { text: e.target.value }, true)}
                      onBlur={() => setEditingOverlayId(null)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === 'Escape') setEditingOverlayId(null)
                      }}
                      className="bg-black/75 text-white px-1.5 py-0.5 rounded outline-none border border-[#00D4DA] min-w-[120px]"
                    />
                  ) : (
                    <div>{ov.text}</div>
                  )}
                  {ov.subtext && !isEditing && (
                    <div className="text-[10px] font-normal opacity-85 mt-0.5">{ov.subtext}</div>
                  )}
                </div>
                {isSel && !isEditing && (
                  <>
                    <div
                      onMouseDown={(e) => {
                        e.stopPropagation()
                        pushUndoSnapshot()
                        setItemDrag({
                          kind: 'overlay',
                          id: ov.id,
                          mode: 'scale',
                          startX: e.clientX,
                          startY: e.clientY,
                          origX: px,
                          origY: py,
                          origScale: ovScale,
                          origRot: ovRot,
                        })
                      }}
                      className="absolute -bottom-1.5 -right-1.5 w-3 h-3 rounded-sm bg-[#00D4DA] border border-[#090B0E] cursor-nwse-resize"
                      title="拖动缩放花字"
                    />
                    <div
                      onMouseDown={(e) => {
                        e.stopPropagation()
                        pushUndoSnapshot()
                        setItemDrag({
                          kind: 'overlay',
                          id: ov.id,
                          mode: 'rotate',
                          startX: e.clientX,
                          startY: e.clientY,
                          origX: px,
                          origY: py,
                          origScale: ovScale,
                          origRot: ovRot,
                        })
                      }}
                      className="absolute -top-5 left-1/2 -translate-x-1/2 w-4 h-4 rounded-full bg-[#111318] border border-[#00D4DA] text-[#00D4DA] text-[9px] flex items-center justify-center cursor-ew-resize"
                      title="左右拖动旋转花字"
                    >
                      ↻
                    </div>
                  </>
                )}
              </div>
            )
          })}

          {/* Skimmer Live Time Pill */}
          {previewMode === 'timeline' && skimmerEnabled && skimmerTime !== null && !isPlaying && (
            <div className="absolute top-2 right-2 bg-black/80 border border-cyan-400/60 px-2 py-0.5 rounded text-[10px] font-mono text-cyan-300 pointer-events-none z-30">
              预览轴 {formatTimecode(skimmerTime)}
            </div>
          )}

          {/* J/K/L Shuttle Rate Pill */}
          {isPlaying && shuttleSpeed !== 1 && (
            <div className="absolute bottom-3 right-3 bg-black/80 border border-[#00D4DA]/60 px-2.5 py-1 rounded-full text-xs font-mono font-bold text-[#00D4DA] pointer-events-none z-20">
              {shuttleSpeed > 0 ? `⏩ ${shuttleSpeed}x` : `⏪ ${shuttleSpeed}x`}
            </div>
          )}

          {/* Interactive On-Canvas Point Picker for Subject Tracking & Privacy Blur */}
          {trackPointPickMode && (
            <div
              onClick={(e) => {
                e.stopPropagation()
                const rect = stageRef.current?.getBoundingClientRect()
                if (!rect) return
                const rx = Math.round(Math.max(0.02, Math.min(0.98, (e.clientX - rect.left) / Math.max(1, rect.width))) * 1000) / 1000
                const ry = Math.round(Math.max(0.02, Math.min(0.98, (e.clientY - rect.top) / Math.max(1, rect.height))) * 1000) / 1000
                setPickedTrackPoint({ x: rx, y: ry })
                setTrackPointPickMode(null)
                showToast(`已拾取目标坐标 (${Math.round(rx * 100)}%, ${Math.round(ry * 100)}%)`, 'success')
              }}
              className="absolute inset-0 z-40 cursor-crosshair bg-cyan-500/10 border-2 border-dashed border-[#00D4DA] flex items-start justify-center pt-3"
            >
              <div className="px-3 py-1 rounded-full bg-black/85 border border-[#00D4DA] text-[#00D4DA] text-xs font-medium flex items-center gap-1.5 shadow-lg">
                <Crosshair className="w-3.5 h-3.5" />
                <span>
                  {trackPointPickMode.target === 'privacy_blur'
                    ? '请点击画面中要局部打码的目标中心点'
                    : '请点击画面中要跟踪绑定的主体位置'}
                </span>
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    setTrackPointPickMode(null)
                  }}
                  className="ml-1 text-zinc-400 hover:text-white text-[11px]"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {/* Missing Media Offline Warning Pill */}
          {activeAsset?.source_missing && (
            <div className="absolute top-2 left-2 z-30 px-2.5 py-1 rounded bg-red-950/90 border border-red-500/70 text-red-200 text-[11px] flex items-center gap-1.5 shadow-lg">
              <AlertTriangle className="w-3.5 h-3.5 text-red-400" />
              <span>原素材文件已脱机/移动，请在左侧素材库重新链接</span>
            </div>
          )}

          {/* Empty / Loading Overlay */}
          {!activeAsset ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center text-center text-zinc-500 px-6 space-y-1.5">
              <div className="text-sm text-zinc-300 font-medium">拖入 Vlog 视频或图片即可开始智能粗剪</div>
              <div className="text-xs text-zinc-500">
                支持 10-bit Log / HDR 视频与高清照片裁剪 · WebGL 实时 LUT · 双轨人声分离
              </div>
            </div>
          ) : !mediaSrcReady || !frameReady ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/75 text-center text-zinc-300 px-4 space-y-1.5 pointer-events-none">
              <div className="text-xs font-medium text-[#00D4DA]">
                {isActiveImage
                  ? '正在加载高清图片预览...'
                  : !proxySrc
                    ? '正在生成流畅预览代理 (Proxy)...'
                    : '正在加载视频帧...'}
              </div>
              <div className="text-[11px] text-zinc-400">{activeAsset.name}</div>
            </div>
          ) : null}

          {/* Split-Screen Handle */}
          {splitCompare && activeAsset && frameReady && (
            <>
              <div className="absolute top-2 left-2 bg-black/70 px-2 py-0.5 rounded text-[10px] text-zinc-300 pointer-events-none z-20">
                Log 原灰片
              </div>
              <div className="absolute top-2 right-2 bg-[#00D4DA]/90 px-2 py-0.5 rounded text-[10px] text-[#090B0E] font-semibold pointer-events-none z-20">
                LUT 还原后
              </div>
              <div
                onPointerDown={() => setDraggingSplit(true)}
                style={{ left: `${splitPos * 100}%` }}
                className="absolute top-0 bottom-0 w-4 -ml-2 cursor-ew-resize flex items-center justify-center z-30"
              >
                <div className="w-5 h-5 rounded-full bg-[#00D4DA] text-[#090B0E] flex items-center justify-center shadow-lg text-[10px] font-bold">
                  ⇄
                </div>
              </div>
            </>
          )}

          {/* Real-time Multi-Track Independent Subtitles Preview (Per-Track/Per-Seg Style + Word-Level Karaoke + Bilingual Style) */}
          {project?.subtitle_style.enabled &&
            !trackMuted.T &&
            activeSubtitles.map((activeSubtitle) => {
              const trackKey = String(activeSubtitle.track_index ?? 0)
              const trackOv = project.subtitle_track_styles?.[trackKey] || {}
              const st: SubtitleStyle = {
                ...project.subtitle_style,
                ...trackOv,
                ...(activeSubtitle.style_override || {}),
              }
              const anim = st.animation || 'none'
              const hiColor = st.highlight_color || '#FFE047'
              const progress = Math.max(
                0,
                Math.min(
                  1,
                  (effectiveTime - activeSubtitle.start) / Math.max(0.08, activeSubtitle.end - activeSubtitle.start),
                ),
              )
              const popScale = anim === 'pop' ? (progress < 0.14 ? 0.84 + (progress / 0.14) * 0.2 : 1.0) : 1.0
              const chars = Array.from(activeSubtitle.text)
              const litCount = Math.ceil(chars.length * progress)
              const shadowParts: string[] = []
              if (st.outline_width > 0) {
                shadowParts.push(`0 0 ${st.outline_width * 1.5}px ${st.outline_color}`)
              }
              if (st.shadow_enabled !== false) {
                shadowParts.push(`0 2px 4px rgba(0,0,0,0.92)`)
              }
              const trackOffsetPx = (activeSubtitle.track_index ?? 0) * Math.max(24, Math.round(st.font_size * 0.68))
              const showSecondary = (st.secondary_enabled ?? true) && Boolean(activeSubtitle.secondary_text)
              const secPx = Math.max(10, Math.round((st.secondary_font_size || st.font_size * 0.72) * 0.42))
              return (
                <div
                  key={`${activeSubtitle.id}_${activeSubtitle.start}`}
                  className="absolute left-4 right-4 flex justify-center pointer-events-none z-20"
                  style={{
                    top: `calc(${st.pos_y * 100}% - ${trackOffsetPx}px)`,
                    transform: `translateY(-50%) scale(${popScale.toFixed(3)})`,
                  }}
                >
                  <span
                    className="px-2.5 py-0.5 rounded text-center leading-snug max-w-[90%]"
                    style={{
                      fontFamily: `"${st.font_family || 'Microsoft YaHei'}", sans-serif`,
                      fontWeight: st.bold === false ? 400 : 600,
                      fontStyle: st.italic ? 'italic' : 'normal',
                      letterSpacing: st.letter_spacing ? `${st.letter_spacing}px` : undefined,
                      color: st.color,
                      fontSize: `${Math.max(13, Math.round(st.font_size * 0.42))}px`,
                      backgroundColor: st.bg_enabled ? st.bg_color : 'transparent',
                      textShadow: shadowParts.length ? shadowParts.join(', ') : 'none',
                    }}
                  >
                    <div>
                      {anim === 'karaoke'
                        ? activeSubtitle.words && activeSubtitle.words.length > 0
                          ? activeSubtitle.words.map((w, idx) => (
                              <span
                                key={idx}
                                style={{ color: effectiveTime >= w.start ? hiColor : st.color }}
                              >
                                {w.word}
                              </span>
                            ))
                          : chars.map((ch, idx) => (
                              <span key={idx} style={{ color: idx < litCount ? hiColor : st.color }}>
                                {ch}
                              </span>
                            ))
                        : anim === 'highlight'
                          ? activeSubtitle.text
                              .split(/(\d+(?:\.\d+)?%?|[A-Za-z0-9\-]+|非常|最美|必去|推荐|日落|好吃|震撼|重要|第一)/g)
                              .map((part, idx) =>
                                idx % 2 === 1 ? (
                                  <span
                                    key={idx}
                                    style={{ color: hiColor, textDecoration: 'underline', textUnderlineOffset: 3 }}
                                  >
                                    {part}
                                  </span>
                                ) : (
                                  <React.Fragment key={idx}>{part}</React.Fragment>
                                ),
                              )
                          : activeSubtitle.text}
                    </div>
                    {showSecondary && (
                      <div
                        className="font-medium mt-0.5"
                        style={{
                          fontSize: `${secPx}px`,
                          color: st.secondary_color || '#E5E7EB',
                        }}
                      >
                        {activeSubtitle.secondary_text}
                      </div>
                    )}
                  </span>
                </div>
              )
            })}
        </div>

        {/* Pro Broadcast Stereo VU Meter */}
        <div
          className="h-full max-h-[260px] w-5 bg-[#121318] border border-[#242730] rounded py-1.5 px-1 flex flex-col items-center justify-between shrink-0"
          title="实时双声道音量电平表 (VU Meter)"
        >
          <span className="text-[8px] font-mono text-zinc-500">dB</span>
          <div className="flex-1 w-full flex gap-0.5 my-1 items-end">
            {[vuLevel.l, vuLevel.r].map((lv, idx) => (
              <div
                key={idx}
                className="flex-1 h-full bg-[#1C1E25] rounded-sm overflow-hidden flex flex-col justify-end relative"
              >
                <div
                  style={{ height: `${Math.round(lv * 100)}%` }}
                  className="w-full transition-all duration-75 bg-gradient-to-t from-emerald-400 via-amber-400 to-red-500 rounded-sm"
                />
              </div>
            ))}
          </div>
          <span className="text-[8px] font-mono text-zinc-500">LR</span>
        </div>
      </div>

      {/* Preview In/Out Clip Range Trimmer Bar */}
      {activeAsset && (
        <div className="px-3 py-1.5 bg-[#121317] border-t border-[#1F2229] flex items-center gap-2.5 shrink-0">
          <div className="text-[10px] text-zinc-400 shrink-0 w-20 leading-tight">
            <div className={previewMode === 'source' ? 'text-amber-300 font-semibold' : 'text-[#00D4DA] font-semibold'}>
              {previewMode === 'source' ? '素材选区裁剪' : '当前片段前后'}
            </div>
            <div className="font-mono text-[9px] text-zinc-500">
              {(rangeEnd - rangeStart).toFixed(1)}s / {assetDur.toFixed(1)}s
            </div>
          </div>

          <div
            ref={trimBarRef}
            onMouseDown={(e) => {
              setIsPlaying(false)
              setBarDrag('scrub')
              const rect = e.currentTarget.getBoundingClientRect()
              const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)))
              const srcSec = ratio * assetDur
              if (previewMode === 'source') {
                setSourcePlayhead(srcSec)
              } else if (activeClip) {
                const clamped = Math.max(activeClip.source_start, Math.min(activeClip.source_end, srcSec))
                setPlayhead(
                  activeClip.timeline_start +
                    (clamped - activeClip.source_start) / Math.max(activeClip.speed, 0.05),
                )
              }
            }}
            className="flex-1 h-7 rounded bg-[#1A1C22] relative overflow-hidden cursor-ew-resize border border-[#2A2E38]"
            style={{
              backgroundImage: activeAsset.filmstrip_url
                ? `url(${resolveApiUrl(activeAsset.filmstrip_url)})`
                : undefined,
              backgroundSize: '100% 100%',
            }}
          >
            <div style={{ width: `${startPct}%` }} className="absolute left-0 top-0 bottom-0 bg-black/75 pointer-events-none" />
            <div style={{ left: `${endPct}%`, right: 0 }} className="absolute top-0 bottom-0 bg-black/75 pointer-events-none" />
            <div
              style={{ left: `${startPct}%`, width: `${Math.max(1, endPct - startPct)}%` }}
              className={`absolute top-0 bottom-0 border-y-2 pointer-events-none ${
                previewMode === 'source' ? 'border-amber-400' : 'border-[#00D4DA]'
              }`}
            />
            <div
              onMouseDown={(e) => {
                e.stopPropagation()
                setIsPlaying(false)
                if (previewMode === 'timeline') pushUndoSnapshot()
                setBarDrag('in')
              }}
              style={{ left: `calc(${startPct}% - 5px)` }}
              className={`absolute top-0 bottom-0 w-2.5 rounded-l cursor-ew-resize z-20 flex items-center justify-center shadow ${
                previewMode === 'source' ? 'bg-amber-400 hover:bg-amber-300' : 'bg-[#00D4DA] hover:bg-white'
              }`}
            >
              <span className="w-0.5 h-3 bg-black/60 rounded" />
            </div>
            <div
              onMouseDown={(e) => {
                e.stopPropagation()
                setIsPlaying(false)
                if (previewMode === 'timeline') pushUndoSnapshot()
                setBarDrag('out')
              }}
              style={{ left: `calc(${endPct}% - 5px)` }}
              className={`absolute top-0 bottom-0 w-2.5 rounded-r cursor-ew-resize z-20 flex items-center justify-center shadow ${
                previewMode === 'source' ? 'bg-amber-400 hover:bg-amber-300' : 'bg-[#00D4DA] hover:bg-white'
              }`}
            >
              <span className="w-0.5 h-3 bg-black/60 rounded" />
            </div>
            <div style={{ left: `${curPct}%` }} className="absolute top-0 bottom-0 w-0.5 bg-white shadow pointer-events-none z-10" />
          </div>

          {previewMode === 'source' && (
            <div className="flex items-center gap-1 shrink-0">
              <button
                onClick={() => addAssetToTimeline(activeAsset.id, 'V1', sourceIn, sourceOut)}
                className="px-2 py-1 rounded bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] font-semibold text-[11px] flex items-center gap-0.5 transition"
              >
                <Plus className="w-3 h-3" />
                <span>入主轨</span>
              </button>
              <button
                onClick={() => addAssetToTimeline(activeAsset.id, 'V2', sourceIn, sourceOut)}
                className="px-2 py-1 rounded bg-violet-500/20 hover:bg-violet-500/30 border border-violet-500/40 text-violet-200 text-[11px] transition"
              >
                +空镜
              </button>
            </div>
          )}
        </div>
      )}

      {/* Transport Bar */}
      <div className="h-10 px-4 border-t border-[#1E2026] bg-[#121316] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
          <span className={previewMode === 'source' ? 'text-amber-300 font-semibold' : 'text-[#00D4DA] font-semibold'}>
            {formatTimecode(previewMode === 'source' ? sourcePlayhead : playhead)}
          </span>
          <span className="text-zinc-600">/</span>
          <span className="text-zinc-400">
            {formatTimecode(previewMode === 'source' ? assetDur : totalDuration)}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              const step = 1 / Math.max(1, project?.fps || 30)
              if (previewMode === 'source') setSourcePlayhead(Math.max(0, sourcePlayhead - step))
              else setPlayhead(Math.max(0, playhead - step))
            }}
            className="p-1.5 rounded hover:bg-[#22252C] text-zinc-300 hover:text-white transition"
            title="上一帧 (←)"
          >
            <SkipBack className="w-4 h-4" />
          </button>

          <button
            onClick={togglePlay}
            className="w-8 h-8 rounded-full bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] flex items-center justify-center shadow transition"
            title="播放 / 暂停 (Space / K，J倒放 / L倍速)"
          >
            {isPlaying ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current ml-0.5" />}
          </button>

          <button
            onClick={() => {
              const step = 1 / Math.max(1, project?.fps || 30)
              if (previewMode === 'source') setSourcePlayhead(Math.min(assetDur, sourcePlayhead + step))
              else setPlayhead(Math.min(totalDuration, playhead + step))
            }}
            className="p-1.5 rounded hover:bg-[#22252C] text-zinc-300 hover:text-white transition"
            title="下一帧 (→)"
          >
            <SkipForward className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-2 text-[11px] text-zinc-400">
          <button
            onClick={() => setAudioMixerOpen(!audioMixerOpen)}
            className={`flex items-center gap-1 px-2 py-1 rounded border text-[11px] transition ${
              audioMixerOpen
                ? 'bg-[#00D4DA]/20 border-[#00D4DA] text-[#00D4DA]'
                : 'bg-[#1A1C21] border-[#2A2D35] text-zinc-300 hover:text-white'
            }`}
            title="打开多轨调音台（主控/分轨推子与声像）"
          >
            <Sliders className="w-3 h-3" />
            <span>调音台</span>
          </button>
          <div className="hidden sm:flex items-center gap-1">
            <Volume2 className="w-3.5 h-3.5 text-zinc-400" />
            <span>{useStems ? '双轨实时混音' : '原声监听'}</span>
          </div>
        </div>
      </div>
    </section>
  )
}
