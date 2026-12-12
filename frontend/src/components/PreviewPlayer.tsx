import { penLayer } from './PenMask'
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
import { splitEmphasis } from '../utils/lyrics'
import type {
  AudioEqPreset,
  BgmClip,
  ColorSettings,
  MediaAsset,
  ProjectState,
  SubtitleStyle,
  TextFontPreset,
  TimelineClip,
  VoiceoverClip,
} from '../types'
import { resolveApiUrl } from '../utils/nativeBridge'
import {
  audioDuration,
  clipDuration,
  evaluateAudioVolume,
  evaluateClipAnimation,
  evaluateClipTransform,
  findActiveAdjustmentAtTime,
  findActiveV1AtTime,
  findActiveVideoOverlaysAtTime,
  formatFrameTime,
  getActiveSpeechWindows,
  getTimelineDuration,
  mapSubtitlesToTimeline,
  videoTrackRank,
  type ActiveClipHit,
} from '../utils/timeline'
import {
  filmstripTime, filmstripTrim, previewSampleTime, sourceMonitorDuration, stepFrame, syncMediaTime,
  transitionSample,
} from '../utils/previewTiming'
import { parseCubeLut, registerPreviewCanvas, WebGLLutRenderer, type ParsedCubeLut } from '../utils/webglLut'
import { evaluateMaskAtLocalTime } from '../utils/maskKeyframes'
import { VoiceFxProcessor } from '../utils/voiceFxAudio'
import { OnCanvasMaskGizmo } from './OnCanvasMaskGizmo'

const lutCache = new Map<string, ParsedCubeLut>()

async function fetchCachedLut(lutId: string): Promise<ParsedCubeLut> {
  const cached = lutCache.get(lutId)
  if (cached) return cached
  const text = await api.getLutText(lutId)
  const parsed = parseCubeLut(text)
  lutCache.set(lutId, parsed)
  return parsed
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
    relight_intensity: Math.min(1, (base.relight_intensity || 0) + (adj.relight_intensity || 0)),
    relight_warmth: (adj.relight_intensity || 0) > 0.005 ? (adj.relight_warmth ?? 0.15) : (base.relight_warmth ?? 0.15),
    relight_mode: (adj.relight_intensity || 0) > 0.005 ? (adj.relight_mode ?? 'portrait') : (base.relight_mode ?? 'portrait'),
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

/**
 * First-Class Multi-Track Overlay Layer (V2..V8):
 * Full Jianying Pro parity with V1 — dedicated WebGL 3D LUT + color grading + adjustment merge +
 * crop + mask + chroma key + alpha-packed matte + fit_mode + animations + keyframes +
 * independent video seek/play + separated vocals/background stems & fades!
 */
const OverlayVideoTrackLayer: React.FC<{
  track: string
  projectId?: string
  hit: ActiveClipHit | null
  asset: MediaAsset | null
  adjustmentColor?: ColorSettings | null
  isPlaying: boolean
  shuttleSpeed: number
  globalLutBypass: boolean
  splitCompare: boolean
  splitPos: number
  selected: boolean
  zIndex: number
  mutedByTrack: boolean
  trackVolume: number
  masterVolume: number
  onMouseDown?: (e: React.MouseEvent) => void
  onCanvasMount: (track: string, canvas: HTMLCanvasElement | null) => void
  onReadyChange: (track: string, ready: boolean) => void
}> = ({
  track,
  projectId,
  hit,
  asset,
  adjustmentColor,
  isPlaying,
  shuttleSpeed,
  globalLutBypass,
  splitCompare,
  splitPos,
  selected,
  zIndex,
  mutedByTrack,
  trackVolume,
  masterVolume,
  onMouseDown,
  onCanvasMount,
  onReadyChange,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rendererRef = useRef<WebGLLutRenderer | null>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const vocalsRef = useRef<HTMLAudioElement>(null)
  const bgRef = useRef<HTMLAudioElement>(null)
  const previousClipId = useRef<string | undefined>()

  const [vidReady, setVidReady] = useState(false)
  const [imgReady, setImgReady] = useState(false)

  const isImg = asset?.media_type === 'image'
  const imgFallback = projectId && asset ? `/api/projects/${projectId}/assets/${asset.id}/image` : null
  const imgSrc = hit && isImg && asset ? resolveApiUrl(asset.image_url || imgFallback || asset.thumbnail_url) : ''
  const vidSrc = hit && !isImg && asset ? resolveApiUrl(asset.proxy_url) : ''
  const vocalsSrc = hit && !isImg && asset ? resolveApiUrl(asset.vocals_url) : ''
  const bgSrc = hit && !isImg && asset ? resolveApiUrl(asset.background_url) : ''
  const mediaSrcReady = Boolean(hit && (isImg ? imgSrc : vidSrc))
  const frameReady = Boolean(hit && (isImg ? imgReady : vidReady))

  const mergedColor = useMemo(
    () => (hit ? mergeAdjustmentColor(hit.clip.color, adjustmentColor) : DEFAULT_COLOR),
    [hit, adjustmentColor],
  )
  const lutId = hit ? (mergedColor.lut_id ?? null) : null
  const useStems = Boolean(
    hit &&
      !isImg &&
      vocalsSrc &&
      bgSrc &&
      hit.clip.audio.mode !== 'original',
  )

  const latestRef = useRef({
    hit,
    asset,
    isImg,
    mergedColor,
    globalLutBypass,
    splitCompare,
    splitPos,
    isPlaying,
    shuttleSpeed,
  })
  latestRef.current = {
    hit,
    asset,
    isImg,
    mergedColor,
    globalLutBypass,
    splitCompare,
    splitPos,
    isPlaying,
    shuttleSpeed,
  }

  const drawFrame = useCallback(() => {
    const ren = rendererRef.current
    if (!ren) return
    const cur = latestRef.current
    if (!cur.hit || !cur.asset) {
      ren.clear()
      return
    }
    const img = imageRef.current
    const vid = videoRef.current
    const mediaEl: HTMLVideoElement | HTMLImageElement | null = cur.isImg ? img : vid
    const ok = cur.isImg
      ? Boolean(img && img.complete && img.naturalWidth > 0)
      : Boolean(vid && !vid.seeking && vid.readyState >= 2 && vid.videoWidth > 0)
    if (!mediaEl || !ok) return
    ren.renderFrame(
      mediaEl,
      cur.mergedColor,
      cur.globalLutBypass,
      cur.splitCompare,
      cur.splitPos,
      evaluateMaskAtLocalTime(cur.hit.clip.mask, cur.hit.clipLocalTime),
      cur.hit.clip.chroma_key,
      Boolean(cur.asset.alpha_packed),
      cur.hit.clip.transform.crop,
    )
  }, [])

  // Permanently mount WebGL renderer for this overlay track
  useEffect(() => {
    const c = canvasRef.current
    if (c) {
      rendererRef.current = new WebGLLutRenderer(c)
      onCanvasMount(track, c)
    }
    return () => {
      onCanvasMount(track, null)
      onReadyChange(track, false)
      rendererRef.current?.dispose()
      rendererRef.current = null
    }
  }, [track, onCanvasMount, onReadyChange])

  useEffect(() => {
    onReadyChange(track, frameReady)
  }, [track, frameReady, onReadyChange])

  // Load LUT for this overlay clip (including Adjustment Layer LUT!)
  useEffect(() => {
    let cancelled = false
    if (!lutId) {
      rendererRef.current?.setLut(null, null)
      drawFrame()
      return
    }
    fetchCachedLut(lutId)
      .then((parsed) => {
        if (cancelled) return
        rendererRef.current?.setLut(lutId, parsed)
        drawFrame()
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [lutId, drawFrame])

  // Load Image source
  useEffect(() => {
    const img = imageRef.current
    if (!img) return
    if (!imgSrc) {
      img.removeAttribute('src')
      img.removeAttribute('data-src')
      setImgReady(false)
      return
    }
    if (img.getAttribute('data-src') !== imgSrc) {
      setImgReady(false)
      img.setAttribute('data-src', imgSrc)
      img.src = imgSrc
      if (img.complete && img.naturalWidth > 0) {
        setImgReady(true)
        drawFrame()
      }
    } else if (img.complete && img.naturalWidth > 0) {
      setImgReady(true)
      drawFrame()
    }
  }, [imgSrc, drawFrame])

  // Load Video source
  useEffect(() => {
    const vid = videoRef.current
    if (!vid) return
    if (!vidSrc) {
      vid.pause()
      vid.removeAttribute('src')
      vid.removeAttribute('data-src')
      setVidReady(false)
      return
    }
    if (vid.getAttribute('data-src') !== vidSrc) {
      setVidReady(false)
      vid.setAttribute('data-src', vidSrc)
      vid.src = vidSrc
      vid.load()
    }
  }, [vidSrc])

  // Load separated audio stems for overlay video clip
  useEffect(() => {
    const va = vocalsRef.current
    const ba = bgRef.current
    if (va) {
      if (!vocalsSrc) {
        va.pause()
        va.removeAttribute('src')
        va.removeAttribute('data-src')
      } else if (va.getAttribute('data-src') !== vocalsSrc) {
        va.setAttribute('data-src', vocalsSrc)
        va.src = vocalsSrc
        va.load()
      }
    }
    if (ba) {
      if (!bgSrc) {
        ba.pause()
        ba.removeAttribute('src')
        ba.removeAttribute('data-src')
      } else if (ba.getAttribute('data-src') !== bgSrc) {
        ba.setAttribute('data-src', bgSrc)
        ba.src = bgSrc
        ba.load()
      }
    }
  }, [vocalsSrc, bgSrc])

  // Audio volume, stems, fade_in/out, mute_on_speedup & playbackRate
  useEffect(() => {
    const vid = videoRef.current
    const va = vocalsRef.current
    const ba = bgRef.current
    if (!vid) return

    if (!hit || isImg || !asset) {
      vid.muted = true
      if (va) va.volume = 0
      if (ba) ba.volume = 0
      return
    }

    const absShuttle = Math.max(0.25, Math.min(8, Math.abs(shuttleSpeed || 1)))
    const effRate = Math.min(8, Math.max(0.25, (hit.instantSpeed || hit.clip.speed || 1) * absShuttle))
    try {
      vid.playbackRate = effRate
      if (va) va.playbackRate = effRate
      if (ba) ba.playbackRate = effRate
    } catch {
      // ignore
    }

    let env = 1.0
    const cDur = Math.max(0.05, clipDuration(hit.clip))
    if (hit.clip.audio.fade_in > 0.01 && hit.clipLocalTime < hit.clip.audio.fade_in) {
      env = Math.min(env, hit.clipLocalTime / hit.clip.audio.fade_in)
    }
    if (hit.clip.audio.fade_out > 0.01 && cDur - hit.clipLocalTime < hit.clip.audio.fade_out) {
      env = Math.min(env, Math.max(0, (cDur - hit.clipLocalTime) / hit.clip.audio.fade_out))
    }

    const muteSpeed = Boolean(hit.clip.audio.mute_on_speedup && (hit.instantSpeed || hit.clip.speed || 1) >= 1.5)
    const allowAudio =
      Boolean(asset.has_audio) &&
      !hit.clip.sync_master_id &&
      (hit.clip.track === 'V1' || (hit.clip.overlay_audio_enabled ?? true)) &&
      !mutedByTrack &&
      !muteSpeed &&
      shuttleSpeed > 0

    if (!allowAudio) {
      vid.muted = true
      if (va) va.volume = 0
      if (ba) ba.volume = 0
    } else if (useStems && va && ba) {
      vid.muted = true
      let vVol = hit.clip.audio.vocals_volume
      let bVol = hit.clip.audio.background_volume
      if (hit.clip.audio.mode === 'vocals_only') bVol = 0
      if (hit.clip.audio.mode === 'background_only') vVol = 0
      va.volume = Math.max(0, Math.min(1, vVol * env * trackVolume * masterVolume))
      ba.volume = Math.max(0, Math.min(1, bVol * env * trackVolume * masterVolume))
    } else {
      vid.muted = false
      vid.volume = Math.max(0, Math.min(1, hit.clip.audio.vocals_volume * env * trackVolume * masterVolume))
      if (va) va.volume = 0
      if (ba) ba.volume = 0
    }
  }, [hit, isImg, asset, shuttleSpeed, mutedByTrack, trackVolume, masterVolume, useStems])

  // Independent seek + play/pause sync (works identically whether V1 has a clip or is empty!)
  useEffect(() => {
    const vid = videoRef.current
    const va = vocalsRef.current
    const ba = bgRef.current
    if (!vid) return

    const cut = previousClipId.current !== hit?.clip.id
    previousClipId.current = hit?.clip.id
    if (!hit || isImg || !vidSrc) {
      vid.pause()
      va?.pause()
      ba?.pause()
      if (!hit) rendererRef.current?.clear()
      else drawFrame()
      return
    }

    const forceSeek = cut || !isPlaying || shuttleSpeed < 0
    syncMediaTime(vid, hit.sourceTime, forceSeek)
    if (useStems && va && ba && shuttleSpeed > 0) {
      syncMediaTime(va, hit.sourceTime, forceSeek || va.paused)
      syncMediaTime(ba, hit.sourceTime, forceSeek || ba.paused)
    }

    if (isPlaying && shuttleSpeed > 0) {
      vid.play().catch(() => {})
      if (useStems) {
        va?.play().catch(() => {})
        ba?.play().catch(() => {})
      } else {
        va?.pause()
        ba?.pause()
      }
    } else {
      vid.pause()
      va?.pause()
      ba?.pause()
    }
    drawFrame()
  }, [
    hit?.clip.id,
    hit?.sourceTime,
    isImg,
    vidSrc,
    vidReady,
    imgReady,
    isPlaying,
    shuttleSpeed,
    useStems,
    drawFrame,
  ])

  // On-demand redraw when paused, and 60fps WebGL redraw loop when playing
  useEffect(() => {
    if (!hit) {
      rendererRef.current?.clear()
      return
    }
    if (!isPlaying) {
      drawFrame()
      return
    }
    let rafId = 0
    const loop = () => {
      drawFrame()
      rafId = requestAnimationFrame(loop)
    }
    rafId = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(rafId)
  }, [isPlaying, hit, mergedColor, globalLutBypass, splitCompare, splitPos, vidReady, imgReady, drawFrame])

  const tr = hit ? evaluateClipTransform(hit.clip, hit.clipLocalTime) : null
  const anim = hit
    ? evaluateClipAnimation(hit.clip.animation, hit.clipLocalTime, clipDuration(hit.clip))
    : { opacity: 1, scale: 1, txPct: 0, tyPct: 0, blurPx: 0 }
  const scaleTotal = (tr?.scale ?? 1) * anim.scale
  const sx = (tr?.flip_horizontal ? -1 : 1) * scaleTotal
  const sy = scaleTotal
  const tx = (tr?.pos_x ?? 0) * 50 + anim.txPct
  const ty = (tr?.pos_y ?? 0) * 50 + anim.tyPct
  const rot = tr?.rotation ?? 0
  const op = (tr?.opacity ?? 1) * anim.opacity
  const blend = (hit?.clip.transform.blend_mode || 'normal') as React.CSSProperties['mixBlendMode']
  const fitMode = hit?.clip.transform.fit_mode || 'contain'
  const showBlurBg = Boolean(hit && mediaSrcReady && fitMode === 'blur_bg' && asset)

  return (
    <>
      <video
        ref={videoRef}
        playsInline
        preload="auto"
        crossOrigin="anonymous"
        onLoadedMetadata={(e) => syncMediaTime(e.currentTarget, latestRef.current.hit?.sourceTime ?? 0, true)}
        onLoadedData={() => {
          setVidReady(true)
          drawFrame()
          const cur = latestRef.current
          if (cur.isPlaying && cur.shuttleSpeed > 0 && cur.hit && !cur.isImg) {
            videoRef.current?.play().catch(() => {})
          }
        }}
        onCanPlay={() => {
          setVidReady(true)
          drawFrame()
          const cur = latestRef.current
          if (cur.isPlaying && cur.shuttleSpeed > 0 && cur.hit && !cur.isImg) {
            videoRef.current?.play().catch(() => {})
          }
        }}
        onSeeked={() => drawFrame()}
        className="fixed -left-[9999px] top-0 w-px h-px opacity-0 pointer-events-none"
      />
      <img
        ref={imageRef}
        alt=""
        crossOrigin="anonymous"
        onLoad={() => {
          setImgReady(true)
          drawFrame()
        }}
        onError={() => setImgReady(false)}
        className="fixed -left-[9999px] top-0 w-px h-px opacity-0 pointer-events-none"
      />
      <audio ref={vocalsRef} preload="auto" crossOrigin="anonymous" className="hidden"
        onLoadedMetadata={(e) => syncMediaTime(e.currentTarget, latestRef.current.hit?.sourceTime ?? 0, true)} />
      <audio ref={bgRef} preload="auto" crossOrigin="anonymous" className="hidden"
        onLoadedMetadata={(e) => syncMediaTime(e.currentTarget, latestRef.current.hit?.sourceTime ?? 0, true)} />

      {showBlurBg && asset && (
        <div
          style={{
            zIndex,
            backgroundImage:
              isImg && imgSrc
                ? `url(${imgSrc})`
                : asset.thumbnail_url
                  ? `url(${resolveApiUrl(asset.thumbnail_url)})`
                  : undefined,
            backgroundSize: 'cover',
            backgroundPosition: 'center',
            filter: 'blur(26px) brightness(0.68)',
            transform: 'scale(1.12)',
          }}
          className="absolute inset-0 pointer-events-none overflow-hidden"
        />
      )}

      <div
        onMouseDown={hit ? onMouseDown : undefined}
        className={`absolute inset-0 flex items-center justify-center ${
          hit && frameReady ? (onMouseDown ? 'pointer-events-auto cursor-move' : 'pointer-events-none') : 'pointer-events-none invisible'
        }`}
        style={{
          zIndex,
          opacity: hit && mediaSrcReady ? op : 0,
          mixBlendMode: blend,
          filter: anim.blurPx > 0.2 ? `blur(${anim.blurPx.toFixed(1)}px)` : undefined,
          transform: `translate(${tx}%, ${ty}%) scaleX(${sx}) scaleY(${sy}) rotate(${rot}deg)`,
        }}
      >
        <canvas
          ref={canvasRef}
          className={`w-full h-full ${fitMode === 'cover' ? 'object-cover' : 'object-contain'} rounded ${
            selected
              ? 'ring-2 ring-[#00D4DA] shadow-2xl'
              : scaleTotal < 0.98 && onMouseDown
                ? 'ring-1 ring-white/20 shadow-2xl'
                : ''
          }`}
        />
      </div>
    </>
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
  const singleDur = audioDuration(bgm)
  const spd = singleDur > 0 ? (s1 - s0) / singleDur : 1
  const effectiveDur = bgm.loop ? Math.max(singleDur, totalDuration - bgm.timeline_start) : singleDur
  const active =
    !bgm.disabled && singleDur > 0 && playhead >= bgm.timeline_start && playhead < bgm.timeline_start + effectiveDur
  const local = Math.max(0, playhead - bgm.timeline_start)
  const loopIndex = bgm.loop && singleDur > 0 ? Math.floor(local / singleDur) : 0
  const lastLoop = useRef(0)
  const targetT = Math.min(s1, s0 + (local - loopIndex * singleDur) * spd)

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

    syncMediaTime(el, targetT, !isPlaying || el.paused || lastLoop.current !== loopIndex)
    lastLoop.current = loopIndex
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
    local,
    targetT,
    loopIndex,
    effectiveDur,
    spd,
    trackVolume,
    trackPan,
    masterVolume,
  ])

  return <audio ref={aRef} preload="auto" crossOrigin="anonymous" className="hidden"
    onLoadedMetadata={(e) => active && syncMediaTime(e.currentTarget, targetT, true)} />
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
  const dur = audioDuration(vo)
  const spd = dur > 0 ? (s1 - s0) / dur : 1
  const active = !vo.disabled && playhead >= vo.timeline_start && playhead < vo.timeline_start + dur
  const local = Math.max(0, playhead - vo.timeline_start)
  const targetT = Math.min(s1, s0 + local * spd)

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

    syncMediaTime(el, targetT, !isPlaying || el.paused)
    if (isPlaying && shuttleSpeed > 0) el.play().catch(() => {})
    else el.pause()
  }, [active, muted, local, targetT, isPlaying, shuttleSpeed, vo, dur, spd, trackVolume, trackPan, masterVolume])

  return <audio ref={aRef} preload="auto" crossOrigin="anonymous" className="hidden"
    onLoadedMetadata={(e) => active && syncMediaTime(e.currentTarget, targetT, true)} />
}

export const PreviewPlayer: React.FC<{onImport:()=>void}> = ({onImport}) => {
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
    trackHidden,
    trackLocks,
    trackSolo,
    audioMixerOpen,
    trackPointPickMode,
    removalBoxPickMode,
    pickedRemovalBox,
    showMaskGizmo,
    setPreviewMode,
    setSourcePlayhead,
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
    setRemovalBoxPickMode,
    setPickedRemovalBox,
    openCoverMaker,
    openCropModal,
    pushUndoSnapshot,
    updateClipTransform,
    updateClipMask,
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
  const previousClipId = useRef<string | undefined>()

  // Multi-track V2..V8 overlay canvas registry & ready flags (for cover export, scopes & transform handles!)
  const overlayCanvasMapRef = useRef<Map<string, HTMLCanvasElement>>(new Map())
  const [overlayReadyMap, setOverlayReadyMap] = useState<Record<string, boolean>>({})
  const handleOverlayCanvasMount = useCallback((track: string, canvas: HTMLCanvasElement | null) => {
    if (canvas) overlayCanvasMapRef.current.set(track, canvas)
    else overlayCanvasMapRef.current.delete(track)
  }, [])
  const handleOverlayReadyChange = useCallback((track: string, ready: boolean) => {
    setOverlayReadyMap((prev) => (prev[track] === ready ? prev : { ...prev, [track]: ready }))
  }, [])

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
    voiceFx: VoiceFxProcessor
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
  const [barDrag, setBarDrag] = useState<{
    mode: 'in' | 'out' | 'scrub'
    asset: MediaAsset
    duration: number
    clip: TimelineClip | null
    base: ProjectState
  } | null>(null)
  const [vuLevel, setVuLevel] = useState<{ l: number; r: number }>({ l: 0, r: 0 })

  // Direct on-canvas drag, 4-corner scale & rotation knob interaction state
  const [canvasDrag, setCanvasDrag] = useState<{
    clipId: string
    track: string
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
    scaleDirection?: number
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
  const overlayTextEdited = useRef(false)
  const [snapGuide, setSnapGuide] = useState<{ x: boolean; y: boolean }>({ x: false, y: false })

  // Jianying Skimmer (预览轴): scrub preview live on hover without moving playhead
  const displayTime =
    previewMode === 'timeline' && skimmerEnabled && skimmerTime !== null && !isPlaying
      ? skimmerTime
      : playhead

  const totalDuration = useMemo(
    () => (project ? getTimelineDuration(project.clips, project) : 0),
    [project],
  )
  const effectiveTime = previewSampleTime(displayTime, totalDuration, project?.fps || 30)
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

  const v1Hidden = previewMode === 'timeline' && Boolean(trackHidden['V1'])
  const activeHit = useMemo(
    () => (project && previewMode === 'timeline' && !v1Hidden ? findActiveV1AtTime(project.clips, effectiveTime) : null),
    [project, previewMode, effectiveTime, v1Hidden],
  )
  const activeClip = previewMode === 'timeline' ? activeHit?.clip ?? null : null

  const activeOverlayHits = useMemo(() => {
    if (!project || previewMode !== 'timeline') return []
    return findActiveVideoOverlaysAtTime(project.clips, effectiveTime).filter(
      (h) => !trackHidden[h.clip.track] && !(h.clip.track === 'V2' && trackMuted.V2),
    )
  }, [project, previewMode, effectiveTime, trackHidden, trackMuted.V2])

  const activeOverlayByTrack = useMemo(() => {
    const m = new Map<string, ActiveClipHit>()
    for (const h of activeOverlayHits) m.set(h.clip.track, h)
    return m
  }, [activeOverlayHits])

  // Keep one persistent WebGL layer mounted per used V2..V8 track so cuts never recreate WebGL contexts
  const usedOverlayTracks = useMemo(() => {
    if (!project || previewMode !== 'timeline') return [] as string[]
    const set = new Set<string>()
    for (const c of project.clips) {
      if (c.track !== 'V1' && !c.disabled) set.add(c.track)
    }
    return Array.from(set).sort((a, b) => videoTrackRank(a) - videoTrackRank(b))
  }, [project, previewMode])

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
      (ef) => !ef.disabled && effectiveTime >= ef.timeline_start && effectiveTime < ef.timeline_start + ef.duration,
    )
  }, [project, previewMode, trackHidden, effectiveTime])

  const activeStickers = useMemo(() => {
    if (!project || previewMode !== 'timeline' || trackHidden['STK']) return []
    return (project.sticker_clips || []).filter(
      (st) => !st.disabled && effectiveTime >= st.timeline_start && effectiveTime < st.timeline_start + st.duration,
    )
  }, [project, previewMode, trackHidden, effectiveTime])

  const activeAsset = useMemo(() => {
    if (!project) return null
    if (previewMode === 'source') {
      return project.assets.find((a) => a.id === sourcePreviewAssetId) ?? null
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
              effectiveTime < s.end &&
              !trackMuted[`T${s.track_index + 1}`] && !trackHidden[`T${s.track_index + 1}`],
          )
        : [],
    [previewMode, mappedSubtitles, effectiveTime, trackMuted, trackHidden],
  )

  const activeOverlays = useMemo(() => {
    if (!project || previewMode !== 'timeline' || trackMuted.OV || trackHidden.OV) return []
    return (project.text_overlays || []).filter(
      (o) => effectiveTime >= o.timeline_start && effectiveTime < o.timeline_start + o.duration,
    )
  }, [project, previewMode, effectiveTime, trackMuted.OV, trackHidden.OV])

  const activeVoiceover = useMemo(() => {
    if (!project || previewMode !== 'timeline') return null
    return (
      (project.voiceover_clips || []).find((v) => {
        if (v.disabled) return false
        return playhead >= v.timeline_start && playhead < v.timeline_start + audioDuration(v)
      }) ?? null
    )
  }, [project, previewMode, playhead])

  const transition = useMemo(() => project ? transitionSample(project.clips, activeHit) : null, [project, activeHit])
  const hasTransition = useMemo(() => project?.clips.some(c => c.track === 'V1' &&
    !c.disabled && (c.is_compound || (c.transition_in && c.transition_in.type !== 'none'))), [project])
  const outgoing = transition?.outgoing
  const outgoingAsset = outgoing ? project?.assets.find((a) => a.id === outgoing.clip.asset_id) : null
  const mainAudioMuted = Boolean(trackHidden.V1_AUDIO || trackMuted.V1_AUDIO ||
    (Object.values(trackSolo).some(Boolean) && !trackSolo.V1_AUDIO))
  const transitionVisual = useMemo(() => {
    if (!transition || !activeClip?.transition_in) {
      return { opacity: 1, fadeBlack: 0, fadeWhite: 0, scaleMul: 1, txPct: 0, clipPath: undefined as string | undefined }
    }
    const tr = activeClip.transition_in
    const p = transition.progress
    if (!transition.outgoing || tr.type === 'fadeblack' || tr.type === 'fadewhite') {
      const white = tr.type === 'fadewhite'
      const amount = transition.outgoing ? 1 - Math.abs(2 * p - 1) : 1 - p
      return { opacity: transition.outgoing && p < 0.5 ? 0 : 1, fadeBlack: white ? 0 : amount,
        fadeWhite: white ? amount : 0, scaleMul: 1, txPct: 0, clipPath: undefined }
    }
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
      return { opacity: p, fadeBlack: 0, fadeWhite: 0, scaleMul: 0.78 + 0.22 * p, txPct: 0, clipPath: undefined }
    }
    if (tr.type === 'slideright') {
      return { opacity: 1, fadeBlack: 0, fadeWhite: 0, scaleMul: 1, txPct: -(1 - p) * 100, clipPath: undefined }
    }
    if (tr.type === 'slideleft') {
      return { opacity: 1, fadeBlack: 0, fadeWhite: 0, scaleMul: 1, txPct: (1 - p) * 100, clipPath: undefined }
    }
    return { opacity: p, fadeBlack: 0, fadeWhite: 0, scaleMul: 1, txPct: 0, clipPath: undefined }
  }, [transition, activeClip])

  // Keep the canvas, clip transforms and decoder on the same render's sample.
  // Reading the store again inside RAF can combine the next clip with the previous decoder.
  const currentFrame = useRef({ activeAsset, activeHit, activeColor, globalLutBypass, splitCompare, splitPos })
  currentFrame.current = { activeAsset, activeHit, activeColor, globalLutBypass, splitCompare, splitPos }
  const drawCurrentFrame = useCallback(() => {
    const renderer = rendererRef.current
    if (!renderer) return
    const { activeAsset: asset, activeHit: hit, activeColor: color, globalLutBypass: bypass,
      splitCompare: compare, splitPos: position } = currentFrame.current
    if (!asset) {
      renderer.clear()
      return
    }
    const media = asset.media_type === 'image' ? imageRef.current : videoRef.current
    if (!media) return
    if (media instanceof HTMLVideoElement) {
      if (media.seeking || media.readyState < 2 || !media.videoWidth) return
    } else if (!media.complete || !media.naturalWidth) return
    renderer.renderFrame(
      media,
      color,
      bypass,
      compare,
      position,
      hit ? evaluateMaskAtLocalTime(hit.clip.mask, hit.clipLocalTime) : undefined,
      hit?.clip.chroma_key,
      Boolean(asset.alpha_packed),
      hit?.clip.transform.crop,
    )
  }, [])

  // Permanently mounted WebGL LUT renderer for V1
  useEffect(() => {
    if (canvasRef.current) {
      rendererRef.current = new WebGLLutRenderer(canvasRef.current)
      registerPreviewCanvas(canvasRef.current)
    }
    return () => {
      registerPreviewCanvas(null)
      rendererRef.current?.dispose()
      rendererRef.current = null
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

  const isActiveImage = activeAsset?.media_type === 'image'
  const imageSrc = isActiveImage
    ? resolveApiUrl(
        activeAsset?.image_url ||
          (project && activeAsset ? `/api/projects/${project.id}/assets/${activeAsset.id}/image` : null) ||
          activeAsset?.thumbnail_url,
      )
    : ''
  const proxySrc = isActiveImage ? '' : resolveApiUrl(activeAsset?.proxy_url)
  const mediaSrcReady = isActiveImage ? Boolean(imageSrc) : Boolean(proxySrc)
  const frameReady = isActiveImage ? imageReady : videoReady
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
        audioFxRef.current?.voiceFx.dispose()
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
    const wind = previewMode === 'timeline' && !audioAbBypass ? activeClip?.audio.wind_reduction ?? 0 : 0
    const strength = enhanceOn ? Math.max(0.1, activeClip?.audio.voice_enhance_strength ?? 0.7) : 0
    const voiceFxPreset = previewMode === 'timeline' && activeClip ? activeClip.audio.voice_fx || 'none' : 'none'
    const pitch = previewMode === 'timeline' ? activeClip?.audio.pitch_semitones ?? 0 : 0
    const deess = previewMode === 'timeline' ? activeClip?.audio.deess_strength ?? 0 : 0
    const voiceFxOn = !audioAbBypass && (voiceFxPreset !== 'none' || pitch !== 0 || deess > 0)
    const needFx =
      isPlaying ||
      denoiseOn ||
      wind > 0 ||
      enhanceOn ||
      voiceFxOn ||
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
        const voiceFx = new VoiceFxProcessor(ctx)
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
        comp.connect(voiceFx.input)
        voiceFx.output.connect(v1Gain)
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
          voiceFx,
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
      fx.hp.frequency.value = Math.max(denoiseOn ? 85 + denoiseStr * 45 : 20, wind > 0 ? 65 + wind * 115 : 20)
      fx.lp.frequency.value = denoiseOn ? Math.max(6500, 14000 - denoiseStr * 5500) : 20000
      fx.lowEq.gain.value = 2.2 * strength - wind * 4
      fx.highEq.gain.value = 3.2 * strength
      fx.comp.threshold.value = enhanceOn ? -18 : -1
      fx.comp.ratio.value = enhanceOn ? 2 + strength * 2 : 1
      fx.voiceFx.applyPreset(voiceFxPreset, audioAbBypass, pitch, deess)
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
    if (transition?.outgoing) env *= transition.progress
    if (muteSpeed || mainAudioMuted) {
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
  }, [
    previewMode,
    activeClip,
    activeHit,
    mainAudioMuted,
    transition,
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

  const previewFps = (previewMode === 'source' && activeAsset?.fps) || project?.fps || 30
  const targetSourceTime = previewMode === 'source'
    ? previewSampleTime(sourcePlayhead, sourcePlayhead === sourceOut ? sourceOut : sourceMonitorDuration(activeAsset), previewFps)
    : activeHit?.sourceTime ?? 0

  // Two adjacent clips can share a URL while skipping just a few source frames.
  useEffect(() => {
    const cut = previousClipId.current !== activeClip?.id
    previousClipId.current = activeClip?.id
    if (!activeAsset || isActiveImage) return
    const exact = cut || !isPlaying || shuttleSpeed < 0 || barDrag !== null
    syncMediaTime(videoRef.current, targetSourceTime, exact)
    if (useStems && shuttleSpeed > 0) {
      syncMediaTime(vocalsAudioRef.current, targetSourceTime, exact || !!vocalsAudioRef.current?.paused)
      syncMediaTime(bgAudioRef.current, targetSourceTime, exact || !!bgAudioRef.current?.paused)
    }
  }, [activeAsset, activeClip?.id, targetSourceTime, isPlaying, shuttleSpeed, barDrag, useStems, videoReady, isActiveImage])

  // Play / Pause V1 HTML media elements (V2..V8 tracks play independently in OverlayVideoTrackLayer!)
  useEffect(() => {
    const vid = videoRef.current
    const va = vocalsAudioRef.current
    const ba = bgAudioRef.current

    if (isPlaying && shuttleSpeed > 0 && activeAsset && !v1Hidden) {
      if (!isActiveImage) vid?.play().catch(() => {})
      else vid?.pause()
      if (useStems) {
        va?.play().catch(() => {})
        ba?.play().catch(() => {})
      } else {
        va?.pause()
        ba?.pause()
      }
    } else {
      vid?.pause()
      va?.pause()
      ba?.pause()
    }
  }, [
    isPlaying,
    shuttleSpeed,
    activeAsset?.id,
    activeHit?.clip.id,
    v1Hidden,
    useStems,
    videoReady,
    isActiveImage,
  ])

  useEffect(() => {
    drawCurrentFrame()
  }, [activeHit, activeAsset, activeColor, targetSourceTime, globalLutBypass, splitCompare, splitPos, videoReady,
    imageReady, drawCurrentFrame])

  // Advance the transport. Rendering is tied to the resolved frame above.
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
      const dt = Math.max(0, Math.min(0.1, (now - lastTs) / 1000))
      lastTs = now

      const st = useEditorStore.getState()
      const proj = st.project

      if (!st.isPlaying) return
      const source = st.previewMode === 'source'
      const asset = source ? proj?.assets.find((a) => a.id === st.sourcePreviewAssetId) : null
      const end = source ? Math.min(sourceMonitorDuration(asset), st.sourceOut)
        : proj ? getTimelineDuration(proj.clips, proj) : 0
      const start = source ? st.sourceIn : 0
      const rate = st.shuttleSpeed || 1
      const next = (source ? st.sourcePlayhead : st.playhead) + dt * rate
      const seek = source ? st.setSourcePlayhead : st.setPlayhead
      if (end <= start || (rate > 0 ? next >= end : next <= start)) {
        seek(rate > 0 ? end : start)
        st.setIsPlaying(false)
        return
      }
      seek(next)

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
  }, [isPlaying])

  // Direct On-Canvas Move, 4-Corner Scale & Rotation Handle
  useEffect(() => {
    if (!canvasDrag) return
    let moved = false
    const onMove = (e: MouseEvent) => {
      const rect = stageRef.current?.getBoundingClientRect()
      if (!rect || useEditorStore.getState().trackLocks[canvasDrag.track]) return
      const dx = e.clientX - canvasDrag.startX
      const dy = e.clientY - canvasDrag.startY
      if (!moved) {
        if (Math.hypot(dx, dy) < 2) return
        pushUndoSnapshot()
        moved = true
      }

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
        const delta = (canvasDrag.scaleDirection ?? 1) * (dx + dy) / Math.max(120, rect.width * 0.7)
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
    window.addEventListener('blur', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onUp)
    }
  }, [canvasDrag, pushUndoSnapshot, updateClipTransform])

  // Direct On-Canvas Drag / Scale / Rotate for Text Overlays & Stickers
  useEffect(() => {
    if (!itemDrag) return
    let moved = false
    const onMove = (e: MouseEvent) => {
      const rect = stageRef.current?.getBoundingClientRect()
      if (!rect || useEditorStore.getState().trackLocks[itemDrag.kind === 'sticker' ? 'STK' : 'OV']) return
      const dx = e.clientX - itemDrag.startX
      const dy = e.clientY - itemDrag.startY
      if (!moved) {
        if (Math.hypot(dx, dy) < 2) return
        pushUndoSnapshot()
        moved = true
      }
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
    window.addEventListener('blur', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onUp)
    }
  }, [itemDrag, pushUndoSnapshot, updateStickerClip, updateTextOverlay])

  // Decide which visible clip is interactively controlled on canvas across ALL tracks (V1..V8)!
  const interactiveHit = useMemo(() => {
    if (previewMode !== 'timeline') return null
    if (selectedClipId) {
      const selOv = activeOverlayHits.find((h) => h.clip.id === selectedClipId)
      if (selOv) return selOv
      if (activeHit && activeHit.clip.id === selectedClipId) return activeHit
    }
    return activeOverlayHits.length > 0 ? activeOverlayHits[activeOverlayHits.length - 1] : activeHit
  }, [previewMode, selectedClipId, activeOverlayHits, activeHit])
  const interactiveClip = interactiveHit?.clip ?? null
  const canEditClip = Boolean(interactiveClip && !trackLocks[interactiveClip.track] &&
    project?.clips.some((c) => c.id === interactiveClip.id))

  const trimTargetClip = previewMode !== 'timeline' ? null : barDrag?.clip
    ? project?.clips.find((clip) => clip.id === barDrag.clip?.id) ?? null
    : interactiveClip
  const trimTargetAsset = useMemo(() => {
    if (!project) return null
    if (previewMode === 'source') return activeAsset
    return trimTargetClip ? project.assets.find((a) => a.id === trimTargetClip.asset_id) ?? null : null
  }, [project, previewMode, activeAsset, trimTargetClip])

  const focusedColor: ColorSettings = useMemo(() => {
    if (previewMode === 'timeline' && interactiveClip) {
      return mergeAdjustmentColor(interactiveClip.color, activeAdjustment?.color)
    }
    return activeColor
  }, [previewMode, interactiveClip, activeAdjustment, activeColor])

  const hasAnyVisibleClip =
    previewMode === 'source'
      ? Boolean(activeAsset)
      : Boolean((activeAsset && !v1Hidden) || activeOverlayHits.length > 0)

  const interactiveFrameReady = useMemo(() => {
    if (previewMode === 'source') return frameReady
    if (!interactiveClip) return false
    if (interactiveClip.track === 'V1') return frameReady
    return Boolean(overlayReadyMap[interactiveClip.track])
  }, [previewMode, interactiveClip, frameReady, overlayReadyMap])

  const anyVisibleFrameReady = useMemo(() => {
    if (previewMode === 'source') return frameReady
    if (activeAsset && !v1Hidden && frameReady) return true
    return activeOverlayHits.some((h) => Boolean(overlayReadyMap[h.clip.track]))
  }, [previewMode, activeAsset, v1Hidden, frameReady, activeOverlayHits, overlayReadyMap])

  // Keep ColorScopesCanvas bound to the focused visible canvas (V1 OR V2..V8 when V1 is empty/unselected!)
  useEffect(() => {
    if (previewMode === 'timeline' && interactiveClip && interactiveClip.track !== 'V1') {
      const ovC = overlayCanvasMapRef.current.get(interactiveClip.track)
      if (ovC) {
        registerPreviewCanvas(ovC)
        return
      }
    }
    if (canvasRef.current) registerPreviewCanvas(canvasRef.current)
  }, [previewMode, interactiveClip?.id, interactiveClip?.track, overlayReadyMap])

  const beginBarDrag = (event: React.MouseEvent, mode: 'scrub' | 'in' | 'out') => {
    if (event.button !== 0 || !trimTargetAsset || !project) return
    event.stopPropagation()
    if (mode !== 'scrub' && trimTargetClip && !canEditClip) return
    setIsPlaying(false)
    useEditorStore.getState().setSkimmerTime(null)
    setBarDrag({ mode, asset: trimTargetAsset, duration: assetDur, clip: trimTargetClip, base: project })
    if (mode !== 'scrub') return
    const rect = event.currentTarget.getBoundingClientRect()
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)))
    const source = ratio * assetDur
    if (trimTargetClip) setPlayhead(filmstripTime(trimTargetClip, source, previewFps))
    else setSourcePlayhead(source)
  }

  // Keep the gesture bound to the original clip even if the cursor crosses an overlay or cut.
  useEffect(() => {
    if (!barDrag) return
    const { mode, clip, asset, duration } = barDrag
    let edited = false
    const onMove = (e: MouseEvent) => {
      const el = trimBarRef.current
      const st = useEditorStore.getState()
      if (!el || !st.project || st.project.id !== barDrag.base.id || duration <= 0) return
      const rect = el.getBoundingClientRect()
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)))
      const source = ratio * duration
      if (!clip) {
        if (st.previewMode !== 'source' || st.sourcePreviewAssetId !== asset.id) return
        if (mode === 'in') st.setSourceIn(source)
        if (mode === 'out') st.setSourceOut(source)
        const updated = useEditorStore.getState()
        st.setSourcePlayhead(mode === 'in' ? updated.sourceIn : mode === 'out' ? updated.sourceOut : source)
        return
      }
      if (st.previewMode !== 'timeline') return
      const fps = st.project.fps || 30
      if (mode === 'scrub') {
        st.setPlayhead(filmstripTime(clip, source, fps))
        return
      }
      const current = st.project.clips.find((c) => c.id === clip.id)
      if (!current || st.trackLocks[current.track]) return
      const { start, end } = filmstripTrim(clip, source, mode, fps, duration)
      if (start === current.source_start && end === current.source_end) return
      st.trimClip(clip.id, start, end, edited, clip, barDrag.base)
      edited ||= useEditorStore.getState().project !== st.project
      const next = useEditorStore.getState().project?.clips.find((c) => c.id === clip.id)
      if (next) st.setPlayhead(mode === 'in' ? next.timeline_start : filmstripTime(next, next.source_end, fps))
    }
    const onUp = () => setBarDrag(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onUp)
    }
  }, [barDrag])

  const handleStagePointer = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingSplit || !stageRef.current) return
    const rect = stageRef.current.getBoundingClientRect()
    setSplitPos((e.clientX - rect.left) / Math.max(1, rect.width))
  }

  const startCanvasMove = (e: React.MouseEvent, clip = interactiveClip) => {
    if (!clip || e.button !== 0 || trackLocks[clip.track] || draggingSplit || splitCompare ||
      !project?.clips.some((c) => c.id === clip.id)) return
    e.stopPropagation()
    setIsPlaying(false)
    selectClip(clip.id)
    setCanvasDrag({
      clipId: clip.id,
      track: clip.track,
      mode: 'move',
      startX: e.clientX,
      startY: e.clientY,
      origPosX: clip.transform.pos_x,
      origPosY: clip.transform.pos_y,
      origScale: clip.transform.scale,
      origRotation: clip.transform.rotation || 0,
    })
  }

  const startCanvasScale = (e: React.MouseEvent, clip = interactiveClip, scaleDirection = 1) => {
    if (!clip || e.button !== 0 || !canEditClip) return
    e.stopPropagation()
    setIsPlaying(false)
    selectClip(clip.id)
    setCanvasDrag({
      clipId: clip.id,
      track: clip.track,
      scaleDirection,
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
    if (!clip || !stageRef.current || e.button !== 0 || !canEditClip) return
    e.stopPropagation()
    setIsPlaying(false)
    selectClip(clip.id)
    const rect = stageRef.current.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const startAngle = (Math.atan2(e.clientY - cy, e.clientX - cx) * 180) / Math.PI
    setCanvasDrag({
      clipId: clip.id,
      track: clip.track,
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

  const focusedClipForBadges = interactiveClip ?? activeClip
  const audioModeBadge =
    focusedClipForBadges?.audio.mode === 'vocals_only'
      ? { text: '仅保留人声', cls: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40' }
      : focusedClipForBadges?.audio.mode === 'background_only'
        ? { text: '仅保留背景', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40' }
        : focusedClipForBadges?.audio.mode === 'custom'
          ? {
              text: `人声${Math.round(focusedClipForBadges.audio.vocals_volume * 100)}% · 背景${Math.round(focusedClipForBadges.audio.background_volume * 100)}%`,
              cls: 'bg-violet-500/20 text-violet-300 border-violet-500/40',
            }
          : { text: '原声', cls: 'bg-zinc-800 text-zinc-300 border-zinc-700' }

  const assetDur = barDrag?.duration ?? Math.max(sourceMonitorDuration(trimTargetAsset),
    trimTargetAsset?.media_type === 'image' ? trimTargetClip?.source_end ?? 0 : 0)
  const rangeStart = previewMode === 'source' ? sourceIn : trimTargetClip?.source_start ?? 0
  const rangeEnd = previewMode === 'source' ? sourceOut : trimTargetClip?.source_end ?? assetDur
  const trimCurSourceTime =
    previewMode === 'source' ? sourcePlayhead : interactiveHit ? interactiveHit.sourceTime : targetSourceTime
  const startPct = Math.max(0, Math.min(100, (rangeStart / (assetDur || 1)) * 100))
  const endPct = Math.max(startPct, Math.min(100, (rangeEnd / (assetDur || 1)) * 100))
  const curPct = Math.max(0, Math.min(100, (trimCurSourceTime / (assetDur || 1)) * 100))

  const moveFrame = (direction: -1 | 1) => {
    setIsPlaying(false)
    useEditorStore.getState().setSkimmerTime(null)
    if (previewMode === 'source') setSourcePlayhead(stepFrame(sourcePlayhead, direction, previewFps, assetDur))
    else setPlayhead(stepFrame(playhead, direction, previewFps, totalDuration))
  }

  // Evaluate live keyframed transforms + In/Out Animations for V1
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

  const isTransformModified =
    interactiveClip &&
    (Math.abs(interactiveClip.transform.pos_x) > 0.01 ||
      Math.abs(interactiveClip.transform.pos_y) > 0.01 ||
      Math.abs(interactiveClip.transform.rotation || 0) > 0.5 ||
      Math.abs(interactiveClip.transform.scale - 1) > 0.02)

  return (
    <section
      className={`vc-monitor ${
        previewFullscreen
          ? 'fixed inset-0 z-50 bg-[#0A0B0D]'
          : 'flex-1 min-w-0 h-full bg-[#0D0E10]'
      } flex flex-col select-none`}
    >
      {/* Monitor Top Bar */}
      <div className="vc-monitor-bar">
        <div className="flex items-center gap-2 min-w-0">
          <div className="vc-monitor-tabs">
            <button
              aria-pressed={previewMode==='timeline'}
              onClick={() => setPreviewMode('timeline')}
              className={`px-2 py-0.5 rounded text-[11px] font-medium transition ${
                previewMode === 'timeline'
                  ? 'bg-[#282C36] text-[#5ce5cb]'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              时间轴预览
            </button>
            <button
              aria-pressed={previewMode==='source'}
              onClick={() => setPreviewMode('source')}
              className={`px-2 py-0.5 rounded text-[11px] font-medium transition flex items-center gap-1 ${
                previewMode === 'source'
                  ? 'bg-amber-500/20 text-amber-300'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <span>素材预剪</span>
            </button>
          </div>

          {previewMode === 'timeline' && focusedClipForBadges && (
            <span title={audioModeBadge.text} className={`vc-monitor-badge px-1.5 py-0.5 rounded border text-[10px] ${audioModeBadge.cls}`}>
              {audioModeBadge.text}
            </span>
          )}

          {focusedColor.lut_id && focusedColor.lut_enabled && !globalLutBypass && (
            <span title={focusedColor.lut_id} className="vc-monitor-badge px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-[10px] truncate max-w-[140px]">
              LUT: {focusedColor.lut_id.replace('.cube', '').replace('Builtin_', '')}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {isTransformModified && interactiveClip && canEditClip && (
            <button
              onClick={() =>
                updateClipTransform(interactiveClip.id, {
                  pos_x: 0,
                  pos_y: 0,
                  rotation: 0,
                  scale: 1,
                })
              }
              className="flex items-center gap-1 px-1.5 py-1 rounded bg-[#1A1C21] border border-[#2A2D35] text-zinc-400 hover:text-white text-[10px]"
              title="重置画布位置与缩放"
            >
              <RotateCcw className="w-3 h-3" />
              <span>复位</span>
            </button>
          )}

          {previewMode === 'timeline' && interactiveClip && canEditClip && (
            <button
              onClick={() => openCropModal(interactiveClip.id)}
              className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] border transition ${
                trimTargetAsset?.media_type === 'image' ||
                (interactiveClip.transform.crop &&
                  (interactiveClip.transform.crop.top > 0.001 ||
                    interactiveClip.transform.crop.bottom > 0.001 ||
                    interactiveClip.transform.crop.left > 0.001 ||
                    interactiveClip.transform.crop.right > 0.001))
                  ? 'bg-[#5ce5cb]/20 border-[#5ce5cb]/60 text-[#5ce5cb] hover:bg-[#5ce5cb]/30 font-medium'
                  : 'bg-[#1A1C21] border-[#2A2D35] text-zinc-300 hover:text-[#5ce5cb] hover:border-[#5ce5cb]/50'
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
              if (!hasAnyVisibleClip) {
                showToast('请先在预览器加载视频或图片画面再制作封面', 'info')
                return
              }
              try {
                // Full-stage multi-track composite capture (aspect ratio + V1 + ALL V2..V8 overlays + cinema bars)
                const ar = project?.aspect_ratio || '16:9'
                const outW = ar === '9:16' ? 1080 : ar === '4:3' ? 1440 : 1920
                const outH = ar === '9:16' ? 1920 : 1080
                const comp = document.createElement('canvas')
                comp.width = outW
                comp.height = outH
                const ctx = comp.getContext('2d')
                if (!ctx) {
                  if (c) openCoverMaker(c.toDataURL('image/png'))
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

                const drawOverlay = (ovHit: ActiveClipHit, key = ovHit.clip.track) => {
                  const ovC = overlayCanvasMapRef.current.get(key)
                  if (!ovC || ovC.width <= 0 || ovC.height <= 0) return
                  const ovEff = evaluateClipTransform(ovHit.clip, ovHit.clipLocalTime)
                  const ovAn = evaluateClipAnimation(ovHit.clip.animation, ovHit.clipLocalTime, clipDuration(ovHit.clip))
                  const ovSc = (ovEff.scale ?? 1) * ovAn.scale
                  drawLayer(
                    ovC,
                    ovHit.clip.transform.fit_mode || 'contain',
                    (ovEff.pos_x ?? 0) * 50 + ovAn.txPct,
                    (ovEff.pos_y ?? 0) * 50 + ovAn.tyPct,
                    (ovEff.flip_horizontal ? -1 : 1) * ovSc,
                    ovSc,
                    ovEff.rotation ?? 0,
                    (ovEff.opacity ?? 1) * ovAn.opacity,
                  )
                }

                if (outgoing) drawOverlay(outgoing, 'V1-out')
                if (c && activeAsset && !v1Hidden && c.width > 0 && c.height > 0) {
                  if (activeClip?.transform.fit_mode === 'blur_bg') {
                    ctx.save()
                    ctx.filter = 'blur(26px) brightness(0.75)'
                    drawLayer(c, 'cover', 0, 0, 1.08, 1.08, 0, transitionVisual.opacity)
                    ctx.restore()
                  }
                  drawLayer(c, activeClip?.transform.fit_mode || 'contain', v1Tx, v1Ty, v1FlipX, v1ScaleY, v1Rot, v1Op)
                }
                if (transitionVisual.fadeBlack || transitionVisual.fadeWhite) {
                  ctx.fillStyle = transitionVisual.fadeBlack ? '#000' : '#fff'
                  ctx.globalAlpha = transitionVisual.fadeBlack || transitionVisual.fadeWhite
                  ctx.fillRect(0, 0, outW, outH)
                  ctx.globalAlpha = 1
                }
                for (const ovHit of activeOverlayHits) drawOverlay(ovHit)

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
            className="flex items-center gap-1 px-2 py-1 rounded text-[11px] border bg-[#1A1C21] border-[#2A2D35] text-zinc-300 hover:text-[#5ce5cb] hover:border-[#5ce5cb]/50 transition"
            title="截取当前全画面合成帧制作 Vlog 高清封面图"
          >
            <Camera className="w-3 h-3" />
            <span>做封面</span>
          </button>

          <button
            title={globalLutBypass ? '恢复 LUT 调色' : '暂时关闭 LUT 调色' + (focusedColor.lut_id && focusedColor.lut_enabled ? ' · ' + focusedColor.lut_id : '')}
            aria-pressed={globalLutBypass}
            onClick={() => setGlobalLutBypass(!globalLutBypass)}
            className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] border transition ${
              globalLutBypass
                ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                : 'bg-[#1A1C21] border-[#2A2D35] text-zinc-300 hover:text-white'
            }`}
          >
            {globalLutBypass ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3 text-[#5ce5cb]" />}
            <span>{globalLutBypass ? '原灰片' : 'LUT 已开'}</span>
          </button>

          <button
            title="分屏对比原画与调色效果" aria-pressed={splitCompare}
            onClick={() => setSplitCompare(!splitCompare)}
            className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] border transition ${
              splitCompare
                ? 'bg-[#5ce5cb]/20 border-[#5ce5cb] text-[#5ce5cb]'
                : 'bg-[#1A1C21] border-[#2A2D35] text-zinc-300 hover:text-white'
            }`}
          >
            <Columns2 className="w-3 h-3" />
            <span>分屏对比</span>
          </button>

          <button
            onClick={() => setPreviewFullscreen(!previewFullscreen)}
            className="p-1 rounded bg-[#1A1C21] border border-[#2A2D35] text-zinc-300 hover:text-white transition"
            title="切换预览全屏 (Ctrl+Shift+F / ~)"
          >
            {previewFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* Main Stage + Broadcast Stereo VU Meter */}
      <div className="vc-stage">
        <div
          ref={stageRef}
          onPointerMove={handleStagePointer}
          onPointerUp={() => setDraggingSplit(false)}
          onPointerLeave={() => setDraggingSplit(false)}
          onDoubleClick={() => {
            if (interactiveClip && canEditClip && isTransformModified) {
              updateClipTransform(interactiveClip.id, {
                pos_x: 0,
                pos_y: 0,
                rotation: 0,
                scale: 1,
              })
            }
          }}
          className={`vc-picture relative bg-black overflow-hidden flex items-center justify-center ${aspectCls}`}
          style={{'--frame-aspect':project?.aspect_ratio === '9:16' ? 9/16 : project?.aspect_ratio === '4:3' ? 4/3 : 16/9} as React.CSSProperties}
        >
          {/* Off-screen V1 Media Elements */}
          <video
            ref={videoRef}
            playsInline
            preload="auto"
            crossOrigin="anonymous"
            onLoadedMetadata={(e) => syncMediaTime(e.currentTarget, targetSourceTime, true)}
            onLoadedData={() => {
              setVideoReady(true)
              drawCurrentFrame()
              const st = useEditorStore.getState()
              if (st.isPlaying && st.shuttleSpeed > 0 && activeAsset && !v1Hidden) {
                videoRef.current?.play().catch(() => {})
              }
            }}
            onSeeked={() => drawCurrentFrame()}
            onCanPlay={() => {
              setVideoReady(true)
              drawCurrentFrame()
              const st = useEditorStore.getState()
              if (st.isPlaying && st.shuttleSpeed > 0 && activeAsset && !v1Hidden) {
                videoRef.current?.play().catch(() => {})
              }
            }}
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
          <audio ref={vocalsAudioRef} preload="auto" crossOrigin="anonymous" className="hidden"
            onLoadedMetadata={(e) => syncMediaTime(e.currentTarget, targetSourceTime, true)} />
          <audio ref={bgAudioRef} preload="auto" crossOrigin="anonymous" className="hidden"
            onLoadedMetadata={(e) => syncMediaTime(e.currentTarget, targetSourceTime, true)} />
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

          {/* Reuse a single decoder for the outgoing side of all V1 overlaps. */}
          {previewMode === 'timeline' && hasTransition && (
            <div style={penLayer(outgoing?.clip.mask, outgoing?.clipLocalTime ?? 0, 0, project?.aspect_ratio)}>
              <OverlayVideoTrackLayer
                track="V1-out"
                projectId={project?.id}
                hit={outgoing ?? null}
                asset={outgoingAsset ?? null}
                adjustmentColor={activeAdjustment?.color}
                isPlaying={isPlaying}
                shuttleSpeed={shuttleSpeed}
                globalLutBypass={globalLutBypass}
                splitCompare={splitCompare}
                splitPos={splitPos}
                selected={false}
                zIndex={0}
                mutedByTrack={mainAudioMuted}
                trackVolume={(project?.track_volumes?.V1_AUDIO ?? 1) * (1 - (transition?.progress ?? 0))}
                masterVolume={project?.master_volume ?? 1}
                onCanvasMount={handleOverlayCanvasMount}
                onReadyChange={handleOverlayReadyChange}
              />
            </div>
          )}
          <div style={penLayer(activeClip?.mask, Math.max(0, effectiveTime - (activeClip?.timeline_start || 0)), 1,
            project?.aspect_ratio, previewMode === 'timeline' && !v1Hidden)}>
          {/* Blur-BG Backdrop when fit_mode === 'blur_bg' */}
          {previewMode === 'timeline' && !v1Hidden && activeClip?.transform.fit_mode === 'blur_bg' && activeAsset && (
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
                opacity: transitionVisual.opacity,
                transform: 'scale(1.12)',
              }}
            />
          )}

          {/* V1 Main WebGL Canvas (draggable in select mode, with WebGL crop + animation!) */}
          <canvas
            ref={canvasRef}
            onMouseDown={(e) => activeClip && !v1Hidden && startCanvasMove(e, activeClip)}
            className={`relative z-[1] w-full h-full ${
              activeClip?.transform.fit_mode === 'cover' ? 'object-cover' : 'object-contain'
            } ${activeAsset && !v1Hidden && mediaSrcReady && frameReady ? 'block' : 'invisible'} ${
              !splitCompare && previewMode === 'timeline' ? 'cursor-move' : ''
            }`}
            style={{
              opacity: v1Op,
              clipPath: v1ClipPath,
              filter: v1Anim.blurPx > 0.2 ? `blur(${v1Anim.blurPx.toFixed(1)}px)` : undefined,
              transform: `translate(${v1Tx}%, ${v1Ty}%) scaleX(${v1FlipX}) scaleY(${v1ScaleY}) rotate(${v1Rot}deg)`,
            }}
          />

          </div>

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

          {/* Unified First-Class Multi-Track Video/Image Overlay Layers (V2..V8 — Full WebGL LUT + Crop + Mask + Chroma + Alpha + Stems!) */}
          {previewMode === 'timeline' &&
            usedOverlayTracks.map((tr, idx) => {
              const hit = activeOverlayByTrack.get(tr) ?? null
              const ovAsset =
                hit && project ? project.assets.find((a) => a.id === hit.clip.asset_id) ?? null : null
              const anySolo = Object.values(trackSolo).some(Boolean)
              const mutedByTrack =
                Boolean(trackHidden[tr]) ||
                Boolean(trackMuted[tr]) ||
                (anySolo && !trackSolo[tr])
              const applySplitHere =
                splitCompare &&
                Boolean(hit) &&
                interactiveClip?.id === hit?.clip.id
              return (
                <div key={tr} style={penLayer(hit?.clip.mask, hit?.clipLocalTime ?? 0, 10 + idx, project?.aspect_ratio)}>
                <OverlayVideoTrackLayer
                  track={tr}
                  projectId={project?.id}
                  hit={hit}
                  asset={ovAsset}
                  adjustmentColor={activeAdjustment?.color}
                  isPlaying={isPlaying}
                  shuttleSpeed={shuttleSpeed}
                  globalLutBypass={globalLutBypass}
                  splitCompare={applySplitHere}
                  splitPos={splitPos}
                  selected={Boolean(hit && selectedClipId === hit.clip.id)}
                  zIndex={10 + idx}
                  mutedByTrack={mutedByTrack}
                  trackVolume={project?.track_volumes?.[tr] ?? 1.0}
                  masterVolume={project?.master_volume ?? 1.0}
                  onMouseDown={(e) => hit && startCanvasMove(e, hit.clip)}
                  onCanvasMount={handleOverlayCanvasMount}
                  onReadyChange={handleOverlayReadyChange}
                />
                </div>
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
          {previewMode === 'timeline' && interactiveClip && canEditClip && !splitCompare && interactiveFrameReady && (
            <div className="absolute inset-2 pointer-events-none z-20">
              {snapGuide.x && (
                <div className="absolute top-0 bottom-0 left-1/2 w-px bg-[#5ce5cb] shadow-[0_0_6px_#00D4DA]" />
              )}
              {snapGuide.y && (
                <div className="absolute left-0 right-0 top-1/2 h-px bg-[#5ce5cb] shadow-[0_0_6px_#00D4DA]" />
              )}
              {/* Top-Center On-Canvas Rotation Handle */}
              <div
                onMouseDown={(e) => startCanvasRotate(e, interactiveClip)}
                className="pointer-events-auto absolute top-1 left-1/2 -translate-x-1/2 flex flex-col items-center cursor-grab active:cursor-grabbing group"
                title="左右拖动自由旋转画面（靠近 0°/90°/180° 自动吸附）"
              >
                <div className="w-6 h-6 rounded-full bg-[#111318]/90 border-2 border-[#5ce5cb] text-[#5ce5cb] flex items-center justify-center text-[11px] font-bold shadow-lg group-hover:scale-110 transition">
                  ↻
                </div>
                {canvasDrag?.mode === 'rotate' && (
                  <span className="mt-1 px-1.5 py-0.5 rounded bg-black/85 border border-[#5ce5cb]/60 text-[10px] font-mono text-[#5ce5cb]">
                    {(interactiveClip.transform.rotation || 0).toFixed(1)}°
                  </span>
                )}
              </div>
              <div
                onMouseDown={(e) => startCanvasScale(e, interactiveClip)}
                className="pointer-events-auto absolute bottom-0 right-0 w-3.5 h-3.5 rounded-sm bg-[#5ce5cb] border-2 border-[#090B0E] cursor-nwse-resize shadow hover:scale-125 transition"
                title="拖动缩放当前画面（拖动画面移动位置，双击画布复位）"
              />
              <div
                onMouseDown={(e) => startCanvasScale(e, interactiveClip, -1)}
                className="pointer-events-auto absolute top-0 left-0 w-3 h-3 rounded-sm bg-[#5ce5cb]/80 border-2 border-[#090B0E] cursor-nwse-resize shadow hover:scale-125 transition"
                title="拖动缩放当前画面"
              />
            </div>
          )}

          {/* SVIP Wave-4: Interactive On-Canvas Mask Gizmo (Drag Center / Size / Rotate / Feather directly on canvas!) */}
          {previewMode === 'timeline' &&
            interactiveClip &&
            canEditClip &&
            showMaskGizmo &&
            interactiveClip.mask &&
            interactiveClip.mask.type !== 'none' &&
            !splitCompare &&
            !trackPointPickMode &&
            !removalBoxPickMode &&
            interactiveFrameReady && (
              <OnCanvasMaskGizmo
                stageRef={stageRef}
                mask={interactiveClip.mask}
                localTime={Math.max(0, effectiveTime - interactiveClip.timeline_start)}
                onStartDrag={pushUndoSnapshot}
                onChangeMask={(patch) => updateClipMask(interactiveClip.id, patch, true)}
              />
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
                onDoubleClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => {
                  e.stopPropagation()
                  if (e.button !== 0 || trackLocks.STK) return
                  setIsPlaying(false)
                  selectSticker(stk.id)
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
                  isSel ? 'ring-2 ring-[#5ce5cb] bg-[#5ce5cb]/10' : 'hover:ring-1 hover:ring-white/40'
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
                {isSel && !trackLocks.STK && (
                  <>
                    <div
                      onMouseDown={(e) => {
                        e.stopPropagation()
                        if (e.button !== 0) return
                        setIsPlaying(false)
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
                      className="absolute -bottom-1.5 -right-1.5 w-3 h-3 rounded-sm bg-[#5ce5cb] border border-[#090B0E] cursor-nwse-resize"
                      title="拖动缩放贴纸"
                    />
                    <div
                      onMouseDown={(e) => {
                        e.stopPropagation()
                        if (e.button !== 0) return
                        setIsPlaying(false)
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
                      className="absolute -top-5 left-1/2 -translate-x-1/2 w-4 h-4 rounded-full bg-[#111318] border border-[#5ce5cb] text-[#5ce5cb] text-[9px] flex items-center justify-center cursor-ew-resize"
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
            const isEditing = editingOverlayId === ov.id && !trackLocks.OV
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
                  e.stopPropagation()
                  if (isEditing || e.button !== 0 || trackLocks.OV) return
                  setIsPlaying(false)
                  selectOverlay(ov.id)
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
                  if (trackLocks.OV || isEditing) return
                  selectOverlay(ov.id)
                  overlayTextEdited.current = false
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
                } ${isSel ? 'ring-2 ring-[#5ce5cb]' : 'hover:ring-1 hover:ring-white/40'}`}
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
                      onChange={(e) => {
                        updateTextOverlay(ov.id, { text: e.target.value }, overlayTextEdited.current)
                        overlayTextEdited.current = true
                      }}
                      onBlur={() => setEditingOverlayId(null)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === 'Escape') setEditingOverlayId(null)
                      }}
                      className="bg-black/75 text-white px-1.5 py-0.5 rounded outline-none border border-[#5ce5cb] min-w-[120px]"
                    />
                  ) : (
                    <div>{ov.text}</div>
                  )}
                  {ov.subtext && !isEditing && (
                    <div className="text-[10px] font-normal opacity-85 mt-0.5">{ov.subtext}</div>
                  )}
                </div>
                {isSel && !isEditing && !trackLocks.OV && (
                  <>
                    <div
                      onMouseDown={(e) => {
                        e.stopPropagation()
                        if (e.button !== 0) return
                        setIsPlaying(false)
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
                      className="absolute -bottom-1.5 -right-1.5 w-3 h-3 rounded-sm bg-[#5ce5cb] border border-[#090B0E] cursor-nwse-resize"
                      title="拖动缩放花字"
                    />
                    <div
                      onMouseDown={(e) => {
                        e.stopPropagation()
                        if (e.button !== 0) return
                        setIsPlaying(false)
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
                      className="absolute -top-5 left-1/2 -translate-x-1/2 w-4 h-4 rounded-full bg-[#111318] border border-[#5ce5cb] text-[#5ce5cb] text-[9px] flex items-center justify-center cursor-ew-resize"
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
              预览轴 {formatFrameTime(skimmerTime, previewFps)}
            </div>
          )}

          {/* J/K/L Shuttle Rate Pill */}
          {isPlaying && shuttleSpeed !== 1 && (
            <div className="absolute bottom-3 right-3 bg-black/80 border border-[#5ce5cb]/60 px-2.5 py-1 rounded-full text-xs font-mono font-bold text-[#5ce5cb] pointer-events-none z-20">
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
              className="absolute inset-0 z-40 cursor-crosshair bg-cyan-500/10 border-2 border-dashed border-[#5ce5cb] flex items-start justify-center pt-3"
            >
              <div className="px-3 py-1 rounded-full bg-black/85 border border-[#5ce5cb] text-[#5ce5cb] text-xs font-medium flex items-center gap-1.5 shadow-lg">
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

          {/* Interactive On-Canvas Box Drawer for Video Object / Watermark Removal (消除笔/去水印) */}
          {removalBoxPickMode && (
            <div
              onMouseDown={(e) => {
                e.stopPropagation()
                e.preventDefault()
                const rect = stageRef.current?.getBoundingClientRect()
                if (!rect) return
                const sx = Math.max(0, Math.min(0.98, (e.clientX - rect.left) / Math.max(1, rect.width)))
                const sy = Math.max(0, Math.min(0.98, (e.clientY - rect.top) / Math.max(1, rect.height)))
                const onMove = (ev: MouseEvent) => {
                  const cx = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)))
                  const cy = Math.max(0, Math.min(1, (ev.clientY - rect.top) / Math.max(1, rect.height)))
                  const bx = Math.min(sx, cx)
                  const by = Math.min(sy, cy)
                  const bw = Math.max(0.02, Math.min(0.7, Math.abs(cx - sx)))
                  const bh = Math.max(0.02, Math.min(0.7, Math.abs(cy - sy)))
                  setPickedRemovalBox({
                    x: Math.round(bx * 1000) / 1000,
                    y: Math.round(by * 1000) / 1000,
                    w: Math.round(bw * 1000) / 1000,
                    h: Math.round(bh * 1000) / 1000,
                  })
                }
                const onUp = () => {
                  window.removeEventListener('mousemove', onMove)
                  window.removeEventListener('mouseup', onUp)
                }
                window.addEventListener('mousemove', onMove)
                window.addEventListener('mouseup', onUp)
              }}
              className="absolute inset-0 z-40 cursor-crosshair bg-fuchsia-500/5 border-2 border-dashed border-fuchsia-400/80 select-none"
            >
              {/* Current Selected Removal Box */}
              <div
                style={{
                  left: `${pickedRemovalBox.x * 100}%`,
                  top: `${pickedRemovalBox.y * 100}%`,
                  width: `${pickedRemovalBox.w * 100}%`,
                  height: `${pickedRemovalBox.h * 100}%`,
                }}
                className="absolute border-2 border-fuchsia-400 bg-fuchsia-500/25 shadow-[0_0_12px_rgba(232,121,249,0.55)] pointer-events-none"
              >
                <div className="absolute -top-5 left-0 px-1.5 py-0.5 rounded bg-fuchsia-600 text-white text-[10px] font-mono whitespace-nowrap">
                  消除区 {Math.round(pickedRemovalBox.w * 100)}% × {Math.round(pickedRemovalBox.h * 100)}%
                </div>
              </div>
              <div className="absolute top-3 left-1/2 -translate-x-1/2 px-3 py-1 rounded-full bg-black/85 border border-fuchsia-400 text-fuchsia-200 text-xs font-medium flex items-center gap-2 shadow-lg">
                <span>按住鼠标拖动框选要消除的水印 / 物体区域</span>
                <button
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    setRemovalBoxPickMode(null)
                    showToast('已确认消除区域，点击右侧「一键局部消除」即可执行', 'success')
                  }}
                  className="px-2 py-0.5 rounded bg-fuchsia-500 hover:bg-fuchsia-400 text-white text-[11px] font-semibold"
                >
                  完成框选
                </button>
              </div>
            </div>
          )}

          {/* Missing Media Offline Warning Pill */}
          {trimTargetAsset?.source_missing && (
            <div className="absolute top-2 left-2 z-30 px-2.5 py-1 rounded bg-red-950/90 border border-red-500/70 text-red-200 text-[11px] flex items-center gap-1.5 shadow-lg">
              <AlertTriangle className="w-3.5 h-3.5 text-red-400" />
              <span>原素材文件已脱机/移动，请在左侧素材库重新链接</span>
            </div>
          )}

          {/* Empty / Loading Overlay (V1 + V2..V8 multi-track aware!) */}
          {!hasAnyVisibleClip && (!project || totalDuration === 0 || previewMode === 'source') ? (
            <div className="vc-preview-empty">
              {project ? <>
                <svg className="vc-empty-art" viewBox="0 0 220 112" fill="none" aria-hidden="true">
                  <path d="M26 32V20Q26 15 31 15H47M173 15H189Q194 15 194 20V32M26 80V92Q26 97 31 97H47M173 97H189Q194 97 194 92V80" stroke="#455863" strokeWidth="2.5" strokeLinecap="round"/>
                  <path d="M48 76C67 56 72 38 85 51L108 69 139 42C148 34 161 57 172 67V84H48Z" fill="#22363D"/>
                  <circle cx="77" cy="35" r="9" fill="#64DCC6"/>
                  <path d="M48 73Q67 63 83 67L108 73Q118 77 138 69Q153 62 172 71V84H48Z" fill="#325653"/>
                  <path d="M48 81Q73 77 84 79T116 81Q154 74 172 78V86H48Z" fill="#3F776D"/>
                  <rect x="95" y="39" width="34" height="34" rx="17" fill="#122322" stroke="#70DFC6" strokeWidth="1.6"/>
                  <path d="M108 48.5L119 56 108 63.5Z" fill="#8BF1D9"/>
                </svg>
                <strong>{project.assets.length ? (previewMode==='source' ? '选择素材进行预剪' : '把素材拖到时间线') : '开始剪辑'}</strong>
                <span>{project.assets.length ? '从左侧素材库选择视频或图片' : '导入视频或照片，创建你的第一段剪辑'}</span>
                {project.assets.length ? <button className="vc-btn" onClick={() => {
                  setPreviewFullscreen(false)
                  useEditorStore.getState().setLeftTab('media')
                }}>
                  <Film size={15}/>查看素材库</button> : <button className="vc-primary" onClick={() => {
                    setPreviewFullscreen(false)
                    onImport()
                  }}>
                  <Plus size={17}/>导入素材</button>}
              </> : <span>正在连接本地引擎…</span>}
            </div>
          ) : hasAnyVisibleClip && !anyVisibleFrameReady ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/75 text-center text-zinc-300 px-4 space-y-1.5 pointer-events-none z-20">
              <div className="text-xs font-medium text-[#5ce5cb]">
                {trimTargetAsset?.media_type === 'image'
                  ? '正在加载高清图片预览...'
                  : !trimTargetAsset?.proxy_url
                    ? '正在生成流畅预览代理 (Proxy)...'
                    : '正在加载视频帧...'}
              </div>
              <div className="text-[11px] text-zinc-400">{trimTargetAsset?.name}</div>
            </div>
          ) : null}

          {/* Split-Screen Handle */}
          {splitCompare && hasAnyVisibleClip && anyVisibleFrameReady && (
            <>
              <div className="absolute top-2 left-2 bg-black/70 px-2 py-0.5 rounded text-[10px] text-zinc-300 pointer-events-none z-20">
                Log 原灰片
              </div>
              <div className="absolute top-2 right-2 bg-[#5ce5cb]/90 px-2 py-0.5 rounded text-[10px] text-[#090B0E] font-semibold pointer-events-none z-20">
                LUT 还原后
              </div>
              <div
                onPointerDown={() => setDraggingSplit(true)}
                style={{ left: `${splitPos * 100}%` }}
                className="absolute top-0 bottom-0 w-4 -ml-2 cursor-ew-resize flex items-center justify-center z-30"
              >
                <div className="w-5 h-5 rounded-full bg-[#5ce5cb] text-[#090B0E] flex items-center justify-center shadow-lg text-[10px] font-bold">
                  ⇄
                </div>
              </div>
            </>
          )}

          {/* Real-time Multi-Track Independent Subtitles Preview (Per-Track/Per-Seg Style + Word-Level Karaoke + Bilingual Style) */}
          <div className="absolute inset-0 pointer-events-none z-20" style={{ containerType: 'size' }}>
          {project?.subtitle_style.enabled &&
            !trackMuted.T && !trackHidden.T &&
            activeSubtitles.map((activeSubtitle) => {
              const trackKey = String(activeSubtitle.track_index ?? 0)
              const trackOv = project.subtitle_track_styles?.[trackKey] || project.subtitle_track_styles?.[`T${Number(trackKey) + 1}`] || {}
              const st: SubtitleStyle = {
                ...project.subtitle_style,
                ...trackOv,
                ...(activeSubtitle.style_override || {}),
              }
              const anim = st.animation || 'none'
              const hiColor = st.highlight_color || '#FFE047'
              const elapsed = effectiveTime - activeSubtitle.start
              const duration = Math.max(0.001, activeSubtitle.end - activeSubtitle.start)
              const popScale = anim === 'pop' ? 0.86 + 0.14 * Math.min(1, elapsed / Math.min(0.18, duration * 0.35)) : 1
              const chars = Array.from(activeSubtitle.text)
              // Match the export clock. Never replace edited words with stale ASR text.
              const compact = (text: string) => text.replace(/\s/g, '')
              const words = activeSubtitle.words || []
              const visible = compact(activeSubtitle.text)
              const wordMatch = words.length > 0 && compact(words.map(w => w.word).join('')) === visible
              const litCount = wordMatch
                ? words.reduce((n, w) => n + (w.start <= effectiveTime ? Array.from(compact(w.word)).length : 0), 0)
                : 1 + Math.floor(Array.from(visible).length * elapsed / duration)
              let letter = 0
              const scaled = (px: number) => `${px * 100 / 1080}cqh`
              const shadowParts: string[] = []
              if (st.outline_width > 0) {
                shadowParts.push(`0 0 ${scaled(st.outline_width * 1.5)} ${st.outline_color}`)
              }
              if (st.shadow_enabled !== false) {
                shadowParts.push(`0 2px 4px rgba(0,0,0,0.92)`)
              }
              const showSecondary = (st.secondary_enabled ?? true) && Boolean(activeSubtitle.secondary_text)
              const secPx = st.secondary_font_size || st.font_size * 0.72
              return (
                <div
                  key={`${activeSubtitle.id}_${activeSubtitle.start}`}
                  className="absolute inset-x-0 flex justify-center pointer-events-none z-20"
                  style={{
                    top: `${st.pos_y * 100}%`,
                    transform: `translateY(-${50 + 115 * activeSubtitle.track_index}%) scale(${popScale.toFixed(3)})`,
                  }}
                >
                  <span
                    className="rounded text-center leading-snug max-w-[90%] whitespace-pre-wrap break-words"
                    style={{
                      padding: `${scaled(10)} ${scaled(14)}`,
                      fontFamily: `"${st.font_family || 'Microsoft YaHei'}", sans-serif`,
                      fontWeight: st.bold === false ? 400 : 600,
                      fontStyle: st.italic ? 'italic' : 'normal',
                      letterSpacing: st.letter_spacing ? scaled(st.letter_spacing) : undefined,
                      color: st.color,
                      fontSize: scaled(st.font_size),
                      backgroundColor: st.bg_enabled ? st.bg_color : 'transparent',
                      textShadow: shadowParts.length ? shadowParts.join(', ') : 'none',
                    }}
                  >
                    <div>
                      {anim === 'karaoke'
                        ? chars.map((ch, idx) => {
                            if (ch.trim()) letter++
                            return <span key={idx} style={{ color: letter <= litCount ? hiColor : st.color }}>{ch}</span>
                          })
                        : anim === 'highlight'
                          ? splitEmphasis(activeSubtitle.text, st.highlight_terms)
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
                          fontSize: scaled(secPx),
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
        </div>

        {/* Pro Broadcast Stereo VU Meter */}
        <div
          className="vc-vu h-full max-h-[260px] w-5 bg-[#121318] border border-[#242730] rounded py-1.5 px-1 flex flex-col items-center justify-between shrink-0"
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

      {/* Preview In/Out Clip Range Trimmer Bar (supports V1 AND V2..V8 clips!) */}
      {trimTargetAsset && (
        <div className="vc-trim flex items-center gap-2.5 shrink-0" data-mode={previewMode}>
          <div className="text-[10px] text-zinc-400 shrink-0 w-20 leading-tight">
            <div className={previewMode === 'source' ? 'text-amber-300 font-semibold' : 'text-[#5ce5cb] font-semibold'}>
              {previewMode === 'source'
                ? '素材选区裁剪'
                : trimTargetClip && trimTargetClip.track !== 'V1'
                  ? `${trimTargetClip.track} 选区`
                  : '片段范围'}
            </div>
            <div className="font-mono text-[9px] text-zinc-500">
              {(rangeEnd - rangeStart).toFixed(1)}s / {assetDur.toFixed(1)}s
            </div>
          </div>

          <div
            ref={trimBarRef}
            onMouseDown={(e) => beginBarDrag(e, 'scrub')}
            className="flex-1 h-7 rounded bg-[#1A1C22] relative overflow-hidden cursor-ew-resize border border-[#2A2E38]"
            style={{
              backgroundImage: trimTargetAsset.filmstrip_url
                ? `url(${resolveApiUrl(trimTargetAsset.filmstrip_url)})`
                : undefined,
              backgroundSize: '100% 100%',
            }}
          >
            <div style={{ width: `${startPct}%` }} className="absolute left-0 top-0 bottom-0 bg-black/75 pointer-events-none" />
            <div style={{ left: `${endPct}%`, right: 0 }} className="absolute top-0 bottom-0 bg-black/75 pointer-events-none" />
            <div
              style={{ left: `${startPct}%`, width: `${Math.max(1, endPct - startPct)}%` }}
              className={`absolute top-0 bottom-0 border-y-2 pointer-events-none ${
                previewMode === 'source' ? 'border-amber-400' : 'border-[#5ce5cb]'
              }`}
            />
            <div
              onMouseDown={(e) => beginBarDrag(e, 'in')}
              style={{ left: `calc(${startPct}% - 5px)` }}
              className={`absolute top-0 bottom-0 w-2.5 rounded-l cursor-ew-resize z-20 flex items-center justify-center shadow ${
                previewMode === 'source' ? 'bg-amber-400 hover:bg-amber-300' : 'bg-[#5ce5cb] hover:bg-white'
              }`}
            >
              <span className="w-0.5 h-3 bg-black/60 rounded" />
            </div>
            <div
              onMouseDown={(e) => beginBarDrag(e, 'out')}
              style={{ left: `calc(${endPct}% - 5px)` }}
              className={`absolute top-0 bottom-0 w-2.5 rounded-r cursor-ew-resize z-20 flex items-center justify-center shadow ${
                previewMode === 'source' ? 'bg-amber-400 hover:bg-amber-300' : 'bg-[#5ce5cb] hover:bg-white'
              }`}
            >
              <span className="w-0.5 h-3 bg-black/60 rounded" />
            </div>
            <div style={{ left: `${curPct}%` }} className="absolute top-0 bottom-0 w-0.5 bg-white shadow pointer-events-none z-10" />
          </div>

          {previewMode === 'source' && trimTargetAsset && (
            <div className="flex items-center gap-1 shrink-0">
              <button
                onClick={() => addAssetToTimeline(trimTargetAsset.id, 'V1', sourceIn, sourceOut)}
                className="px-2 py-1 rounded bg-[#5ce5cb] hover:bg-[#22E5EA] text-[#090B0E] font-semibold text-[11px] flex items-center gap-0.5 transition"
              >
                <Plus className="w-3 h-3" />
                <span>入主轨</span>
              </button>
              <button
                onClick={() => addAssetToTimeline(trimTargetAsset.id, 'V2', sourceIn, sourceOut)}
                className="px-2 py-1 rounded bg-violet-500/20 hover:bg-violet-500/30 border border-violet-500/40 text-violet-200 text-[11px] transition"
              >
                +空镜
              </button>
            </div>
          )}
        </div>
      )}

      {/* Transport Bar */}
      <div className="vc-transport">
        <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
          <span className={previewMode === 'source' ? 'text-amber-300 font-semibold' : 'text-[#5ce5cb] font-semibold'}>
            {formatFrameTime(previewMode === 'source' ? sourcePlayhead : playhead, previewFps)}
          </span>
          <span className="text-zinc-600">/</span>
          <span className="text-zinc-400">
            {formatFrameTime(previewMode === 'source' ? assetDur : totalDuration, previewFps)}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => moveFrame(-1)}
            className="p-1.5 rounded hover:bg-[#22252C] text-zinc-300 hover:text-white transition"
            title="上一帧 (←)"
          >
            <SkipBack className="w-4 h-4" />
          </button>

          <button
            onClick={togglePlay}
            aria-label={isPlaying ? "暂停" : "播放"}
            className="vc-play w-8 h-8 rounded-full bg-[#5ce5cb] hover:bg-[#22E5EA] text-[#090B0E] flex items-center justify-center shadow transition"
            title="播放 / 暂停 (Space / K，J倒放 / L倍速)"
          >
            {isPlaying ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current ml-0.5" />}
          </button>

          <button
            onClick={() => moveFrame(1)}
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
                ? 'bg-[#5ce5cb]/20 border-[#5ce5cb] text-[#5ce5cb]'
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
