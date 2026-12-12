import { starterPen } from './PenMask'
import { ensureTimelineSaved } from '../store/editorStore'
import React, { useState } from 'react'
import {
  AudioWaveform,
  Bookmark,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Crop,
  Crosshair,
  Diamond,
  Eye,
  EyeOff,
  Headphones,
  Image as ImageIcon,
  MousePointer2,
  Palette,
  Plus,
  Rewind,
  RotateCcw,
  RotateCw,
  Sliders,
  Smartphone,
  Subtitles,
  Trash2,
  Volume2,
} from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore, type InspectorTab } from '../store/editorStore'
import type {
  AudioEqPreset,
  AudioMode,
  BlendMode,
  ClipAnimInType,
  ClipAnimOutType,
  CropSettings,
  FilterPreset,
  FitMode,
  HdrToneMapMode,
  KeyframeEasing,
  MaskType,
  RelightMode,
  TextFontPreset,
} from '../types'
import {
  ANIM_IN_OPTIONS,
  ANIM_OUT_OPTIONS,
  applySubtitlePreset,
  AUDIO_EQ_OPTIONS,
  BLEND_MODE_OPTIONS,
  clipDuration,
  clipHasSpeedCurve,
  getAudioTrackCount,
  getSubtitleTrackCount,
  getVideoTrackCount,
  mapSubtitlesToTimeline,
} from '../utils/timeline'
import { ColorScopesCanvas, ThreeWayColorWheels } from './ColorScopesCanvas'
import { SpeedCurveEditor } from './SpeedCurveEditor'
import { ToneCurveEditor } from './ToneCurveEditor'
import { evaluateMaskAtLocalTime } from '../utils/maskKeyframes'
import { VOICE_FX_CATALOG } from '../utils/voiceFxAudio'
import { VisualRestorePanel } from './VisualRestorePanel'
import './InspectorPanel.css'

const FILTER_PRESETS: Array<{ id: FilterPreset; label: string; swatch: string }> = [
  { id: 'none', label: '原片', swatch: 'from-zinc-700 to-zinc-800' },
  { id: 'teal_orange', label: '青橙电影', swatch: 'from-cyan-700 to-orange-500' },
  { id: 'jp_fresh', label: '日系通透', swatch: 'from-sky-300 to-teal-200' },
  { id: 'fuji_film', label: '富士胶片', swatch: 'from-emerald-600 to-amber-400' },
  { id: 'black_gold', label: '黑金夜景', swatch: 'from-zinc-900 to-amber-500' },
  { id: 'warm_retro', label: '复古暖阳', swatch: 'from-amber-600 to-rose-400' },
  { id: 'bw_doc', label: '黑白纪实', swatch: 'from-zinc-200 to-zinc-900' },
]

const HSL_COLORS: Array<{ id: string; label: string; dot: string }> = [
  { id: 'red', label: '红', dot: 'bg-red-500' },
  { id: 'orange', label: '橙/肤', dot: 'bg-orange-400' },
  { id: 'yellow', label: '黄', dot: 'bg-yellow-400' },
  { id: 'green', label: '绿', dot: 'bg-emerald-500' },
  { id: 'cyan', label: '青', dot: 'bg-cyan-400' },
  { id: 'blue', label: '蓝', dot: 'bg-blue-500' },
]

const AUDIO_MODES: Array<{ id: AudioMode; label: string }> = [
  { id: 'original', label: '原声' },
  { id: 'vocals_only', label: '仅人声' },
  { id: 'background_only', label: '仅背景' },
  { id: 'custom', label: '自定义' },
]

function InspectorSection({ title, action, expanded = false, children }: {
  title: string
  action?: React.ReactNode
  expanded?: boolean
  children: React.ReactNode
}) {
  const [open, setOpen] = useState(expanded)
  const panelId = React.useId()
  return (
    <section className="inspector-section">
      <div className="inspector-section-heading">
        <button className="inspector-disclosure" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}>
          <ChevronRight size={14} />
          {title}
        </button>
        {action}
      </div>
      <div id={panelId} hidden={!open} className="inspector-section-body">{children}</div>
    </section>
  )
}

function AudioSlider({ label, value, min = 0, max, step, seconds = false, semitones = false, onBegin, onChange }: {
  label: string
  value: number
  min?: number
  max: number
  step: number
  seconds?: boolean
  semitones?: boolean
  onBegin: () => void
  onChange: (value: number, drag: boolean) => void
}) {
  const dragging = React.useRef(false)
  const display = semitones ? (value > 0 ? '+' : '') + value
    : seconds ? `${value.toFixed(1)} s` : `${Math.round(value * 100)}%`
  return (
    <label className="inspector-level">
      <span>{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        aria-valuetext={display}
        onPointerDown={e => {
          dragging.current = true
          e.currentTarget.setPointerCapture(e.pointerId)
          onBegin()
        }}
        onLostPointerCapture={() => { dragging.current = false }}
        onChange={e => onChange(e.target.valueAsNumber, dragging.current)}
      />
      <span className="inspector-value">{display}</span>
    </label>
  )
}

export const InspectorPanel: React.FC = () => {
  const {
    project,
    systemInfo,
    luts,
    userPresets,
    selectedClipId,
    selectedSubtitleId,
    selectedBgmId,
    selectedVoiceoverId,
    selectedAdjustmentId,
    selectedEffectId,
    selectedStickerId,
    selectedOverlayId,
    inspectorTab,
    playhead,
    audioAbBypass,
    stabilizeCropPreview,
    trackPointPickMode,
    pickedTrackPoint,
    removalBoxPickMode,
    pickedRemovalBox,
    showMaskGizmo,
    copiedAttributes,
    setProjectName,
    setAspectRatio,
    setProjectFps,
    setAudioAbBypass,
    setStabilizeCropPreview,
    setTrackPointPickMode,
    setRemovalBoxPickMode,
    setPickedRemovalBox,
    setShowMaskGizmo,
    copyClipAttributes,
    setPasteAttributesModalOpen,
    addMaskKeyframeAtPlayhead,
    deleteMaskKeyframe,
    clearMaskKeyframes,
    autoBeatCutClips,
    setPlayhead,
    setInspectorTab,
    refreshPresets,
    addVideoTrack,
    addAudioTrack,
    moveOverlayClip,
    moveBgmClip,
    updateBgm,
    splitBgmAtTime,
    duplicateBgmClip,
    deleteBgm,
    addBgmVolumeKeyframe,
    deleteBgmVolumeKeyframe,
    addVoiceoverVolumeKeyframe,
    deleteVoiceoverVolumeKeyframe,
    detectBgmBeats,
    moveVoiceoverClip,
    updateVoiceover,
    splitVoiceoverAtTime,
    deleteVoiceover,
    extractClipAudioToTrack,
    addAdjustmentClip,
    updateAdjustmentClip,
    updateAdjustmentColor,
    deleteAdjustmentClip,
    updateEffectClip,
    deleteEffectClip,
    updateStickerClip,
    deleteStickerClip,
    updateTextOverlay,
    deleteTextOverlay,
    toggleClipAmbientProtected,
    replaceClipAsset,
    updateClipToneCurve,
    updateClipToneCurveChannel,
    updateClipAudio,
    applyAudioModeToAll,
    updateClipColor,
    updateClipHsl,
    updateClipMask,
    updateClipChromaKey,
    updateClipOpticalFlow,
    updateClipCrop,
    updateClipBlendMode,
    updateClipAnimation,
    toggleClipOverlayAudio,
    addKeyframeAtPlayhead,
    updateClipKeyframe,
    applySlowZoomKeyframes,
    applyPhotoKenBurns,
    updateImageClipDuration,
    openCropModal,
    deleteKeyframe,
    clearKeyframes,
    applyColorToSameDevice,
    updateClipSpeed,
    updateClipSpeedCurve,
    pushUndoSnapshot,
    updateClipTransform,
    updateClipTrack,
    toggleClipDisabled,
    deleteClip,
    setNormalizeLoudness,
    addStandaloneSubtitle,
    addSubtitleTrack,
    moveSubtitleOnTimeline,
    duplicateSubtitle,
    deleteSubtitleOnly,
    updateSubtitleText,
    updateSubtitleSecondaryText,
    updateSubtitleStyleOverride,
    updateSubtitleStyle,
    pushTaskUpdate,
    showToast,
  } = useEditorStore()

  const [activeHslColor, setActiveHslColor] = useState<string>('orange')
  const [stabStrength, setStabStrength] = useState<'mild' | 'medium' | 'strong'>('medium')
  const [speedTab, setSpeedTab] = useState<'normal' | 'curve'>('normal')
  const [mattingMode, setMattingMode] = useState<'transparent' | 'bokeh' | 'green_screen'>('transparent')
  const [bokehBlur, setBokehBlur] = useState<number>(24)
  const [refClipId, setRefClipId] = useState<string>('')
  const [matchingColor, setMatchingColor] = useState(false)
  const [newColorPresetName, setNewColorPresetName] = useState('')
  const [trackLabel, setTrackLabel] = useState('📍 人物跟随标签')
  const [trackMode, setTrackMode] = useState<'person' | 'point'>('person')
  const [trackBindOverlayId, setTrackBindOverlayId] = useState<string>('')
  const [privacyRadius, setPrivacyRadius] = useState<number>(0.08)
  const [privacyStrength, setPrivacyStrength] = useState<number>(24)
  const [privacyTrackMotion, setPrivacyTrackMotion] = useState<boolean>(true)
  const [removalMode, setRemovalMode] = useState<'delogo' | 'tracked_patch'>('delogo')
  const [extractKind, setExtractKind] = useState<'original' | 'vocals' | 'background'>('original')
  const [replaceAssetId, setReplaceAssetId] = useState('')

  if (!project) return null

  const clip = project.clips.find((c) => c.id === selectedClipId) ?? null
  const asset = clip ? project.assets.find((a) => a.id === clip.asset_id) ?? null : null
  const selectedBgm = project.bgm_clips.find((b) => b.id === selectedBgmId) ?? null
  const selectedVo = (project.voiceover_clips || []).find((v) => v.id === selectedVoiceoverId) ?? null
  const selectedAdj = (project.adjustment_clips || []).find((a) => a.id === selectedAdjustmentId) ?? null
  const selectedEffect = (project.effect_clips || []).find((e) => e.id === selectedEffectId) ?? null
  const selectedSticker = (project.sticker_clips || []).find((s) => s.id === selectedStickerId) ?? null
  const selectedOverlay = (project.text_overlays || []).find((o) => o.id === selectedOverlayId) ?? null
  const videoTrackCount = getVideoTrackCount(project)
  const audioTrackCount = getAudioTrackCount(project)
  const mappedSubs = mapSubtitlesToTimeline(project)
  const subTrackCount = getSubtitleTrackCount(project)
  const activeSubRaw =
    (selectedSubtitleId
      ? project.subtitles.find((s) => s.id === selectedSubtitleId && !s.deleted && !s.is_silence) ?? null
      : null) ??
    (() => {
      const m = mappedSubs.find((s) => playhead >= s.start && playhead <= s.end)
      return m ? project.subtitles.find((s) => s.id === m.id) ?? null : null
    })()
  const activeSubMapped = activeSubRaw
    ? mappedSubs.find((s) => s.id === activeSubRaw.id) ?? {
        id: activeSubRaw.id,
        asset_id: activeSubRaw.asset_id,
        text: activeSubRaw.text,
        secondary_text: activeSubRaw.secondary_text || '',
        start: activeSubRaw.timeline_start ?? activeSubRaw.source_start ?? 0,
        end: activeSubRaw.timeline_end ?? activeSubRaw.source_end ?? 3,
        clip_id: '',
        track_index: activeSubRaw.track_index ?? 0,
        is_standalone: !activeSubRaw.asset_id || activeSubRaw.timeline_start != null,
      }
    : null

  const tabs: Array<{ id: InspectorTab; label: string; icon: React.ReactNode }> = [
    { id: 'audio', label: '音频', icon: <Volume2 className="w-3.5 h-3.5" /> },
    { id: 'color', label: '调色', icon: <Palette className="w-3.5 h-3.5" /> },
    { id: 'video', label: '画面', icon: <Sliders className="w-3.5 h-3.5" /> },
    { id: 'subtitle', label: '字幕', icon: <Subtitles className="w-3.5 h-3.5" /> },
  ]

  const triggerSingleSeparation = async () => {
    if (!asset) return
    try {
      const task = await api.separateAudio(project.id, [asset.id], 'fast')
      pushTaskUpdate(task)
      showToast(`已启动「${asset.name}」人声/背景分离`, 'info')
    } catch (e) {
      showToast(`启动分离失败: ${String(e)}`, 'error')
    }
  }

  const triggerStabilize = async () => {
    if (!clip) return
    try {
      await ensureTimelineSaved(project)
      const task = await api.stabilizeClip(project.id, clip.id, stabStrength)
      pushTaskUpdate(task)
      showToast(`已启动 FFmpeg 滤镜防抖 deshake（${stabStrength}），完成后自动替换片段`, 'info')
    } catch (e) {
      showToast(`防抖启动失败: ${String(e)}`, 'error')
    }
  }

  const triggerPortraitMatting = async () => {
    if (!clip) return
    try {
      await ensureTimelineSaved(project)
      const task = await api.portraitMatting(project.id, clip.id, mattingMode, bokehBlur)
      pushTaskUpdate(task)
      const tip =
        mattingMode === 'transparent'
          ? '已启动本地 GPU 无绿幕人像抠像，完成后自动叠加到 V2 透明轨道'
          : mattingMode === 'bokeh'
            ? '已启动 AI 单反大光圈背景虚化，完成后自动替换当前片段'
            : '已启动 AI 人像纯绿幕生成'
      showToast(tip, 'info')
    } catch (e) {
      showToast(`AI 人像抠像启动失败: ${String(e)}`, 'error')
    }
  }

  const triggerReverseClip = async () => {
    if (!clip) return
    try {
      await ensureTimelineSaved(project)
      const task = await api.reverseClip(project.id, clip.id)
      pushTaskUpdate(task)
      showToast('已启动本地视频倒放渲染，完成后自动替换当前片段', 'info')
    } catch (e) {
      showToast(`视频倒放失败: ${String(e)}`, 'error')
    }
  }

  const triggerColorMatch = async () => {
    if (!clip || !refClipId || refClipId === clip.id) {
      showToast('请先选择另一个 V1 片段作为参考镜头', 'info')
      return
    }
    setMatchingColor(true)
    try {
      const res = await api.colorMatchClip(project.id, clip.id, refClipId)
      updateClipColor(clip.id, res.color_patch)
      showToast('已完成镜头色彩匹配（参数仍可自由滑块微调，支持 Ctrl+Z）', 'success')
    } catch (e) {
      showToast(`色彩匹配失败: ${String(e)}`, 'error')
    } finally {
      setMatchingColor(false)
    }
  }

  const handleSaveColorPreset = async () => {
    if (!clip) return
    const name = newColorPresetName.trim() || `个人调色 ${((userPresets?.color_presets?.length || 0) + 1)}`
    try {
      await api.addColorPreset(name, clip.color as unknown as Record<string, unknown>)
      await refreshPresets()
      setNewColorPresetName('')
      showToast(`已保存个人调色预设「${name}」到本地预设库`, 'success')
    } catch (e) {
      showToast(`保存调色预设失败: ${String(e)}`, 'error')
    }
  }

  const triggerAutoReframe = async () => {
    if (!clip) return
    try {
      await ensureTimelineSaved(project)
      const task = await api.autoReframeClip(project.id, clip.id, 0.72)
      pushTaskUpdate(task)
      showToast('已启动 9:16 横转竖自动追人重构图，完成后自动写入平滑关键帧', 'info')
    } catch (e) {
      showToast(`自动重构图失败: ${String(e)}`, 'error')
    }
  }

  const triggerSubjectTrack = async () => {
    if (!clip) return
    try {
      setTrackPointPickMode(null)
      await ensureTimelineSaved(project)
      const task = await api.trackSubject(project.id, {
        clip_id: clip.id,
        label_text: trackLabel.trim() || '📍 主体跟随',
        target_mode: trackMode,
        init_x: pickedTrackPoint.x,
        init_y: pickedTrackPoint.y,
        overlay_id: trackBindOverlayId || null,
      })
      pushTaskUpdate(task)
      showToast(
        trackBindOverlayId
          ? '已启动主体跟踪，完成后将自动把跟踪轨迹绑定至所选花字贴片'
          : '已启动本地主体跟踪，完成后将自动生成跟随移动的文字贴片',
        'info',
      )
    } catch (e) {
      showToast(`主体跟踪失败: ${String(e)}`, 'error')
    }
  }

  const triggerPrivacyBlur = async () => {
    if (!clip) return
    try {
      setTrackPointPickMode(null)
      await ensureTimelineSaved(project)
      const task = await api.privacyBlurClip(project.id, {
        clip_id: clip.id,
        x: pickedTrackPoint.x,
        y: pickedTrackPoint.y,
        radius: privacyRadius,
        strength: privacyStrength,
        track_motion: privacyTrackMotion,
      })
      pushTaskUpdate(task)
      showToast(
        privacyTrackMotion
          ? '已启动本地模板跟踪打码，完成后请检查目标是否始终被遮住'
          : '已启动定点局部马赛克隐私打码，完成后自动替换当前片段',
        'info',
      )
    } catch (e) {
      showToast(`隐私打码启动失败: ${String(e)}`, 'error')
    }
  }

  const triggerObjectRemoval = async () => {
    if (!clip) return
    try {
      setRemovalBoxPickMode(null)
      await ensureTimelineSaved(project)
      const task = await api.objectRemovalClip(project.id, {
        clip_id: clip.id,
        x: pickedRemovalBox.x,
        y: pickedRemovalBox.y,
        w: pickedRemovalBox.w,
        h: pickedRemovalBox.h,
        mode: removalMode,
      })
      pushTaskUpdate(task)
      showToast(
        removalMode === 'tracked_patch'
          ? '已启动本地跟踪局部消除修复，完成后自动替换当前片段'
          : '已启动本地 Delogo 水印/静态区域消除，完成后自动替换当前片段',
        'info',
      )
    } catch (e) {
      showToast(`局部消除启动失败: ${String(e)}`, 'error')
    }
  }

  const curHsl = clip?.color.hsl?.[activeHslColor] || { hue: 0, sat: 0, lum: 0 }
  const clipLocalPlayhead = clip ? Math.max(0, Math.min(clipDuration(clip), playhead - clip.timeline_start)) : 0
  const curMask = evaluateMaskAtLocalTime(clip?.mask, clipLocalPlayhead)
  const maskKeyframes = clip?.mask?.keyframes || []
  const curChroma = clip?.chroma_key || {
    enabled: false,
    color: '#00B140',
    similarity: 0.26,
    smoothness: 0.1,
  }

  return (
    <aside className="vc-inspector w-full min-w-0 h-full flex flex-col select-none" aria-label="属性面板">
      <nav className="inspector-tabs" aria-label="属性类别">
        {tabs.map(t => (
          <button key={t.id} aria-pressed={inspectorTab === t.id} onClick={() => setInspectorTab(t.id)}>
            {t.icon}
            {t.label}
          </button>
        ))}
      </nav>

      {clip && inspectorTab !== 'subtitle' && (
        <div className="inspector-clip">
          <span className="truncate" title={asset?.name}>{asset?.name || '片段'}</span>
          <span className="inspector-duration">{clipDuration(clip).toFixed(1)} s</span>
          <div className="inspector-actions">
            <button
              onClick={() => copyClipAttributes(clip.id)}
              aria-label="复制属性"
              title="复制片段属性 (Ctrl+Shift+C)"
            >
              <Copy size={13} />复制
            </button>
            <button
              onClick={() => setPasteAttributesModalOpen(true)}
              disabled={!copiedAttributes}
              aria-label="粘贴属性"
              title={copiedAttributes ? '选择要粘贴的属性 (Ctrl+Shift+V)' : '请先复制片段属性'}
            >
              <ClipboardPaste size={13} />粘贴
            </button>
          </div>
        </div>
      )}

      <div className="inspector-body flex-1 min-h-0 overflow-y-auto" key={inspectorTab}>
        {/* === SELECTED ADJUSTMENT LAYER (调节层统一调色面板) === */}
        {selectedAdj && inspectorTab !== 'subtitle' && (
          <div className="space-y-3">
            <div className="inspector-block space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-200">调节层</span>
                <button
                  onClick={() => deleteAdjustmentClip(selectedAdj.id)}
                  className="text-zinc-400 hover:text-red-400"
                  title="删除调节层"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
              <input
                value={selectedAdj.name}
                onChange={(e) => updateAdjustmentClip(selectedAdj.id, { name: e.target.value })}
                className="w-full bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-xs text-zinc-100 outline-none focus:border-[#30353f]"
              />
              <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                <div>
                  <label className="text-zinc-400">起点 (秒)</label>
                  <input
                    type="number"
                    step={0.1}
                    min={0}
                    value={Number(selectedAdj.timeline_start.toFixed(2))}
                    onChange={(e) => updateAdjustmentClip(selectedAdj.id, { timeline_start: Math.max(0, parseFloat(e.target.value) || 0) })}
                    className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 font-mono text-zinc-100"
                  />
                </div>
                <div>
                  <label className="text-zinc-400">覆盖时长 (秒)</label>
                  <input
                    type="number"
                    step={0.2}
                    min={0.3}
                    value={Number(selectedAdj.duration.toFixed(2))}
                    onChange={(e) => updateAdjustmentClip(selectedAdj.id, { duration: Math.max(0.3, parseFloat(e.target.value) || 1) })}
                    className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 font-mono text-zinc-100"
                  />
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <div className="text-[11px] font-medium text-zinc-300">调节层 3D LUT</div>
              <select
                value={selectedAdj.color.lut_id || ''}
                onChange={(e) =>
                  updateAdjustmentColor(selectedAdj.id, {
                    lut_id: e.target.value || null,
                    lut_enabled: Boolean(e.target.value),
                  })
                }
                className="w-full bg-[#121316] border border-[#2E323C] rounded px-2 py-1.5 text-xs text-zinc-100"
              >
                <option value="">不叠加 LUT</option>
                {luts.map((l) => (
                  <option key={l.id} value={l.id}>{l.name}</option>
                ))}
              </select>
            </div>

            <div className="space-y-2">
              <div className="text-[11px] font-medium text-zinc-300">电影风格滤镜</div>
              <div className="grid grid-cols-3 gap-1">
                {FILTER_PRESETS.map((fp) => (
                  <button
                    key={fp.id}
                    onClick={() => updateAdjustmentColor(selectedAdj.id, { filter_preset: fp.id })}
                    className={`py-1 rounded text-[10px] border transition ${
                      (selectedAdj.color.filter_preset || 'none') === fp.id
                        ? 'inspector-picked'
                        : 'bg-[#1B1D24] border-[#2B2F3A] text-zinc-300'
                    }`}
                  >
                    {fp.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2 pt-2 border-t border-[#24272E]">
              <div>
                <label className="block text-[10px] text-zinc-400 mb-0.5">HDR 色调映射</label>
                <select
                  value={selectedAdj.color.hdr_tone_map || 'none'}
                  onChange={(e) =>
                    updateAdjustmentColor(selectedAdj.id, { hdr_tone_map: e.target.value as HdrToneMapMode })
                  }
                  className="w-full bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-[11px] text-zinc-100"
                >
                  <option value="none">关闭（SDR Rec.709）</option>
                  <option value="hlg_to_709">HLG → Rec.709</option>
                  <option value="pq_to_709">PQ (HDR10) → Rec.709</option>
                </select>
              </div>
              {[
                { label: '曝光/亮度', key: 'brightness', min: -0.4, max: 0.4, step: 0.02, val: selectedAdj.color.brightness },
                { label: '对比度', key: 'contrast', min: 0.6, max: 1.5, step: 0.02, val: selectedAdj.color.contrast },
                { label: '饱和度', key: 'saturation', min: 0, max: 1.8, step: 0.02, val: selectedAdj.color.saturation },
                { label: '色温 (冷/暖)', key: 'temperature', min: -1, max: 1, step: 0.05, val: selectedAdj.color.temperature },
                { label: '色调 Tint (绿/品红)', key: 'tint', min: -1, max: 1, step: 0.05, val: selectedAdj.color.tint ?? 0 },
                { label: '高光恢复', key: 'highlights', min: -1, max: 1, step: 0.05, val: selectedAdj.color.highlights ?? 0 },
                { label: '阴影提亮', key: 'shadows', min: -1, max: 1, step: 0.05, val: selectedAdj.color.shadows ?? 0 },
              ].map((s) => (
                <div key={s.key}>
                  <div className="flex justify-between text-[11px] text-zinc-400 mb-0.5">
                    <span>{s.label}</span>
                    <span className="font-mono text-zinc-200">{Number(s.val).toFixed(2)}</span>
                  </div>
                  <input
                    type="range"
                    min={s.min}
                    max={s.max}
                    step={s.step}
                    value={s.val}
                    onMouseDown={pushUndoSnapshot}
                    onChange={(e) =>
                      updateAdjustmentColor(selectedAdj.id, { [s.key]: parseFloat(e.target.value) }, true)
                    }
                    className="w-full"
                  />
                </div>
              ))}
            </div>

            <ToneCurveEditor
              points={selectedAdj.color.tone_curve}
              color={selectedAdj.color}
              onCommitSnapshot={pushUndoSnapshot}
              onChange={(pts, skip) => updateAdjustmentColor(selectedAdj.id, { tone_curve: pts }, skip)}
              onChangeChannel={(ch, pts, skip) => {
                const field =
                  ch === 'r'
                    ? 'tone_curve_r'
                    : ch === 'g'
                      ? 'tone_curve_g'
                      : ch === 'b'
                        ? 'tone_curve_b'
                        : 'tone_curve'
                updateAdjustmentColor(selectedAdj.id, { [field]: pts }, skip)
              }}
            />

            <ThreeWayColorWheels
              color={selectedAdj.color}
              onCommitSnapshot={pushUndoSnapshot}
              onChange={(patch, skip) => updateAdjustmentColor(selectedAdj.id, patch, skip)}
            />
          </div>
        )}

        {/* === SELECTED EFFECT CLIP INSPECTOR === */}
        {!selectedAdj && selectedEffect && inspectorTab !== 'subtitle' && (
          <div className="space-y-3">
            <div className="inspector-block space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-200">特效轨 · {selectedEffect.name}</span>
                <button onClick={() => deleteEffectClip(selectedEffect.id)} className="text-zinc-400 hover:text-red-400" title="删除特效">
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
              <div>
                <div className="flex justify-between text-[11px] text-zinc-400 mb-0.5">
                  <span>特效强度</span>
                  <span className="font-mono text-zinc-200">{Math.round(selectedEffect.intensity * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0.05}
                  max={1}
                  step={0.05}
                  value={selectedEffect.intensity}
                  onChange={(e) => updateEffectClip(selectedEffect.id, { intensity: parseFloat(e.target.value) })}
                  className="w-full"
                />
              </div>
              <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                <div>
                  <label className="text-zinc-400">起始时间 (秒)</label>
                  <input
                    type="number"
                    step={0.1}
                    min={0}
                    value={Number(selectedEffect.timeline_start.toFixed(2))}
                    onChange={(e) => updateEffectClip(selectedEffect.id, { timeline_start: Math.max(0, parseFloat(e.target.value) || 0) })}
                    className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 font-mono text-zinc-100"
                  />
                </div>
                <div>
                  <label className="text-zinc-400">持续时长 (秒)</label>
                  <input
                    type="number"
                    step={0.2}
                    min={0.3}
                    value={Number(selectedEffect.duration.toFixed(2))}
                    onChange={(e) => updateEffectClip(selectedEffect.id, { duration: Math.max(0.3, parseFloat(e.target.value) || 1) })}
                    className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 font-mono text-zinc-100"
                  />
                </div>
              </div>
            </div>
          </div>
        )}

        {/* === SELECTED STICKER INSPECTOR === */}
        {!selectedAdj && !selectedEffect && selectedSticker && inspectorTab !== 'subtitle' && (
          <div className="space-y-3">
            <div className="inspector-block space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-200">
                  贴纸 · {selectedSticker.kind === 'emoji' ? selectedSticker.content : '🖼️'} {selectedSticker.name}
                </span>
                <button onClick={() => deleteStickerClip(selectedSticker.id)} className="text-zinc-400 hover:text-red-400" title="删除贴纸">
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
              <div>
                <div className="flex justify-between text-[11px] text-zinc-400"><span>缩放比例</span><span className="font-mono">{Math.round(selectedSticker.scale * 100)}%</span></div>
                <input type="range" min={0.2} max={3.5} step={0.05} value={selectedSticker.scale} onChange={(e) => updateStickerClip(selectedSticker.id, { scale: parseFloat(e.target.value) })} className="w-full" />
              </div>
              <div>
                <div className="flex justify-between text-[11px] text-zinc-400"><span>旋转角度</span><span className="font-mono">{selectedSticker.rotation.toFixed(0)}°</span></div>
                <input type="range" min={-180} max={180} step={1} value={selectedSticker.rotation} onChange={(e) => updateStickerClip(selectedSticker.id, { rotation: parseFloat(e.target.value) })} className="w-full" />
              </div>
              <div>
                <div className="flex justify-between text-[11px] text-zinc-400"><span>不透明度</span><span className="font-mono">{Math.round(selectedSticker.opacity * 100)}%</span></div>
                <input type="range" min={0.1} max={1} step={0.05} value={selectedSticker.opacity} onChange={(e) => updateStickerClip(selectedSticker.id, { opacity: parseFloat(e.target.value) })} className="w-full" />
              </div>
              <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                <div>
                  <label className="text-zinc-400">时长 (秒)</label>
                  <input type="number" step={0.2} min={0.3} value={Number(selectedSticker.duration.toFixed(2))} onChange={(e) => updateStickerClip(selectedSticker.id, { duration: Math.max(0.3, parseFloat(e.target.value) || 1) })} className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 font-mono text-zinc-100" />
                </div>
                <button
                  onClick={() => updateStickerClip(selectedSticker.id, { pos_x: 0.5, pos_y: 0.35, scale: 1, rotation: 0 })}
                  className="self-end py-1 rounded bg-[#22252D] hover:bg-[#2C303A] text-zinc-200"
                >
                  居中复位
                </button>
              </div>
            </div>
          </div>
        )}

        {/* === SELECTED TEXT OVERLAY (花字/标题贴片) INSPECTOR === */}
        {!selectedAdj && !selectedEffect && !selectedSticker && selectedOverlay && inspectorTab !== 'subtitle' && (
          <div className="space-y-3">
            <div className="inspector-block space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-200">花字与标题</span>
                <button onClick={() => deleteTextOverlay(selectedOverlay.id)} className="text-zinc-400 hover:text-red-400" title="删除贴片">
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
              <input
                value={selectedOverlay.text}
                onChange={(e) => updateTextOverlay(selectedOverlay.id, { text: e.target.value })}
                className="w-full bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-xs text-white outline-none focus:border-[#30353f]"
                placeholder="主标题"
              />
              <input
                value={selectedOverlay.subtext}
                onChange={(e) => updateTextOverlay(selectedOverlay.id, { subtext: e.target.value })}
                className="w-full bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-[11px] text-zinc-300 outline-none"
                placeholder="副标题"
              />
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    { id: 'default', label: '默认' },
                    { id: 'neon', label: '霓虹发光' },
                    { id: 'gold', label: '鎏金质感' },
                    { id: 'variety', label: '综艺描边' },
                    { id: 'bubble', label: '气泡圆角' },
                    { id: 'minimal', label: '极简无框' },
                  ] as Array<{ id: TextFontPreset; label: string }>
                ).map((fp) => (
                  <button
                    key={fp.id}
                    onClick={() => updateTextOverlay(selectedOverlay.id, { font_preset: fp.id })}
                    className={`py-1 rounded text-[10px] border ${
                      (selectedOverlay.font_preset || 'default') === fp.id
                        ? 'inspector-picked'
                        : 'bg-[#121316] border-[#2A2D35] text-zinc-400'
                    }`}
                  >
                    {fp.label}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                <div>
                  <label className="text-zinc-400">起点 (秒)</label>
                  <input
                    type="number"
                    step={0.1}
                    min={0}
                    value={Number(selectedOverlay.timeline_start.toFixed(2))}
                    onChange={(e) =>
                      updateTextOverlay(selectedOverlay.id, {
                        timeline_start: Math.max(0, parseFloat(e.target.value) || 0),
                      })
                    }
                    className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 font-mono text-zinc-100"
                  />
                </div>
                <div>
                  <label className="text-zinc-400">持续时长 (秒)</label>
                  <input
                    type="number"
                    step={0.2}
                    min={0.3}
                    value={Number(selectedOverlay.duration.toFixed(2))}
                    onChange={(e) =>
                      updateTextOverlay(selectedOverlay.id, {
                        duration: Math.max(0.3, parseFloat(e.target.value) || 1),
                      })
                    }
                    className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 font-mono text-zinc-100"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2 text-[10px]">
                <div>
                  <div className="flex justify-between text-zinc-400">
                    <span>字号</span>
                    <span className="font-mono">{selectedOverlay.font_size ?? 44}px</span>
                  </div>
                  <input
                    type="range"
                    min={18}
                    max={110}
                    step={2}
                    value={selectedOverlay.font_size ?? 44}
                    onMouseDown={pushUndoSnapshot}
                    onChange={(e) =>
                      updateTextOverlay(selectedOverlay.id, { font_size: parseInt(e.target.value, 10) }, true)
                    }
                    className="w-full"
                  />
                </div>
                <div>
                  <label className="text-zinc-400 block mb-0.5">入场动效</label>
                  <select
                    value={selectedOverlay.animation?.in_type || 'none'}
                    onChange={(e) =>
                      updateTextOverlay(selectedOverlay.id, {
                        animation: {
                          in_type: e.target.value as ClipAnimInType,
                          in_duration: selectedOverlay.animation?.in_duration ?? 0.4,
                          out_type: selectedOverlay.animation?.out_type || 'none',
                          out_duration: selectedOverlay.animation?.out_duration ?? 0.4,
                        },
                      })
                    }
                    className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 text-[11px] text-zinc-100"
                  >
                    {ANIM_IN_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2 text-[10px]">
                <label className="flex items-center justify-between bg-[#121316] border border-[#2A2D35] rounded px-2 py-1">
                  <span className="text-zinc-400">文字颜色</span>
                  <input
                    type="color"
                    value={selectedOverlay.color || '#FFFFFF'}
                    onChange={(e) => updateTextOverlay(selectedOverlay.id, { color: e.target.value })}
                    className="w-6 h-4 bg-transparent cursor-pointer"
                  />
                </label>
                <div className="flex items-center justify-between bg-[#121316] border border-[#2A2D35] rounded px-2 py-1 gap-1">
                  <span className="text-zinc-400 shrink-0">背景</span>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => updateTextOverlay(selectedOverlay.id, { bg_color: 'transparent' })}
                      className="text-[9px] px-1 rounded bg-[#23262F] text-zinc-300 hover:text-white"
                      title="设为透明无底色"
                    >
                      透明
                    </button>
                    <input
                      type="color"
                      value={
                        selectedOverlay.bg_color && selectedOverlay.bg_color.startsWith('#')
                          ? selectedOverlay.bg_color
                          : '#111827'
                      }
                      onChange={(e) => updateTextOverlay(selectedOverlay.id, { bg_color: e.target.value })}
                      className="w-5 h-4 bg-transparent cursor-pointer"
                    />
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2 text-[10px]">
                <div>
                  <div className="flex justify-between text-zinc-400"><span>缩放</span><span>{Math.round((selectedOverlay.scale ?? 1) * 100)}%</span></div>
                  <input type="range" min={0.4} max={2.5} step={0.05} value={selectedOverlay.scale ?? 1} onMouseDown={pushUndoSnapshot} onChange={(e) => updateTextOverlay(selectedOverlay.id, { scale: parseFloat(e.target.value) }, true)} className="w-full" />
                </div>
                <div>
                  <div className="flex justify-between text-zinc-400"><span>旋转</span><span>{(selectedOverlay.rotation ?? 0).toFixed(0)}°</span></div>
                  <input type="range" min={-180} max={180} step={1} value={selectedOverlay.rotation ?? 0} onMouseDown={pushUndoSnapshot} onChange={(e) => updateTextOverlay(selectedOverlay.id, { rotation: parseFloat(e.target.value) }, true)} className="w-full" />
                </div>
                <div>
                  <div className="flex justify-between text-zinc-400"><span>字间距</span><span>{selectedOverlay.letter_spacing ?? 0}px</span></div>
                  <input type="range" min={0} max={16} step={1} value={selectedOverlay.letter_spacing ?? 0} onMouseDown={pushUndoSnapshot} onChange={(e) => updateTextOverlay(selectedOverlay.id, { letter_spacing: parseInt(e.target.value, 10) }, true)} className="w-full" />
                </div>
                <label className="flex items-center justify-between text-zinc-300 cursor-pointer pt-2">
                  <span>竖排排版</span>
                  <input type="checkbox" checked={Boolean(selectedOverlay.vertical)} onChange={(e) => updateTextOverlay(selectedOverlay.id, { vertical: e.target.checked })} className="accent-fuchsia-400" />
                </label>
              </div>
            </div>
          </div>
        )}

        {/* === SELECTED INDEPENDENT AUDIO CLIP (A1..A8 BGM / SFX / Extracted / Voiceover) === */}
        {!selectedAdj && !selectedEffect && !selectedSticker && !selectedOverlay && (selectedBgm || selectedVo) && inspectorTab !== 'subtitle' && (() => {
          const isBgm = Boolean(selectedBgm)
          const item = selectedBgm || selectedVo!
          const curTrack = isBgm ? (selectedBgm!.track_index ?? 0) : (selectedVo!.track_index ?? 1)
          const s0 = item.source_start ?? 0
          const s1 = item.source_end && item.source_end > s0 ? item.source_end : item.duration
          const effDur = Math.max(0.2, s1 - s0)
          return (
            <div className="space-y-3">
              <div className="inspector-block space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-zinc-200 truncate">{item.name}</span>
                  <span className="text-[10px] font-mono text-zinc-400 shrink-0">A{curTrack + 1} · {effDur.toFixed(1)}s</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                  <div>
                    <label className="text-zinc-400">所属音频轨</label>
                    <select
                      value={curTrack}
                      onChange={(e) => {
                        const ti = parseInt(e.target.value, 10)
                        if (isBgm) moveBgmClip(selectedBgm!.id, selectedBgm!.timeline_start, ti)
                        else moveVoiceoverClip(selectedVo!.id, selectedVo!.timeline_start, ti)
                      }}
                      className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1 text-[11px] text-zinc-200"
                    >
                      {Array.from({ length: audioTrackCount }, (_, i) => (
                        <option key={i} value={i}>A{i + 1} 音频轨</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="text-zinc-400">时间起点 (秒)</label>
                    <input
                      type="number"
                      step={0.1}
                      min={0}
                      value={Number(item.timeline_start.toFixed(2))}
                      onChange={(e) => {
                        const ns = Math.max(0, parseFloat(e.target.value) || 0)
                        if (isBgm) moveBgmClip(selectedBgm!.id, ns)
                        else moveVoiceoverClip(selectedVo!.id, ns)
                      }}
                      className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1 font-mono text-[11px] text-zinc-100"
                    />
                  </div>
                </div>
              </div>

              <div className="space-y-2.5">
                <div>
                  <div className="flex justify-between text-[11px] text-zinc-400 mb-0.5">
                    <span>音频音量</span>
                    <span className="font-mono text-zinc-200">{Math.round(item.volume * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={isBgm ? 1.5 : 2.0}
                    step={0.02}
                    value={item.volume}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value)
                      if (isBgm) updateBgm(selectedBgm!.id, { volume: v })
                      else updateVoiceover(selectedVo!.id, { volume: v })
                    }}
                    className="w-full"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <div className="flex justify-between text-[10px] text-zinc-400 mb-0.5">
                      <span>淡入</span>
                      <span className="font-mono">{(item.fade_in ?? 0).toFixed(1)}s</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={5}
                      step={0.1}
                      value={item.fade_in ?? 0}
                      onChange={(e) => {
                        const v = parseFloat(e.target.value)
                        if (isBgm) updateBgm(selectedBgm!.id, { fade_in: v })
                        else updateVoiceover(selectedVo!.id, { fade_in: v })
                      }}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <div className="flex justify-between text-[10px] text-zinc-400 mb-0.5">
                      <span>淡出</span>
                      <span className="font-mono">{(item.fade_out ?? 0).toFixed(1)}s</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={5}
                      step={0.1}
                      value={item.fade_out ?? 0}
                      onChange={(e) => {
                        const v = parseFloat(e.target.value)
                        if (isBgm) updateBgm(selectedBgm!.id, { fade_out: v })
                        else updateVoiceover(selectedVo!.id, { fade_out: v })
                      }}
                      className="w-full"
                    />
                  </div>
                </div>
                {isBgm && (
                  <div className="space-y-2 pt-1 border-t border-[#24272E]">
                    <label className="flex items-center justify-between text-[11px] text-zinc-300 cursor-pointer">
                      <span>说话时自动闪避降音</span>
                      <input
                        type="checkbox"
                        checked={selectedBgm!.ducking_enabled}
                        onChange={(e) => updateBgm(selectedBgm!.id, { ducking_enabled: e.target.checked })}
                        className="accent-sky-400"
                      />
                    </label>
                    {selectedBgm!.ducking_enabled && (
                      <div>
                        <div className="flex justify-between text-[10px] text-zinc-400 mb-0.5">
                          <span>闪避压低至</span>
                          <span className="font-mono text-zinc-200">
                            {Math.round((selectedBgm!.ducking_volume ?? 0.25) * 100)}%
                          </span>
                        </div>
                        <input
                          type="range"
                          min={0.05}
                          max={0.8}
                          step={0.05}
                          value={selectedBgm!.ducking_volume ?? 0.25}
                          onMouseDown={pushUndoSnapshot}
                          onChange={(e) =>
                            updateBgm(selectedBgm!.id, { ducking_volume: parseFloat(e.target.value) }, true)
                          }
                          className="w-full"
                        />
                      </div>
                    )}
                    <label className="flex items-center justify-between text-[11px] text-zinc-300 cursor-pointer">
                      <span>循环播放至片尾</span>
                      <input
                        type="checkbox"
                        checked={Boolean(selectedBgm!.loop)}
                        onChange={(e) => updateBgm(selectedBgm!.id, { loop: e.target.checked })}
                        className="accent-sky-400"
                      />
                    </label>
                  </div>
                )}

                {/* Audio Speed + Audio EQ / Voice FX */}
                <div className="space-y-2 pt-1.5 border-t border-[#24272E]">
                  <div>
                    <div className="flex justify-between text-[10px] text-zinc-400 mb-0.5">
                      <span>音频变速 (Speed)</span>
                      <span className="font-mono text-zinc-200">{(item.speed ?? 1).toFixed(2)}x</span>
                    </div>
                    <input
                      type="range"
                      min={0.5}
                      max={2.5}
                      step={0.05}
                      value={item.speed ?? 1}
                      onMouseDown={pushUndoSnapshot}
                      onChange={(e) => {
                        const sp = parseFloat(e.target.value)
                        if (isBgm) updateBgm(selectedBgm!.id, { speed: sp }, true)
                        else updateVoiceover(selectedVo!.id, { speed: sp })
                      }}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] text-zinc-400 mb-0.5">变声 / 均衡器音效 (EQ FX)</label>
                    <select
                      value={item.eq_preset || 'none'}
                      onChange={(e) => {
                        const eq = e.target.value as AudioEqPreset
                        if (isBgm) updateBgm(selectedBgm!.id, { eq_preset: eq })
                        else updateVoiceover(selectedVo!.id, { eq_preset: eq })
                      }}
                      className="w-full bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-[11px] text-zinc-100"
                    >
                      {AUDIO_EQ_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Audio Volume Keyframes (BGM + Voiceover) & Auto Beat Detection (BGM) */}
                <div className="space-y-1.5 pt-1.5 border-t border-[#24272E]">
                  <div className={isBgm ? 'grid grid-cols-2 gap-1.5' : 'grid grid-cols-1 gap-1.5'}>
                    <button
                      onClick={() => {
                        const sp = Math.max(0.25, item.speed ?? 1)
                        const local = Math.max(0, Math.min(effDur / sp, playhead - item.timeline_start))
                        if (isBgm) addBgmVolumeKeyframe(selectedBgm!.id, local, selectedBgm!.volume)
                        else addVoiceoverVolumeKeyframe(selectedVo!.id, local, selectedVo!.volume)
                      }}
                      className="py-1 rounded bg-[#23272f] hover:bg-[#303641] border border-[#30353f] text-zinc-200 text-[10px] font-medium"
                    >
                      ◆ 打音量关键帧
                    </button>
                    {isBgm && (
                      <button
                        onClick={() => detectBgmBeats(selectedBgm!.id, 0.55)}
                        className="py-1 rounded bg-[#23272f] hover:bg-[#303641] border border-[#30353f] text-zinc-200 text-[10px] font-medium"
                      >
                        ⚡ 自动踩点 ({selectedBgm!.beat_markers?.length || 0})
                      </button>
                    )}
                  </div>
                  {isBgm && (selectedBgm!.beat_markers?.length || 0) >= 2 && (
                    <div className="bg-[#121318] border border-[#30353f] rounded p-2 space-y-1.5">
                      <div className="text-[10px] text-zinc-200 font-medium flex items-center justify-between">
                        <span>一键按鼓点自动卡点剪辑</span>
                        <span className="text-[9px] text-zinc-400">可 Ctrl+Z</span>
                      </div>
                      <div className="grid grid-cols-3 gap-1">
                        {([1, 2, 4] as const).map((step) => (
                          <button
                            key={step}
                            onClick={() => autoBeatCutClips(selectedBgm!.id, step, 'v1')}
                            className="py-1 rounded bg-[#23272f] hover:bg-[#303641] border border-[#30353f] text-zinc-200 text-[10px] font-medium transition"
                            title={`按每 ${step} 个鼓点自动裁齐 V1 片段节奏`}
                          >
                            每 {step} 拍卡点
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {(item.volume_keyframes?.length || 0) > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {item.volume_keyframes!.map((kf) => (
                        <span key={kf.id} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#121318] border border-[#30353f] text-[9px] font-mono text-zinc-200">
                          <span>◆ {kf.time.toFixed(1)}s · {Math.round(kf.volume * 100)}%</span>
                          <button
                            onClick={() => {
                              if (isBgm) deleteBgmVolumeKeyframe(selectedBgm!.id, kf.id)
                              else deleteVoiceoverVolumeKeyframe(selectedVo!.id, kf.id)
                            }}
                            className="text-zinc-500 hover:text-red-400"
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-1.5 pt-2 border-t border-[#24272E]">
                <button
                  onClick={() => {
                    if (isBgm) splitBgmAtTime(selectedBgm!.id, playhead)
                    else splitVoiceoverAtTime(selectedVo!.id, playhead)
                  }}
                  className="py-1.5 rounded bg-[#22252D] hover:bg-[#2C313C] text-[11px] text-zinc-200"
                >
                  分割
                </button>
                {isBgm && (
                  <button
                    onClick={() => duplicateBgmClip(selectedBgm!.id)}
                    className="py-1.5 rounded bg-[#22252D] hover:bg-[#2C313C] text-[11px] text-zinc-200"
                  >
                    复制
                  </button>
                )}
                <button
                  onClick={() => {
                    if (isBgm) deleteBgm(selectedBgm!.id)
                    else deleteVoiceover(selectedVo!.id)
                  }}
                  className="py-1.5 rounded bg-red-500/15 hover:bg-red-500/30 text-[11px] text-red-300"
                >
                  删除
                </button>
              </div>
            </div>
          )
        })()}

        {/* === JIANYING-STYLE DRAFT PARAMETERS PANEL (when nothing is selected!) === */}
        {inspectorTab !== 'subtitle' && !clip && !selectedAdj && !selectedBgm && !selectedVo && !selectedEffect && !selectedSticker && !selectedOverlay ? (
          <div className="inspector-project">
            <div className="inspector-empty">
              <MousePointer2 size={16} />
              <span>选择时间线片段，可编辑对应属性</span>
            </div>
            <InspectorSection title="草稿参数" expanded>
              <label className="inspector-form-row">
                <span>草稿名称</span>
                <input value={project.name} onChange={e => setProjectName(e.target.value)} />
              </label>
              <div className="inspector-form-row">
                <span>画布比例</span>
                <div className="inspector-choice">
                  {(['16:9', '9:16', '4:3'] as const).map(r => (
                    <button key={r} onClick={() => setAspectRatio(r)} aria-pressed={project.aspect_ratio === r}>{r}</button>
                  ))}
                </div>
              </div>
              <div className="inspector-form-row">
                <span>帧率</span>
                <div className="inspector-choice">
                  {[24, 30, 60].map(fps => (
                    <button key={fps} onClick={() => setProjectFps(fps)} aria-pressed={Math.round(project.fps) === fps}>
                      {fps} fps
                    </button>
                  ))}
                </div>
              </div>
              <label className="inspector-toggle">
                <span>导出时统一响度至 -14 LUFS</span>
                <input type="checkbox" checked={project.normalize_loudness} onChange={e => setNormalizeLoudness(e.target.checked)} />
              </label>
            </InspectorSection>
            <InspectorSection title="时间线轨道" expanded>
              <div className="inspector-tracks">
                <span>视频 {videoTrackCount}</span>
                <span>音频 {audioTrackCount}</span>
                <span>字幕 {subTrackCount}</span>
                <button onClick={() => addVideoTrack()}><Plus size={13} />视频轨</button>
                <button onClick={() => addAudioTrack()}><Plus size={13} />音频轨</button>
                <button onClick={() => addAdjustmentClip()}><Plus size={13} />调节层</button>
              </div>
            </InspectorSection>
            <InspectorSection title="项目详情">
              <div className="inspector-form-row">
                <span>本地存储</span>
                <span className="truncate" title={systemInfo?.projects_dir ? `${systemInfo.projects_dir}\\${project.id}` : project.id}>
                  {systemInfo?.projects_dir || '本地工程目录'}
                </span>
              </div>
              <div className="inspector-form-row"><span>色彩空间</span><span>Rec.709 / 10-bit Log</span></div>
            </InspectorSection>
          </div>
        ) : null}

        {inspectorTab === 'audio' && clip && asset && (
          asset.media_type === 'image' || asset.has_audio === false ? (
            <div className="inspector-empty flex-col">
              <AudioWaveform size={22} />
              <span>当前素材没有音轨</span>
              <button onClick={() => setInspectorTab('video')}>编辑画面</button>
            </div>
          ) : (
            <div className="inspector-audio">
              <InspectorSection title="音量与混音" expanded action={
                asset.separation_status === 'done'
                  ? <span className="inspector-status"><AudioWaveform size={14} />已分离</span>
                  : <button
                      className="inspector-tool"
                      onClick={triggerSingleSeparation}
                      disabled={asset.separation_status === 'running'}
                      title="在本机分离人声和背景音"
                    >
                      <AudioWaveform size={14} />
                      {asset.separation_status === 'running' ? '分离中…' : asset.separation_status === 'error' ? '重试分离' : '分离人声'}
                    </button>
              }>
                <div className="inspector-choice" role="group" aria-label="音轨保留模式">
                  {AUDIO_MODES.map(m => (
                    <button
                      key={m.id}
                      aria-pressed={clip.audio.mode === m.id}
                      onClick={() => updateClipAudio(clip.id, { mode: m.id })}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                {asset.separation_status !== 'done' && clip.audio.mode !== 'original' && (
                  <p className="inspector-note">先分离人声，才能单独调节人声与背景音。</p>
                )}
                <AudioSlider
                  label={asset.separation_status === 'done' ? '人声音量' : '片段音量'}
                  value={clip.audio.vocals_volume} max={2} step={0.05}
                  onBegin={pushUndoSnapshot}
                  onChange={(vocals_volume, drag) => updateClipAudio(clip.id, {
                    ...(asset.separation_status === 'done' ? { mode: 'custom' } : {}),
                    vocals_volume,
                  }, drag)}
                />
                {asset.separation_status === 'done' && (
                  <AudioSlider
                    label="背景音量"
                    value={clip.audio.background_volume} max={2} step={0.05}
                    onBegin={pushUndoSnapshot}
                    onChange={(background_volume, drag) => updateClipAudio(clip.id, { mode: 'custom', background_volume }, drag)}
                  />
                )}
                {(['fade_in', 'fade_out'] as const).map(key => (
                  <AudioSlider
                    key={key} label={key === 'fade_in' ? '淡入' : '淡出'}
                    value={clip.audio[key]} max={3} step={0.1} seconds
                    onBegin={pushUndoSnapshot}
                    onChange={(value, drag) => updateClipAudio(clip.id, { [key]: value }, drag)}
                  />
                ))}
              </InspectorSection>

              <InspectorSection title="降噪与增强" expanded action={
                <button
                  className="inspector-tool"
                  onClick={() => setAudioAbBypass(!audioAbBypass)}
                  aria-pressed={audioAbBypass}
                  title="切换原始音频与增强效果，仅影响试听"
                >
                  <Headphones size={14} />
                  {audioAbBypass ? '原声试听' : '效果试听'}
                </button>
              }>
                <label className="inspector-toggle" title="滤除低频风噪，自适应减轻底噪">
                  <span>降低风噪和底噪</span>
                  <input type="checkbox" checked={Boolean(clip.audio.denoise_enabled)}
                    onChange={e => updateClipAudio(clip.id, { denoise_enabled: e.target.checked })} />
                </label>
                {clip.audio.denoise_enabled && (
                  <AudioSlider
                    label="降噪强度"
                    value={clip.audio.denoise_strength ?? 0.6} min={0.1} max={1} step={0.05}
                    onBegin={pushUndoSnapshot}
                    onChange={(denoise_strength, drag) => updateClipAudio(clip.id, { denoise_strength }, drag)}
                  />
                )}
                <label className="inspector-toggle" title="通过均衡和动态压缩让人声更清晰">
                  <span>人声增强</span>
                  <input type="checkbox" checked={Boolean(clip.audio.voice_enhance)}
                    onChange={e => updateClipAudio(clip.id, { voice_enhance: e.target.checked })} />
                </label>
                <AudioSlider
                  label="齿音抑制" value={clip.audio.deess_strength ?? 0} max={1} step={0.01}
                  onBegin={pushUndoSnapshot}
                  onChange={(deess_strength, drag) => updateClipAudio(clip.id, { deess_strength }, drag)}
                />
                <AudioSlider
                  label="音高（半音）" value={clip.audio.pitch_semitones ?? 0} min={-12} max={12} step={1} semitones
                  onBegin={pushUndoSnapshot}
                  onChange={(pitch_semitones, drag) => updateClipAudio(clip.id, { pitch_semitones }, drag)}
                />
                <p className="inspector-note">音高与变声可叠加。到左侧「人声」生成同响度试听。</p>
                <label className="inspector-toggle" title="自动清理口播时，保留此片段的环境声和空镜">
                  <span>保护环境声与空镜</span>
                  <input type="checkbox" checked={Boolean(clip.ambient_protected || asset.ambient_protected)}
                    onChange={() => toggleClipAmbientProtected(clip.id)} />
                </label>
              </InspectorSection>

              <InspectorSection title="变声与音效" action={
                <span className="inspector-note">{VOICE_FX_CATALOG.find(x => x.id === clip.audio.voice_fx)?.label || '原声'}</span>
              }>
                <div className="inspector-effects">
                  {VOICE_FX_CATALOG.map(fx => (
                    <button
                      key={fx.id}
                      title={fx.desc}
                      aria-pressed={(clip.audio.voice_fx || 'none') === fx.id}
                      onClick={() => updateClipAudio(clip.id, { voice_fx: fx.id })}
                    >
                      {fx.label}
                    </button>
                  ))}
                </div>
                {clip.audio.voice_fx && clip.audio.voice_fx !== 'none' && (
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span className="inspector-note">{VOICE_FX_CATALOG.find(x => x.id === clip.audio.voice_fx)?.desc}</span>
                    <button onClick={() => updateClipAudio(clip.id, { voice_fx: 'none' })}>关闭变声预设</button>
                  </div>
                )}
              </InspectorSection>

              <InspectorSection title="声音衔接与响度">
                {(['audio_lead_in', 'audio_trail_out'] as const).map(key => (
                  <AudioSlider
                    key={key} label={key === 'audio_lead_in' ? '提前入声' : '延后出声'}
                    value={clip.audio[key] ?? 0} max={3} step={0.1} seconds
                    onBegin={pushUndoSnapshot}
                    onChange={(value, drag) => updateClipAudio(clip.id, { [key]: value }, drag)}
                  />
                ))}
                <label className="inspector-toggle">
                  <span>加速时自动静音</span>
                  <input type="checkbox" checked={clip.audio.mute_on_speedup}
                    onChange={e => updateClipAudio(clip.id, { mute_on_speedup: e.target.checked })} />
                </label>
                <label className="inspector-toggle">
                  <span>全片响度统一至 -14 LUFS</span>
                  <input type="checkbox" checked={project.normalize_loudness} onChange={e => setNormalizeLoudness(e.target.checked)} />
                </label>
              </InspectorSection>

              <button className="inspector-sync" onClick={() => applyAudioModeToAll(clip.audio)}>
                <Copy size={14} />将音频设置应用到全部片段
              </button>
            </div>
          )
        )}

        {/* === TAB 2: SVIP PRO COLOR (SCOPES + LUT + 3-WAY WHEELS + FILTERS + HSL + TONE CURVE) === */}
        {inspectorTab === 'color' && clip && asset && (
          <div className="inspector-color">
            {/* Live RGB Histogram & Luma Scope */}
            <ColorScopesCanvas />

            {/* 3D LUT & HDR Tone Mapping */}
            <InspectorSection title="LUT 与 HDR" expanded action={
              <label className="flex items-center gap-1.5 cursor-pointer">
                <span>启用 LUT</span>
                <input type="checkbox" checked={clip.color.lut_enabled} onChange={e => updateClipColor(clip.id, { lut_enabled: e.target.checked })} />
              </label>
            }>
              <select
                value={clip.color.lut_id || ''}
                onChange={(e) => updateClipColor(clip.id, { lut_id: e.target.value || null, lut_enabled: Boolean(e.target.value) })}
                className="w-full bg-[#121316] border border-[#2E323C] rounded px-2 py-1.5 text-xs text-zinc-100 outline-none focus:border-[#5ce5cb]"
              >
                <option value="">原片</option>
                {luts.map((l) => (
                  <option key={l.id} value={l.id}>{l.name}</option>
                ))}
              </select>
              <div>
                <div className="flex justify-between text-[11px] text-zinc-400 mb-0.5">
                  <span>LUT 强度</span>
                  <span className="font-mono text-[#5ce5cb]">{Math.round(clip.color.lut_intensity * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={clip.color.lut_intensity}
                  onMouseDown={pushUndoSnapshot}
                  onChange={(e) => updateClipColor(clip.id, { lut_intensity: parseFloat(e.target.value) }, true)}
                  className="w-full"
                />
              </div>
              <div className="pt-1 border-t border-[#262932]">
                <label className="block mb-1 text-zinc-400">HDR 色调映射</label>
                <select
                  value={clip.color.hdr_tone_map || 'none'}
                  onChange={(e) => updateClipColor(clip.id, { hdr_tone_map: e.target.value as HdrToneMapMode })}
                  className="w-full bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-[11px] text-zinc-100 outline-none focus:border-[#5ce5cb]"
                >
                  <option value="none">关闭（标准 SDR / Rec.709）</option>
                  <option value="hlg_to_709">HLG → Rec.709（iPhone / 相机 HLG HDR）</option>
                  <option value="pq_to_709">PQ (ST.2084 / HDR10) → Rec.709</option>
                </select>
              </div>
            </InspectorSection>

            <VisualRestorePanel key={clip.id + asset.id} projectId={project.id} clip={clip} asset={asset} />
            {/* Honest Video Denoise + Edge Sharpen (Not AI Super-Resolution) */}
            <InspectorSection title="导出去噪与锐化">
              <label className="flex items-center justify-between cursor-pointer">
                <span title="时空去噪与边缘锐化">降噪并锐化边缘</span>
                <input
                  type="checkbox"
                  checked={Boolean(clip.color.enhance_quality)}
                  onChange={(e) => updateClipColor(clip.id, { enhance_quality: e.target.checked })}
                  className="accent-[#5ce5cb]"
                />
              </label>
              <div>
                <div className="flex justify-between text-[10px] text-zinc-400 mb-0.5">
                  <span>夜景与室内降噪</span>
                  <span className="font-mono text-zinc-200">{Math.round((clip.color.video_denoise ?? 0) * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={clip.color.video_denoise ?? 0}
                  onChange={(e) => updateClipColor(clip.id, { video_denoise: parseFloat(e.target.value) })}
                  className="w-full"
                />
              </div>
            </InspectorSection>

            {/* Skin-Region Constrained Portrait Beauty (WebGL + Masked FFmpeg Export) */}
            <InspectorSection title="人像肤色修饰">
              <div className="grid grid-cols-4 gap-1">
                {[
                  { label: '关闭', s: 0, w: 0, r: 0 },
                  { label: '自然素颜', s: 0.35, w: 0.18, r: 0.12 },
                  { label: '清透', s: 0.58, w: 0.32, r: 0.22 },
                  { label: '精致上镜', s: 0.8, w: 0.45, r: 0.32 },
                ].map((bp) => {
                  const isAct =
                    Math.abs((clip.color.beauty_smooth ?? 0) - bp.s) < 0.05 &&
                    Math.abs((clip.color.beauty_whiten ?? 0) - bp.w) < 0.05
                  return (
                    <button
                      key={bp.label}
                      onClick={() =>
                        updateClipColor(clip.id, {
                          beauty_smooth: bp.s,
                          beauty_whiten: bp.w,
                          beauty_rosy: bp.r,
                        })
                      }
                      className={`py-1 rounded text-[10px] border transition ${
                        isAct
                          ? 'inspector-picked'
                          : 'border-[#2A2D35] bg-[#121316] text-zinc-300 hover:border-zinc-500'
                      }`}
                    >
                      {bp.label}
                    </button>
                  )
                })}
              </div>
              <div className="space-y-1.5">
                {[
                  { key: 'beauty_smooth', label: '磨皮平滑（保边护发）', val: clip.color.beauty_smooth ?? 0 },
                  { key: 'beauty_whiten', label: '肤色通透美白', val: clip.color.beauty_whiten ?? 0 },
                  { key: 'beauty_rosy', label: '气色红润', val: clip.color.beauty_rosy ?? 0 },
                ].map((item) => (
                  <div key={item.key}>
                    <div className="flex justify-between text-[10px] text-zinc-400">
                      <span>{item.label}</span>
                      <span className="font-mono text-zinc-200">{Math.round(item.val * 100)}</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.02}
                      value={item.val}
                      onMouseDown={pushUndoSnapshot}
                      onChange={(e) => updateClipColor(clip.id, { [item.key]: parseFloat(e.target.value) }, true)}
                      className="w-full"
                    />
                  </div>
                ))}
              </div>
            </InspectorSection>

            {/* SVIP Wave-4: Smart Portrait Relighting (智能人像补光 — WebGL + 10-bit Baked LUT 1:1) */}
            <InspectorSection title="人像补光">
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    { id: 'portrait', label: '人像肤色' },
                    { id: 'backlight', label: '逆光补偿' },
                    { id: 'studio', label: '影棚主光' },
                  ] as Array<{ id: RelightMode; label: string }>
                ).map((rm) => {
                  const act = (clip.color.relight_mode || 'portrait') === rm.id
                  return (
                    <button
                      key={rm.id}
                      onClick={() =>
                        updateClipColor(clip.id, {
                          relight_mode: rm.id,
                          relight_intensity: (clip.color.relight_intensity ?? 0) > 0.01 ? clip.color.relight_intensity : 0.45,
                        })
                      }
                      className={`py-1 rounded text-[10px] border transition ${
                        act
                          ? 'inspector-picked'
                          : 'border-[#2A2D35] bg-[#121316] text-zinc-300 hover:border-zinc-500'
                      }`}
                    >
                      {rm.label}
                    </button>
                  )
                })}
              </div>
              <div className="grid grid-cols-4 gap-1">
                {[
                  { label: '关闭', i: 0, w: 0.15, m: 'portrait' as RelightMode },
                  { label: '柔光补脸', i: 0.42, w: 0.15, m: 'portrait' as RelightMode },
                  { label: '逆光强补', i: 0.65, w: 0.08, m: 'backlight' as RelightMode },
                  { label: '暖阳金光', i: 0.52, w: 0.72, m: 'studio' as RelightMode },
                ].map((rp) => {
                  const isAct =
                    Math.abs((clip.color.relight_intensity ?? 0) - rp.i) < 0.04 &&
                    (rp.i === 0 || (clip.color.relight_mode || 'portrait') === rp.m)
                  return (
                    <button
                      key={rp.label}
                      onClick={() =>
                        updateClipColor(clip.id, {
                          relight_intensity: rp.i,
                          relight_warmth: rp.w,
                          relight_mode: rp.m,
                        })
                      }
                      className={`py-1 rounded text-[10px] border transition ${
                        isAct
                          ? 'inspector-picked'
                          : 'border-[#2A2D35] bg-[#121316] text-zinc-300 hover:border-zinc-500'
                      }`}
                    >
                      {rp.label}
                    </button>
                  )
                })}
              </div>
              <div className="space-y-1.5">
                <div>
                  <div className="flex justify-between text-[10px] text-zinc-400">
                    <span>补光强度</span>
                    <span className="font-mono text-zinc-200">{Math.round((clip.color.relight_intensity ?? 0) * 100)}</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.02}
                    value={clip.color.relight_intensity ?? 0}
                    onMouseDown={pushUndoSnapshot}
                    onChange={(e) => updateClipColor(clip.id, { relight_intensity: parseFloat(e.target.value) }, true)}
                    className="w-full"
                  />
                </div>
                <div>
                  <div className="flex justify-between text-[10px] text-zinc-400">
                    <span>光线色温（冷白 ↔ 暖阳）</span>
                    <span className="font-mono text-zinc-200">{Math.round((clip.color.relight_warmth ?? 0.15) * 100)}</span>
                  </div>
                  <input
                    type="range"
                    min={-1}
                    max={1}
                    step={0.04}
                    value={clip.color.relight_warmth ?? 0.15}
                    onMouseDown={pushUndoSnapshot}
                    onChange={(e) => updateClipColor(clip.id, { relight_warmth: parseFloat(e.target.value) }, true)}
                    className="w-full"
                  />
                </div>
              </div>
            </InspectorSection>

            {/* SVIP Master Filter Presets */}
            <InspectorSection title="滤镜预设">
              <div className="grid grid-cols-4 gap-1">
                {FILTER_PRESETS.map((fp) => {
                  const active = (clip.color.filter_preset || 'none') === fp.id
                  return (
                    <button
                      key={fp.id}
                      onClick={() => updateClipColor(clip.id, { filter_preset: fp.id })}
                      className={`p-1 rounded border text-center transition ${
                        active ? 'inspector-picked' : 'border-[#2A2D35] bg-[#1C1E24] hover:border-zinc-500'
                      }`}
                    >
                      <div className={`h-4 rounded-sm bg-gradient-to-r ${fp.swatch} mb-1`} />
                      <div className="text-[10px] text-zinc-200 truncate">{fp.label}</div>
                    </button>
                  )
                })}
              </div>
            </InspectorSection>

            {/* Pro Tone & Detail Sliders */}
            <InspectorSection title="基础调色" expanded action={
                <button
                  onClick={() => {
                    const idCurve = [
                      { x: 0, y: 0 },
                      { x: 0.33, y: 0.33 },
                      { x: 0.67, y: 0.67 },
                      { x: 1, y: 1 },
                    ]
                    updateClipColor(clip.id, {
                      brightness: 0,
                      contrast: 1,
                      saturation: 1,
                      temperature: 0,
                      tint: 0,
                      hdr_tone_map: 'none',
                      highlights: 0,
                      shadows: 0,
                      sharpness: 0,
                      vignette: 0,
                      video_denoise: 0,
                      filter_preset: 'none',
                      enhance_quality: false,
                      hsl: {},
                      tone_curve: idCurve,
                      tone_curve_r: idCurve,
                      tone_curve_g: idCurve,
                      tone_curve_b: idCurve,
                      wheel_shadows_r: 0,
                      wheel_shadows_g: 0,
                      wheel_shadows_b: 0,
                      wheel_shadows_y: 0,
                      wheel_mids_r: 0,
                      wheel_mids_g: 0,
                      wheel_mids_b: 0,
                      wheel_mids_y: 0,
                      wheel_highs_r: 0,
                      wheel_highs_g: 0,
                      wheel_highs_b: 0,
                      wheel_highs_y: 0,
                      beauty_smooth: 0,
                      beauty_whiten: 0,
                      beauty_rosy: 0,
                      relight_intensity: 0,
                      relight_warmth: 0.15,
                      relight_mode: 'portrait',
                    })
                  }}
                  className="text-[11px] text-zinc-400 hover:text-zinc-100 flex items-center gap-1"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>全部重置</span>
                </button>
            }>

              {[
                { key: 'brightness', label: '亮度', min: -0.4, max: 0.4, step: 0.01, val: clip.color.brightness, fmt: (v: number) => `${Math.round(v * 100)}` },
                { key: 'contrast', label: '对比度', min: 0.5, max: 1.8, step: 0.02, val: clip.color.contrast, fmt: (v: number) => `${Math.round(v * 100)}%` },
                { key: 'saturation', label: '饱和度', min: 0, max: 2, step: 0.02, val: clip.color.saturation, fmt: (v: number) => `${Math.round(v * 100)}%` },
                { key: 'temperature', label: '色温 (冷/暖)', min: -1, max: 1, step: 0.02, val: clip.color.temperature, fmt: (v: number) => `${Math.round(v * 100)}` },
                { key: 'tint', label: '色调 Tint (绿/品红)', min: -1, max: 1, step: 0.02, val: clip.color.tint ?? 0, fmt: (v: number) => `${Math.round(v * 100)}` },
                { key: 'highlights', label: '高光恢复', min: -1, max: 1, step: 0.02, val: clip.color.highlights ?? 0, fmt: (v: number) => `${Math.round(v * 100)}` },
                { key: 'shadows', label: '阴影提亮', min: -1, max: 1, step: 0.02, val: clip.color.shadows ?? 0, fmt: (v: number) => `${Math.round(v * 100)}` },
                { key: 'sharpness', label: '清晰度锐化', min: 0, max: 1, step: 0.02, val: clip.color.sharpness ?? 0, fmt: (v: number) => `${Math.round(v * 100)}%` },
                { key: 'vignette', label: '电影暗角', min: 0, max: 1, step: 0.02, val: clip.color.vignette ?? 0, fmt: (v: number) => `${Math.round(v * 100)}%` },
              ].map((s) => (
                <div key={s.key}>
                  <div className="flex justify-between text-[10px] text-zinc-400 mb-0.5">
                    <span>{s.label}</span>
                    <span className="font-mono text-zinc-200">{s.fmt(s.val)}</span>
                  </div>
                  <input
                    type="range"
                    min={s.min}
                    max={s.max}
                    step={s.step}
                    value={s.val}
                    onMouseDown={pushUndoSnapshot}
                    onChange={(e) => updateClipColor(clip.id, { [s.key]: parseFloat(e.target.value) }, true)}
                    className="w-full"
                  />
                </div>
              ))}
            </InspectorSection>

            {/* Interactive Master + R/G/B Tone Curves (WebGL + 10-bit 3D LUT Export Synced) */}
            <ToneCurveEditor
              points={clip.color.tone_curve}
              color={clip.color}
              onCommitSnapshot={pushUndoSnapshot}
              onChange={(pts, skipHistory) => updateClipToneCurve(clip.id, pts, skipHistory)}
              onChangeChannel={(ch, pts, skipHistory) =>
                updateClipToneCurveChannel(clip.id, ch, pts, skipHistory)
              }
            />

            {/* SVIP 6-Channel HSL Selective Color Grading */}
            <InspectorSection title="HSL 分色">
              <div className="flex items-center justify-between gap-1">
                {HSL_COLORS.map((hc) => (
                  <button
                    key={hc.id}
                    onClick={() => setActiveHslColor(hc.id)}
                    className={`flex-1 py-1 rounded flex flex-col items-center gap-0.5 border transition ${
                      activeHslColor === hc.id ? 'inspector-picked' : 'border-transparent hover:bg-[#22252D]'
                    }`}
                  >
                    <span className={`w-3.5 h-3.5 rounded-full ${hc.dot} ring-1 ring-white/25`} />
                    <span className="text-[9px] text-zinc-300">{hc.label}</span>
                  </button>
                ))}
              </div>
              <div className="space-y-1.5 pt-1">
                {[
                  { k: 'hue', label: '色相 (H)', val: curHsl.hue },
                  { k: 'sat', label: '饱和度 (S)', val: curHsl.sat },
                  { k: 'lum', label: '明度 (L)', val: curHsl.lum },
                ].map((item) => (
                  <div key={item.k}>
                    <div className="flex justify-between text-[10px] text-zinc-400">
                      <span>{item.label}</span>
                      <span className="font-mono text-zinc-200">{Math.round(item.val * 100)}</span>
                    </div>
                    <input
                      type="range"
                      min={-1}
                      max={1}
                      step={0.05}
                      value={item.val}
                      onMouseDown={pushUndoSnapshot}
                      onChange={(e) =>
                        updateClipHsl(clip.id, activeHslColor, { [item.k]: parseFloat(e.target.value) }, true)
                      }
                      className="w-full"
                    />
                  </div>
                ))}
              </div>
            </InspectorSection>

            {/* 3-Way Film Color Wheels (Lift / Gamma / Gain + Y) */}
            <ThreeWayColorWheels
              color={clip.color}
              onCommitSnapshot={pushUndoSnapshot}
              onChange={(patch, skipHistory) => updateClipColor(clip.id, patch, skipHistory)}
            />

            {/* Shot Color Matching + Reusable Personal Color Presets */}
            <InspectorSection title="镜头匹配与调色预设">
              <div className="flex items-center gap-1.5">
                <select
                  value={refClipId}
                  onChange={(e) => setRefClipId(e.target.value)}
                  className="flex-1 min-w-0 bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-[11px] text-zinc-200"
                >
                  <option value="">选择参考镜头...</option>
                  {project.clips
                    .filter((c) => !c.disabled && c.id !== clip.id)
                    .map((c, idx) => {
                      const a = project.assets.find((x) => x.id === c.asset_id)
                      return (
                        <option key={c.id} value={c.id}>
                          [{c.track}] #{idx + 1} {a?.name || c.id}
                        </option>
                      )
                    })}
                </select>
                <button
                  onClick={triggerColorMatch}
                  disabled={matchingColor || !refClipId}
                  className="px-2.5 py-1 rounded bg-[#23272f] hover:bg-[#303641] disabled:opacity-40 border border-transparent text-[#5ce5cb] text-[11px] font-medium shrink-0"
                >
                  {matchingColor ? '匹配中...' : '匹配色彩'}
                </button>
              </div>

              {/* Save / Reuse Personal Color Presets */}
              <div className="pt-2 border-t border-[#262A34] space-y-1.5">
                <div className="flex items-center gap-1">
                  <input
                    value={newColorPresetName}
                    onChange={(e) => setNewColorPresetName(e.target.value)}
                    placeholder="保存当前调色组合为个人预设..."
                    className="flex-1 bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-[10px] text-zinc-200 outline-none focus:border-[#5ce5cb]"
                  />
                  <button
                    onClick={handleSaveColorPreset}
                    className="px-2 py-1 rounded bg-[#232734] hover:bg-[#2E3446] text-zinc-200 text-[10px] flex items-center gap-0.5 shrink-0"
                  >
                    <Bookmark className="w-3 h-3 text-[#5ce5cb]" />
                    <span>保存</span>
                  </button>
                </div>
                {(userPresets?.color_presets?.length || 0) > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {userPresets!.color_presets.map((cp) => (
                      <div key={cp.id} className="flex items-center bg-[#121318] border border-[#2E3340] rounded text-[10px] overflow-hidden">
                        <button
                          onClick={() => {
                            updateClipColor(clip.id, cp.color)
                            showToast(`已套用个人调色预设「${cp.name}」`, 'success')
                          }}
                          className="px-2 py-0.5 text-zinc-200 hover:bg-[#222634]"
                        >
                          {cp.name}
                        </button>
                        <button
                          onClick={async () => {
                            await api.deletePreset('color', cp.id)
                            await refreshPresets()
                          }}
                          className="px-1 text-zinc-500 hover:text-red-400"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </InspectorSection>

            <button
              onClick={() => applyColorToSameDevice(clip.id)}
              className="w-full py-1.5 rounded-md bg-[#23272f] hover:bg-[#303641] border border-transparent text-xs text-[#5ce5cb] font-medium flex items-center justify-center gap-1.5 transition"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>应用到全部同设备片段</span>
            </button>
          </div>
        )}

        {/* === TAB 3: VIDEO (PHOTO STUDIO + KEYFRAMES + SPEED/OPTICAL FLOW + STABILIZE + MASK + CHROMA KEY) === */}
        {inspectorTab === 'video' && clip && (
          <div className="inspector-video">
            {/* Dedicated Photo Editing & Crop Studio Card when an Image Clip is Selected */}
            {asset?.media_type === 'image' && (() => {
              const curDur = Math.round(clipDuration(clip) * 10) / 10
              const crop = clip.transform.crop || { top: 0, bottom: 0, left: 0, right: 0, ratio: 'free' as const }
              const quickPhotoCrop = (ratio: CropSettings['ratio']) => {
                if (ratio === 'free') {
                  updateClipCrop(clip.id, { top: 0, bottom: 0, left: 0, right: 0, ratio: 'free' })
                  return
                }
                const srcRatio = asset.width > 0 && asset.height > 0 ? asset.width / asset.height : 4 / 3
                const map: Record<Exclude<CropSettings['ratio'], 'free'>, number> = {
                  '16:9': 16 / 9,
                  '9:16': 9 / 16,
                  '4:3': 4 / 3,
                  '3:4': 3 / 4,
                  '1:1': 1,
                  '2.35:1': 2.35,
                }
                const tgt = map[ratio]
                if (srcRatio > tgt) {
                  const keepW = tgt / srcRatio
                  const side = Math.round(Math.min(0.45, Math.max(0, (1 - keepW) / 2)) * 10000) / 10000
                  updateClipCrop(clip.id, { top: 0, bottom: 0, left: side, right: side, ratio })
                } else {
                  const keepH = srcRatio / tgt
                  const tb = Math.round(Math.min(0.45, Math.max(0, (1 - keepH) / 2)) * 10000) / 10000
                  updateClipCrop(clip.id, { left: 0, right: 0, top: tb, bottom: tb, ratio })
                }
              }
              return (
                <div className="inspector-block space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-zinc-100 flex items-center gap-1">
                      <ImageIcon className="w-3.5 h-3.5" />
                      图片构图
                    </span>
                    <span className="text-[10px] font-mono text-zinc-300 bg-black/40 px-1.5 py-0.5 rounded">
                      {asset.width}×{asset.height}
                    </span>
                  </div>

                  <button
                    onClick={() => openCropModal(clip.id)}
                    className="w-full py-2 rounded-md inspector-primary text-xs font-bold flex items-center justify-center gap-1.5 shadow transition"
                  >
                    <Crop className="w-3.5 h-3.5" />
                    <span>打开裁剪框</span>
                  </button>

                  {/* 1-Click Aspect Ratio Crop */}
                  <div className="space-y-1">
                    <div className="text-zinc-400">按比例裁剪</div>
                    <div className="grid grid-cols-3 gap-1">
                      {(
                        [
                          { id: '16:9', label: '16:9 横屏' },
                          { id: '9:16', label: '9:16 竖屏' },
                          { id: '4:3', label: '4:3 相机' },
                          { id: '3:4', label: '3:4 小红书' },
                          { id: '1:1', label: '1:1 正方' },
                          { id: 'free', label: '还原原图' },
                        ] as const
                      ).map((r) => (
                        <button
                          key={r.id}
                          onClick={() => quickPhotoCrop(r.id)}
                          className={`py-1 rounded text-[10px] border transition ${
                            crop.ratio === r.id
                              ? 'inspector-picked'
                              : 'bg-[#121318] border-[#2B2F3B] text-zinc-300 hover:border-zinc-500'
                          }`}
                        >
                          {r.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Image Display Duration */}
                  <div className="space-y-1 pt-1.5 border-t border-[#28303E]">
                    <div className="flex items-center justify-between text-[10px] text-zinc-400">
                      <span>图片展示时长</span>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={0.5}
                          max={60}
                          step={0.5}
                          value={curDur}
                          onChange={(e) => updateImageClipDuration(clip.id, parseFloat(e.target.value) || 4)}
                          className="w-14 bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 text-right font-mono text-[11px] text-[#5ce5cb]"
                        />
                        <span className="text-zinc-400">秒</span>
                      </div>
                    </div>
                    <div className="grid grid-cols-6 gap-1">
                      {[2, 3, 4, 5, 8, 10].map((sec) => (
                        <button
                          key={sec}
                          onClick={() => updateImageClipDuration(clip.id, sec)}
                          className={`py-0.5 rounded text-[10px] font-mono border transition ${
                            Math.abs(curDur - sec) < 0.15
                              ? 'inspector-picked'
                              : 'bg-[#121318] border-[#2B2F3B] text-zinc-300 hover:bg-[#222633]'
                          }`}
                        >
                          {sec}s
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Ken Burns Photo Motion Presets */}
                  <div className="space-y-1 pt-1.5 border-t border-[#28303E]">
                    <div className="text-zinc-400">图片运镜</div>
                    <div className="grid grid-cols-3 gap-1">
                      {(
                        [
                          { id: 'zoom_in', label: '缓慢推进' },
                          { id: 'zoom_out', label: '缓慢拉远' },
                          { id: 'pan_left', label: '左→右摇镜' },
                          { id: 'pan_right', label: '右→左摇镜' },
                          { id: 'pan_down', label: '上→下摇镜' },
                          { id: 'none', label: '保持静止' },
                        ] as const
                      ).map((kb) => (
                        <button
                          key={kb.id}
                          onClick={() => applyPhotoKenBurns(clip.id, kb.id)}
                          className="py-1 rounded text-[10px] bg-[#121318] hover:bg-[#232836] border border-[#2B2F3B] hover:border-transparent text-zinc-200 transition"
                        >
                          {kb.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )
            })()}

            <InspectorSection title="画面变换" expanded>
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    { id: 'contain', label: '完整居中' },
                    { id: 'cover', label: '铺满裁切' },
                    { id: 'blur_bg', label: '模糊背景' },
                  ] as Array<{ id: FitMode; label: string }>
                ).map((m) => (
                  <button
                    key={m.id}
                    onClick={() => updateClipTransform(clip.id, { fit_mode: m.id })}
                    className={`py-1 rounded text-[11px] border ${
                      clip.transform.fit_mode === m.id ? 'inspector-picked' : 'bg-[#1C1E24] border-[#2A2D35] text-zinc-300'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              <div>
                <div className="flex justify-between text-[11px] text-zinc-400 mb-0.5">
                  <span>缩放</span>
                  <span className="font-mono text-zinc-200">{Math.round(clip.transform.scale * 100)}%</span>
                </div>
                <input type="range" min={0.2} max={2.5} step={0.05} value={clip.transform.scale} onMouseDown={pushUndoSnapshot} onChange={(e) => updateClipTransform(clip.id, { scale: parseFloat(e.target.value) }, true)} className="w-full" />
              </div>

              <div>
                <div className="flex justify-between text-[11px] text-zinc-400 mb-0.5">
                  <span>不透明度</span>
                  <span className="font-mono text-zinc-200">{Math.round((clip.transform.opacity ?? 1) * 100)}%</span>
                </div>
                <input type="range" min={0} max={1} step={0.02} value={clip.transform.opacity ?? 1} onMouseDown={pushUndoSnapshot} onChange={(e) => updateClipTransform(clip.id, { opacity: parseFloat(e.target.value) }, true)} className="w-full" />
              </div>

              <div>
                <div className="flex justify-between text-[11px] text-zinc-400 mb-0.5">
                  <span>旋转</span>
                  <span className="font-mono text-zinc-200">{(clip.transform.rotation || 0).toFixed(1)}°</span>
                </div>
                <input
                  type="range"
                  min={-180}
                  max={180}
                  step={0.5}
                  value={clip.transform.rotation || 0}
                  onMouseDown={pushUndoSnapshot}
                  onChange={(e) => updateClipTransform(clip.id, { rotation: parseFloat(e.target.value) }, true)}
                  className="w-full"
                />
              </div>

              {/* Blend Mode & V2..V8 Overlay Embedded Audio */}
              <div className="space-y-2 pt-1.5 border-t border-[#24272E]">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">混合模式</label>
                  <select
                    value={clip.transform.blend_mode || 'normal'}
                    onChange={(e) => updateClipBlendMode(clip.id, e.target.value as BlendMode)}
                    className="w-full bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-xs text-zinc-100"
                  >
                    {BLEND_MODE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>
                {clip.track !== 'V1' && (
                  <label className="flex items-center justify-between text-[11px] text-zinc-200 cursor-pointer">
                    <span>{clip.sync_master_id ? '多机位仅保留主机声音' : `画中画保留原视频声音 (${clip.track} 出声)`}</span>
                    <input
                      type="checkbox"
                      disabled={!!clip.sync_master_id}
                      checked={!clip.sync_master_id && (clip.overlay_audio_enabled ?? true)}
                      onChange={() => toggleClipOverlayAudio(clip.id)}
                      className="accent-[#5ce5cb]"
                    />
                  </label>
                )}
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-zinc-400">快捷操作</span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => updateClipTransform(clip.id, { flip_horizontal: !clip.transform.flip_horizontal })}
                    className={`px-2 py-1 rounded border text-[11px] ${
                      clip.transform.flip_horizontal ? 'inspector-picked' : 'bg-[#1E2026] border-[#2E323C] text-zinc-200'
                    }`}
                  >
                    镜像
                  </button>
                  <button
                    onClick={() => {
                      let next = (((clip.transform.rotation + 90 + 180) % 360) + 360) % 360 - 180
                      if (next === -180) next = 180
                      updateClipTransform(clip.id, { rotation: Math.round(next) })
                    }}
                    className="px-2 py-1 rounded bg-[#1E2026] border border-[#2E323C] text-[11px] text-zinc-200 flex items-center gap-0.5"
                    title="顺时针旋转 90°（自动归入 -180°~180°）"
                  >
                    <RotateCw className="w-3 h-3" />
                    <span>{Math.round(clip.transform.rotation)}°</span>
                  </button>
                  <button
                    onClick={() => updateClipTrack(clip.id, clip.track === 'V1' ? 'V2' : 'V1')}
                    className="px-2 py-1 rounded bg-[#1E2026] border border-[#2E323C] text-[11px] text-zinc-200"
                  >
                    {clip.track}
                  </button>
                </div>
              </div>
            </InspectorSection>

            <InspectorSection title={`关键帧动画 (${clip.keyframes?.length || 0})`} expanded action={
              !!clip.keyframes?.length && <button onClick={() => clearKeyframes(clip.id)}>清空</button>
            }>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  onClick={() => addKeyframeAtPlayhead(clip.id)}
                  className="py-1.5 rounded inspector-primary font-semibold text-[11px] flex items-center justify-center gap-1"
                >
                  <Diamond className="w-3 h-3 fill-current" />
                  <span>添加关键帧</span>
                </button>
                <button
                  onClick={() => applySlowZoomKeyframes(clip.id)}
                  className="py-1.5 rounded bg-[#242834] hover:bg-[#2F3545] border border-[#353B4C] text-zinc-200 text-[11px]"
                  title="自动生成 Vlog 经典 1.0x → 1.15x 缓慢推进镜头"
                >
                  缓慢推进
                </button>
              </div>
              {(clip.keyframes?.length || 0) > 0 && (
                <div className="space-y-1 pt-1">
                  {clip.keyframes!.map((kf) => (
                    <div key={kf.id} className="flex items-center justify-between gap-1 bg-[#121318] border border-[#30353f] rounded px-1.5 py-0.5 text-[10px]">
                      <button
                        onClick={() => setPlayhead(clip.timeline_start + kf.time)}
                        className="font-mono text-zinc-200 hover:underline truncate"
                      >
                        ◆ {kf.time.toFixed(1)}s ({Math.round(kf.scale * 100)}%)
                      </button>
                      <div className="flex items-center gap-1 shrink-0">
                        <select
                          value={kf.easing || 'linear'}
                          onChange={(e) =>
                            updateClipKeyframe(clip.id, kf.id, { easing: e.target.value as KeyframeEasing })
                          }
                          title="关键帧缓动曲线"
                          className="bg-[#1A1D26] border border-[#2F3545] rounded px-1 py-0.2 text-[9px] text-zinc-200 outline-none"
                        >
                          <option value="linear">线性</option>
                          <option value="ease_in_out">缓入缓出</option>
                          <option value="ease_in">缓入</option>
                          <option value="ease_out">缓出</option>
                        </select>
                        <button onClick={() => deleteKeyframe(clip.id, kf.id)} className="text-zinc-500 hover:text-red-400">×</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </InspectorSection>

            {/* Speed: Normal & Visual Curve Speed Editor + Optical Flow */}
            <InspectorSection title="变速" expanded action={
              <span className="inspector-note">{clipHasSpeedCurve(clip) ? '曲线生效' : `${clip.speed.toFixed(2)}×`}</span>
            }>
              <div className="inspector-choice">
                <button onClick={() => setSpeedTab('normal')} aria-pressed={speedTab === 'normal'}>常规变速</button>
                <button onClick={() => setSpeedTab('curve')} aria-pressed={speedTab === 'curve'}>曲线变速</button>
              </div>

              {speedTab === 'normal' ? (
                <div className="space-y-2">
                  <div className="grid grid-cols-5 gap-1">
                    {[0.5, 1, 1.5, 2, 4].map((sp) => (
                      <button
                        key={sp}
                        onClick={() => updateClipSpeed(clip.id, sp)}
                        className={`py-1 rounded text-[11px] font-mono border transition ${
                          !clipHasSpeedCurve(clip) && Math.abs(clip.speed - sp) < 0.05
                            ? 'inspector-picked'
                            : 'bg-[#121318] border-[#2A2D35] text-zinc-300 hover:bg-[#252830]'
                        }`}
                      >
                        {sp}x
                      </button>
                    ))}
                  </div>
                  <input
                    type="range"
                    min={0.25}
                    max={8}
                    step={0.25}
                    value={clip.speed}
                    onChange={(e) => updateClipSpeed(clip.id, parseFloat(e.target.value))}
                    className="w-full"
                  />
                </div>
              ) : (
                <SpeedCurveEditor
                  clip={clip}
                  playhead={playhead}
                  onCommitSnapshot={pushUndoSnapshot}
                  onChange={(preset, pts, skipHistory) =>
                    updateClipSpeedCurve(clip.id, preset, pts, skipHistory)
                  }
                />
              )}

              {(clip.speed < 0.99 || clipHasSpeedCurve(clip)) && (
                <label className="inspector-toggle" title="导出时使用 FFmpeg minterpolate 光流补帧">
                  <span>慢动作光流补帧</span>
                  <input
                    type="checkbox"
                    checked={Boolean(clip.optical_flow)}
                    onChange={(e) => updateClipOpticalFlow(clip.id, e.target.checked)}
                    className="accent-[#5ce5cb]"
                  />
                </label>
              )}
            </InspectorSection>

            {/* SVIP Wave-2: AI No-Green-Screen Portrait Matting & DSLR Bokeh */}
            <InspectorSection title="人像抠像与虚化" action={
              <span className="inspector-note">{systemInfo?.cuda_available ? 'GPU 加速' : '本地处理'}</span>
            }>
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    { id: 'transparent', label: '透明叠 V2' },
                    { id: 'bokeh', label: '背景虚化' },
                    { id: 'green_screen', label: '转纯绿幕' },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    onClick={() => setMattingMode(m.id)}
                    className={`py-1 rounded text-[10px] border transition ${
                      mattingMode === m.id
                        ? 'inspector-picked'
                        : 'bg-[#121316] border-[#2A2D35] text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              {mattingMode === 'bokeh' && (
                <div>
                  <div className="flex justify-between text-[10px] text-zinc-400">
                    <span>虚化强度</span>
                    <span className="font-mono text-zinc-200">{bokehBlur}</span>
                  </div>
                  <input
                    type="range"
                    min={8}
                    max={48}
                    step={2}
                    value={bokehBlur}
                    onChange={(e) => setBokehBlur(parseInt(e.target.value, 10))}
                    className="w-full"
                  />
                </div>
              )}
              <button
                onClick={triggerPortraitMatting}
                className="w-full py-1.5 rounded bg-[#23272f] hover:bg-[#303641] border border-[#30353f] text-zinc-200 text-[11px] font-semibold transition"
              >
                {mattingMode === 'transparent'
                  ? '抠出人像并叠加到 V2'
                  : mattingMode === 'bokeh'
                    ? '生成背景虚化片段'
                    : '生成绿幕片段'}
              </button>
            </InspectorSection>

            {/* Local Video Stabilization (with Crop Ratio Indicator) & Video Reverse */}
            <InspectorSection title="防抖与倒放" action={
                <button
                  onClick={() => {
                    const pct = stabStrength === 'mild' ? 5 : stabStrength === 'strong' ? 12 : 8
                    setStabilizeCropPreview(stabilizeCropPreview ? null : pct)
                  }}
                  title="在预览画布上显示防抖裁切安全框"
                  aria-pressed={!!stabilizeCropPreview}
                >
                  {stabilizeCropPreview ? `裁切框 -${stabilizeCropPreview}%` : '预览裁切框'}
                </button>
            }>
              <div className="flex items-center gap-1.5">
                <select
                  value={stabStrength}
                  onChange={(e) => setStabStrength(e.target.value as 'mild' | 'medium' | 'strong')}
                  className="bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-[11px] text-zinc-200"
                >
                  <option value="mild">轻度防抖 (裁5%)</option>
                  <option value="medium">标准防抖 (裁8%)</option>
                  <option value="strong">强力防抖 (裁12%)</option>
                </select>
                <button
                  onClick={triggerStabilize}
                  className="flex-1 py-1 rounded bg-[#23272f] hover:bg-[#303641] border border-[#30353f] text-zinc-200 text-[11px] font-medium"
                >
                  生成防抖片段
                </button>
              </div>
              <button
                onClick={triggerReverseClip}
                className="w-full py-1.5 rounded bg-[#222633] hover:bg-[#2C3142] border border-[#343A4C] text-zinc-200 text-[11px] flex items-center justify-center gap-1.5 transition"
              >
                <Rewind className="w-3.5 h-3.5 text-[#5ce5cb]" />
                <span>倒放片段与声音</span>
              </button>
            </InspectorSection>

            {/* SVIP Real-time Mask (Linear / Circle / Rect / Mirror + On-Canvas Gizmo + Keyframes) */}
            <InspectorSection title="蒙版" action={
              curMask.type !== 'none' && (
                <button onClick={() => setShowMaskGizmo(!showMaskGizmo)} aria-pressed={showMaskGizmo}>
                  {showMaskGizmo ? '隐藏手柄' : '显示手柄'}
                </button>
              )
            }>
              <div className="grid grid-cols-6 gap-1">
                {(
                  [
                    { id: 'none', label: '无' },
                    { id: 'linear', label: '线性' },
                    { id: 'circle', label: '圆形' },
                    { id: 'rect', label: '矩形' },
                    { id: 'mirror', label: '镜面' },
                    { id: 'pen', label: '钢笔' },
                  ] as Array<{ id: MaskType; label: string }>
                ).map((m) => (
                  <button
                    key={m.id}
                    onClick={() => {
                      if (m.id === 'pen') {
                        setShowMaskGizmo(true)
                        if (!curMask.points || curMask.points.length < 3) {
                          updateClipMask(clip.id, {type:'pen', points:starterPen(), feather:0.02, keyframes:[]})
                          return
                        }
                      }
                      updateClipMask(clip.id, { type: m.id })
                    }}
                    className={`py-1 rounded text-[10px] border ${
                      curMask.type === m.id
                        ? 'inspector-picked'
                        : 'bg-[#121316] border-[#2A2D35] text-zinc-400'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              {curMask.type !== 'none' && (
                <div className="space-y-1.5 pt-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <button
                      onClick={() => addMaskKeyframeAtPlayhead(clip.id)}
                      className="flex-1 py-1 rounded bg-[#23272f] hover:bg-[#303641] border border-[#30353f] text-zinc-200 text-[10px] font-medium flex items-center justify-center gap-1 transition"
                    >
                      <Diamond className="w-2.5 h-2.5 fill-current" />
                      <span>打蒙版关键帧 ({maskKeyframes.length})</span>
                    </button>
                    {maskKeyframes.length > 0 && (
                      <button
                        onClick={() => clearMaskKeyframes(clip.id)}
                        className="px-2 py-1 rounded bg-[#121316] border border-[#2A2D35] text-[10px] text-zinc-400 hover:text-red-300"
                      >
                        清空
                      </button>
                    )}
                  </div>
                  {maskKeyframes.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {maskKeyframes.map((mkf) => (
                        <div
                          key={mkf.id}
                          className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#121318] border border-[#30353f] text-[9px]"
                        >
                          <button
                            onClick={() => setPlayhead(clip.timeline_start + mkf.time)}
                            className="font-mono text-zinc-200 hover:underline"
                          >
                            ◆ {mkf.time.toFixed(1)}s
                          </button>
                          <button
                            onClick={() => deleteMaskKeyframe(clip.id, mkf.id)}
                            className="text-zinc-500 hover:text-red-400"
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  {curMask.type === 'pen' ? <div className="text-[11px] text-zinc-300 space-y-1.5">
                    <p>在画布拖动锚点。Alt 单击锚点切换曲线，再拖动黄色手柄调整弧度。</p>
                    <p>{maskKeyframes.length ? '已锁定点数。移动播放头并拖点可生成动画。清空关键帧后可增删点。'
                      : '单击画布加点，右键锚点删除。最多 64 点。先定好点数再打关键帧。'}</p>
                    <div className="flex items-center justify-between">
                      <label><input type="checkbox" checked={curMask.invert} onChange={e => updateClipMask(clip.id, {invert:e.target.checked})}/> 反转</label>
                      <button className="rounded bg-zinc-700 px-2 py-1" disabled={!!maskKeyframes.length}
                        onClick={()=>updateClipMask(clip.id,{points:starterPen()})}>重置路径</button>
                    </div>
                    <label>羽化 {Math.round(curMask.feather*100)}%
                      <input type="range" min={0} max={0.45} step={0.01} value={curMask.feather} onMouseDown={pushUndoSnapshot}
                        onChange={e=>updateClipMask(clip.id,{feather:Number(e.target.value)},true)} className="w-full"/>
                    </label>
                  </div> : <>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <div className="flex justify-between text-[10px] text-zinc-400"><span>中心 X</span><span>{Math.round(curMask.center_x * 100)}%</span></div>
                      <input type="range" min={0} max={1} step={0.01} value={curMask.center_x} onMouseDown={pushUndoSnapshot} onChange={(e) => updateClipMask(clip.id, { center_x: parseFloat(e.target.value) }, true)} className="w-full" />
                    </div>
                    <div>
                      <div className="flex justify-between text-[10px] text-zinc-400"><span>中心 Y</span><span>{Math.round(curMask.center_y * 100)}%</span></div>
                      <input type="range" min={0} max={1} step={0.01} value={curMask.center_y} onMouseDown={pushUndoSnapshot} onChange={(e) => updateClipMask(clip.id, { center_y: parseFloat(e.target.value) }, true)} className="w-full" />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <div className="flex justify-between text-[10px] text-zinc-400"><span>尺寸</span><span>{Math.round(curMask.size * 100)}%</span></div>
                      <input type="range" min={0.08} max={1} step={0.02} value={curMask.size} onMouseDown={pushUndoSnapshot} onChange={(e) => updateClipMask(clip.id, { size: parseFloat(e.target.value) }, true)} className="w-full" />
                    </div>
                    <div>
                      <div className="flex justify-between text-[10px] text-zinc-400"><span>羽化</span><span>{Math.round(curMask.feather * 100)}%</span></div>
                      <input type="range" min={0} max={0.45} step={0.01} value={curMask.feather} onMouseDown={pushUndoSnapshot} onChange={(e) => updateClipMask(clip.id, { feather: parseFloat(e.target.value) }, true)} className="w-full" />
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex-1">
                      <div className="flex justify-between text-[10px] text-zinc-400"><span>旋转角度</span><span>{curMask.angle.toFixed(0)}°</span></div>
                      <input type="range" min={-180} max={180} step={2} value={curMask.angle} onMouseDown={pushUndoSnapshot} onChange={(e) => updateClipMask(clip.id, { angle: parseFloat(e.target.value) }, true)} className="w-full" />
                    </div>
                    <label className="flex items-center gap-1 text-[10px] text-zinc-300 cursor-pointer pt-2">
                      <input type="checkbox" checked={curMask.invert} onChange={(e) => updateClipMask(clip.id, { invert: e.target.checked })} className="accent-[#5ce5cb]" />
                      <span>反转</span>
                    </label>
                  </div>
                  </>}
                </div>
              )}
            </InspectorSection>

            {/* SVIP Real-time Chroma Key (Green/Blue Screen) */}
            <div className="inspector-block space-y-2">
              <label className="flex items-center justify-between text-xs font-semibold text-zinc-100 cursor-pointer">
                <span>色度抠图</span>
                <input
                  type="checkbox"
                  checked={curChroma.enabled}
                  onChange={(e) => updateClipChromaKey(clip.id, { enabled: e.target.checked })}
                  className="accent-[#5ce5cb]"
                />
              </label>
              {curChroma.enabled && (
                <div className="space-y-1.5 pt-1">
                  <div className="flex items-center justify-between text-[10px] text-zinc-400">
                    <span>抠像颜色</span>
                    <div className="flex items-center gap-1.5">
                      <button onClick={() => updateClipChromaKey(clip.id, { color: '#00B140' })} className="w-4 h-4 rounded bg-[#00B140] border border-white/40" title="标准绿幕" />
                      <button onClick={() => updateClipChromaKey(clip.id, { color: '#0047BB' })} className="w-4 h-4 rounded bg-[#0047BB] border border-white/40" title="标准蓝幕" />
                      <input type="color" value={curChroma.color} onChange={(e) => updateClipChromaKey(clip.id, { color: e.target.value })} className="w-6 h-4 bg-transparent cursor-pointer" />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <div className="flex justify-between text-[10px] text-zinc-400"><span>容差</span><span>{Math.round(curChroma.similarity * 100)}%</span></div>
                      <input type="range" min={0.05} max={0.65} step={0.02} value={curChroma.similarity} onMouseDown={pushUndoSnapshot} onChange={(e) => updateClipChromaKey(clip.id, { similarity: parseFloat(e.target.value) }, true)} className="w-full" />
                    </div>
                    <div>
                      <div className="flex justify-between text-[10px] text-zinc-400"><span>边缘平滑</span><span>{Math.round(curChroma.smoothness * 100)}%</span></div>
                      <input type="range" min={0} max={0.4} step={0.02} value={curChroma.smoothness} onMouseDown={pushUndoSnapshot} onChange={(e) => updateClipChromaKey(clip.id, { smoothness: parseFloat(e.target.value) }, true)} className="w-full" />
                    </div>
                  </div>
                </div>
              )}
            </div>

            <InspectorSection title="画面裁剪">
              {/* Free Crop (裁剪: Interactive Modal + Presets + Top/Bottom/Left/Right) */}
              {(() => {
                const crop: CropSettings = clip.transform.crop || { top: 0, bottom: 0, left: 0, right: 0, ratio: 'free' }
                const applyCropPreset = (ratio: CropSettings['ratio']) => {
                  if (ratio === 'free') {
                    updateClipCrop(clip.id, { top: 0, bottom: 0, left: 0, right: 0, ratio: 'free' })
                    return
                  }
                  const srcRatio = asset && asset.height > 0 ? asset.width / asset.height : 16 / 9
                  const tgtMap: Record<Exclude<CropSettings['ratio'], 'free'>, number> = {
                    '16:9': 16 / 9,
                    '9:16': 9 / 16,
                    '4:3': 4 / 3,
                    '3:4': 3 / 4,
                    '1:1': 1,
                    '2.35:1': 2.35,
                  }
                  const tgt = tgtMap[ratio]
                  if (srcRatio > tgt) {
                    const keepW = tgt / srcRatio
                    const side = Math.min(0.45, Math.max(0, (1 - keepW) / 2))
                    updateClipCrop(clip.id, { top: 0, bottom: 0, left: Math.round(side * 10000) / 10000, right: Math.round(side * 10000) / 10000, ratio })
                  } else {
                    const keepH = srcRatio / tgt
                    const tb = Math.min(0.45, Math.max(0, (1 - keepH) / 2))
                    updateClipCrop(clip.id, { left: 0, right: 0, top: Math.round(tb * 10000) / 10000, bottom: Math.round(tb * 10000) / 10000, ratio })
                  }
                }
                return (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span>裁剪比例</span>
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => openCropModal(clip.id)}
                          className="text-[10px] px-1.5 py-0.5 rounded bg-[#23272f] border border-transparent text-[#5ce5cb] hover:bg-[#303641] font-medium"
                        >
                          ✂ 可视化框选
                        </button>
                        <button
                          onClick={() => updateClipCrop(clip.id, { top: 0, bottom: 0, left: 0, right: 0, ratio: 'free' })}
                          className="text-[10px] text-zinc-400 hover:text-[#5ce5cb]"
                        >
                          重置
                        </button>
                      </div>
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {(['free', '16:9', '9:16', '4:3', '3:4', '1:1', '2.35:1'] as const).map((r) => (
                        <button
                          key={r}
                          onClick={() => applyCropPreset(r)}
                          className={`py-1 rounded text-[10px] border ${
                            crop.ratio === r
                              ? 'inspector-picked'
                              : 'bg-[#121316] border-[#2A2D35] text-zinc-400'
                          }`}
                        >
                          {r === 'free' ? '自由' : r}
                        </button>
                      ))}
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                      {(
                        [
                          { k: 'top', label: '上边' },
                          { k: 'bottom', label: '下边' },
                          { k: 'left', label: '左边' },
                          { k: 'right', label: '右边' },
                        ] as const
                      ).map((ed) => (
                        <div key={ed.k}>
                          <div className="flex justify-between text-zinc-400">
                            <span>{ed.label}</span>
                            <span className="font-mono">{Math.round((crop[ed.k] || 0) * 100)}%</span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={0.45}
                            step={0.01}
                            value={crop[ed.k] || 0}
                            onChange={(e) => updateClipCrop(clip.id, { [ed.k]: parseFloat(e.target.value), ratio: 'free' })}
                            className="w-full"
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )
              })()}
            </InspectorSection>

            <InspectorSection title="入场与出场动画">
              {/* Clip In/Out Animations (入/出场动画) */}
              {(() => {
                const anim = clip.animation || { in_type: 'none' as ClipAnimInType, in_duration: 0.5, out_type: 'none' as ClipAnimOutType, out_duration: 0.5 }
                return (
                  <div className="space-y-2">
                    <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                      <div>
                        <label className="text-zinc-400">入场动画</label>
                        <select
                          value={anim.in_type}
                          onChange={(e) => updateClipAnimation(clip.id, { in_type: e.target.value as ClipAnimInType })}
                          className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1 text-[11px] text-zinc-100 mt-0.5"
                        >
                          {ANIM_IN_OPTIONS.map((o) => (
                            <option key={o.value} value={o.value}>{o.label}</option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="text-zinc-400">出场动画</label>
                        <select
                          value={anim.out_type}
                          onChange={(e) => updateClipAnimation(clip.id, { out_type: e.target.value as ClipAnimOutType })}
                          className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1 text-[11px] text-zinc-100 mt-0.5"
                        >
                          {ANIM_OUT_OPTIONS.map((o) => (
                            <option key={o.value} value={o.value}>{o.label}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                    {(anim.in_type !== 'none' || anim.out_type !== 'none') && (
                      <div className="grid grid-cols-2 gap-2 text-[10px]">
                        <div>
                          <div className="flex justify-between text-zinc-400"><span>入场时长</span><span className="font-mono">{anim.in_duration.toFixed(1)}s</span></div>
                          <input type="range" min={0.1} max={2.5} step={0.1} value={anim.in_duration} onChange={(e) => updateClipAnimation(clip.id, { in_duration: parseFloat(e.target.value) })} className="w-full" />
                        </div>
                        <div>
                          <div className="flex justify-between text-zinc-400"><span>出场时长</span><span className="font-mono">{anim.out_duration.toFixed(1)}s</span></div>
                          <input type="range" min={0.1} max={2.5} step={0.1} value={anim.out_duration} onChange={(e) => updateClipAnimation(clip.id, { out_duration: parseFloat(e.target.value) })} className="w-full" />
                        </div>
                      </div>
                    )}
                  </div>
                )
              })()}
            </InspectorSection>

            <InspectorSection title="智能构图与主体跟踪">
              <button
                onClick={triggerAutoReframe}
                className="w-full py-1.5 rounded bg-[#23272f] hover:bg-[#303641] border border-transparent text-[#5ce5cb] text-[11px] font-medium flex items-center justify-center gap-1.5 transition"
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>跟随人物转为 9:16 竖屏</span>
              </button>
              <div className="pt-1.5 border-t border-[#252A36] space-y-1.5">
                <div className="flex items-center gap-1">
                  <input
                    value={trackLabel}
                    onChange={(e) => setTrackLabel(e.target.value)}
                    placeholder="跟随文字标签..."
                    className="flex-1 bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-[11px] text-zinc-100 outline-none focus:border-[#5ce5cb]"
                  />
                  <select
                    value={trackMode}
                    onChange={(e) => setTrackMode(e.target.value as 'person' | 'point')}
                    className="bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1 text-[10px] text-zinc-200"
                  >
                    <option value="person">追人像</option>
                    <option value="point">追选定点</option>
                  </select>
                </div>
                <div className="flex items-center justify-between gap-1.5">
                  <button
                    onClick={() => {
                      const active =
                        trackPointPickMode?.target === 'subject_track' && trackPointPickMode.clipId === clip.id
                      setTrackPointPickMode(active ? null : { target: 'subject_track', clipId: clip.id })
                      if (!active) setTrackMode('point')
                    }}
                    className={`px-2 py-1 rounded text-[10px] border flex items-center gap-1 transition ${
                      trackPointPickMode?.target === 'subject_track'
                        ? 'inspector-picked'
                        : 'bg-[#121316] border-[#2E323C] text-zinc-300 hover:border-transparent'
                    }`}
                  >
                    <Crosshair className="w-3 h-3" />
                    <span>{trackPointPickMode?.target === 'subject_track' ? '点击画布中...' : '在画面选点'}</span>
                  </button>
                  <span className="text-[10px] font-mono text-zinc-400">
                    ({Math.round(pickedTrackPoint.x * 100)}%, {Math.round(pickedTrackPoint.y * 100)}%)
                  </span>
                </div>
                {(project.text_overlays?.length || 0) > 0 && (
                  <select
                    value={trackBindOverlayId}
                    onChange={(e) => setTrackBindOverlayId(e.target.value)}
                    className="w-full bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-[10px] text-zinc-200"
                  >
                    <option value="">新建跟随文字贴片</option>
                    {(project.text_overlays || []).map((ov) => (
                      <option key={ov.id} value={ov.id}>
                        绑定现有花字：{ov.text.slice(0, 16) || ov.id}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  onClick={triggerSubjectTrack}
                  className="w-full py-1 rounded bg-[#222634] hover:bg-[#2C3244] border border-[#343B4E] text-zinc-200 text-[11px] font-medium"
                >
                  {trackBindOverlayId ? '将跟踪轨迹绑定至所选贴片' : '生成跟随文字'}
                </button>
              </div>
            </InspectorSection>

            <InspectorSection title="隐私打码" action={
                  <button
                    onClick={() => {
                      const active =
                        trackPointPickMode?.target === 'privacy_blur' && trackPointPickMode.clipId === clip.id
                      setTrackPointPickMode(active ? null : { target: 'privacy_blur', clipId: clip.id })
                    }}
                    className={`px-2 py-0.5 rounded text-[10px] border flex items-center gap-1 transition ${
                      trackPointPickMode?.target === 'privacy_blur'
                        ? 'inspector-picked'
                        : 'bg-[#121316] border-[#2E323C] text-zinc-300 border-[#30353f]'
                    }`}
                  >
                    <Crosshair className="w-3 h-3" />
                    <span>{trackPointPickMode?.target === 'privacy_blur' ? '点画布定位中' : '画布选位置'}</span>
                  </button>
            }>
                <div className="grid grid-cols-2 gap-2 text-[10px]">
                  <div>
                    <div className="flex justify-between text-zinc-400">
                      <span>遮罩半径</span>
                      <span className="font-mono">{Math.round(privacyRadius * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0.03}
                      max={0.28}
                      step={0.01}
                      value={privacyRadius}
                      onChange={(e) => setPrivacyRadius(parseFloat(e.target.value))}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <div className="flex justify-between text-zinc-400">
                      <span>模糊/马赛克度</span>
                      <span className="font-mono">{privacyStrength}</span>
                    </div>
                    <input
                      type="range"
                      min={8}
                      max={48}
                      step={2}
                      value={privacyStrength}
                      onChange={(e) => setPrivacyStrength(parseInt(e.target.value, 10))}
                      className="w-full"
                    />
                  </div>
                </div>
                <label className="flex items-center justify-between text-[10px] text-zinc-300 cursor-pointer">
                  <span>跟踪选区，遮挡后请复核</span>
                  <input
                    type="checkbox"
                    checked={privacyTrackMotion}
                    onChange={(e) => setPrivacyTrackMotion(e.target.checked)}
                    className="accent-amber-400"
                  />
                </label>
                <button
                  onClick={triggerPrivacyBlur}
                  className="w-full py-1.5 rounded bg-[#23272f] hover:bg-[#303641] border border-[#30353f] text-zinc-200 text-[11px] font-medium transition"
                >
                  生成打码片段 ({Math.round(pickedTrackPoint.x * 100)}%, {Math.round(pickedTrackPoint.y * 100)}%)
                </button>
            </InspectorSection>

            {asset && <VisualRestorePanel key={clip.id + asset.id + clip.source_start} projectId={project.id} clip={clip} asset={asset} erase />}
            <InspectorSection title="局部消除与去水印" action={
                  <button
                    onClick={() => {
                      const active = removalBoxPickMode?.clipId === clip.id
                      setRemovalBoxPickMode(active ? null : { clipId: clip.id })
                    }}
                    className={`px-2 py-0.5 rounded text-[10px] border flex items-center gap-1 transition ${
                      removalBoxPickMode?.clipId === clip.id
                        ? 'inspector-picked'
                        : 'bg-[#121316] border-[#2E323C] text-zinc-300 border-[#30353f]'
                    }`}
                  >
                    <Crosshair className="w-3 h-3" />
                    <span>{removalBoxPickMode?.clipId === clip.id ? '画布框选中' : '画布框选区域'}</span>
                  </button>
            }>
                <div className="grid grid-cols-2 gap-1">
                  <button
                    onClick={() => setRemovalMode('delogo')}
                    className={`py-1 rounded text-[10px] border transition ${
                      removalMode === 'delogo'
                        ? 'inspector-picked'
                        : 'bg-[#121316] border-[#2A2D35] text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    静态去水印
                  </button>
                  <button
                    onClick={() => setRemovalMode('tracked_patch')}
                    className={`py-1 rounded text-[10px] border transition ${
                      removalMode === 'tracked_patch'
                        ? 'inspector-picked'
                        : 'bg-[#121316] border-[#2A2D35] text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    动态跟踪消除
                  </button>
                </div>
                <div className="grid grid-cols-4 gap-1 text-[9px] text-zinc-400 font-mono">
                  <div className="bg-[#121316] border border-[#262A34] rounded px-1.5 py-0.5 text-center">
                    X {Math.round(pickedRemovalBox.x * 100)}%
                  </div>
                  <div className="bg-[#121316] border border-[#262A34] rounded px-1.5 py-0.5 text-center">
                    Y {Math.round(pickedRemovalBox.y * 100)}%
                  </div>
                  <div className="bg-[#121316] border border-[#262A34] rounded px-1.5 py-0.5 text-center">
                    W {Math.round(pickedRemovalBox.w * 100)}%
                  </div>
                  <div className="bg-[#121316] border border-[#262A34] rounded px-1.5 py-0.5 text-center">
                    H {Math.round(pickedRemovalBox.h * 100)}%
                  </div>
                </div>
                <div className="flex items-center gap-1 text-[9px]">
                  {[
                    { label: '右上水印', box: { x: 0.76, y: 0.04, w: 0.2, h: 0.08 } },
                    { label: '右下角标', box: { x: 0.74, y: 0.87, w: 0.22, h: 0.09 } },
                    { label: '左上台标', box: { x: 0.03, y: 0.04, w: 0.2, h: 0.08 } },
                    { label: '底部日期', box: { x: 0.35, y: 0.88, w: 0.3, h: 0.08 } },
                  ].map((preset) => (
                    <button
                      key={preset.label}
                      onClick={() => {
                        setPickedRemovalBox(preset.box)
                        setRemovalBoxPickMode({ clipId: clip.id })
                      }}
                      className="flex-1 py-0.5 rounded bg-[#121316] hover:bg-[#232632] border border-[#2A2D35] text-zinc-400 hover:text-zinc-200 transition"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <button
                  onClick={triggerObjectRemoval}
                  className="w-full py-1.5 rounded bg-[#23272f] hover:bg-[#303641] border border-[#30353f] text-zinc-200 text-[11px] font-medium transition"
                >
                  生成局部消除片段
                </button>
            </InspectorSection>

            {/* Multi-Track Assignment & Separate Audio to Independent Track */}
            <InspectorSection title="轨道与音频提取">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-zinc-300 font-medium shrink-0">所属视频轨道</span>
                <select
                  value={clip.track}
                  onChange={(e) => {
                    const val = e.target.value
                    if (val === '__NEW__') {
                      const nt = addVideoTrack()
                      moveOverlayClip(clip.id, clip.timeline_start, nt)
                    } else if (val === 'V1') {
                      updateClipTrack(clip.id, 'V1')
                    } else {
                      moveOverlayClip(clip.id, clip.timeline_start, val)
                    }
                  }}
                  className="bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-[11px] text-zinc-200"
                >
                  <option value="V1">V1 主轨（磁吸）</option>
                  {Array.from({ length: Math.max(1, videoTrackCount - 1) }, (_, i) => `V${i + 2}`).map((tr) => (
                    <option key={tr} value={tr}>{tr} 画中画轨</option>
                  ))}
                  <option value="__NEW__">+ 移至新建视频轨 (V{videoTrackCount + 1})</option>
                </select>
              </div>
              {asset?.has_audio && (
                <div className="flex items-center gap-1.5">
                  <select
                    value={extractKind}
                    onChange={(e) =>
                      setExtractKind(e.target.value as 'original' | 'vocals' | 'background')
                    }
                    className="bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1.5 text-[10px] text-zinc-200 shrink-0"
                  >
                    <option value="original">原声</option>
                    <option value="vocals" disabled={asset.separation_status !== 'done'}>
                      纯人声
                    </option>
                    <option value="background" disabled={asset.separation_status !== 'done'}>
                      背景音
                    </option>
                  </select>
                  <button
                    onClick={() => extractClipAudioToTrack(clip.id, extractKind)}
                    className="flex-1 py-1.5 rounded bg-[#23272f] hover:bg-[#303641] border border-[#30353f] text-zinc-200 text-[11px] font-medium transition"
                  >
                    分离至独立音频轨
                  </button>
                </div>
              )}
            </InspectorSection>

            {/* Replace Clip Asset (Keep Cuts, LUT, Grading & Speed) */}
            {project.assets.length > 1 && (
              <InspectorSection title="替换片段素材" action={<span className="inspector-note">保留切点与调色</span>}>
                <div className="flex items-center gap-1.5">
                  <select
                    value={replaceAssetId}
                    onChange={(e) => setReplaceAssetId(e.target.value)}
                    className="flex-1 min-w-0 bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-[11px] text-zinc-200"
                  >
                    <option value="">选择替换目标素材...</option>
                    {project.assets
                      .filter((a) => a.id !== clip.asset_id)
                      .map((a) => (
                        <option key={a.id} value={a.id}>{a.name}</option>
                      ))}
                  </select>
                  <button
                    onClick={() => {
                      if (replaceAssetId) {
                        replaceClipAsset(clip.id, replaceAssetId)
                        setReplaceAssetId('')
                      }
                    }}
                    disabled={!replaceAssetId}
                    className="px-2.5 py-1 rounded bg-[#23272f] hover:bg-[#303641] disabled:opacity-35 text-[#5ce5cb] text-[11px] font-medium shrink-0"
                  >
                    替换
                  </button>
                </div>
              </InspectorSection>
            )}

            <div className="pt-2 border-t border-[#24272E] flex gap-2">
              <button onClick={() => toggleClipDisabled(clip.id)} className="flex-1 py-1.5 rounded bg-[#22252D] hover:bg-[#2B303A] border border-[#323744] text-xs text-zinc-200 flex items-center justify-center gap-1">
                {clip.disabled ? <Eye className="w-3.5 h-3.5 text-zinc-200" /> : <EyeOff className="w-3.5 h-3.5 text-zinc-200" />}
                <span>{clip.disabled ? '恢复片段' : '跳过片段'}</span>
              </button>
              <button onClick={() => deleteClip(clip.id)} className="px-3 py-1.5 rounded bg-red-500/15 hover:bg-red-500/25 border border-red-500/35 text-xs text-red-300 flex items-center justify-center gap-1">
                <Trash2 className="w-3.5 h-3.5" />
                <span>移除</span>
              </button>
            </div>
          </div>
        )}

        {/* === TAB 4: SUBTITLE QUICK INSPECTOR === */}
        {inspectorTab === 'subtitle' && (
          <div className="space-y-4">
            {/* Direct Independent Subtitle Creation */}
            <div className="flex gap-1.5">
              <button
                onClick={() => addStandaloneSubtitle()}
                className="inspector-primary flex-1 flex items-center justify-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>添加字幕 (T)</span>
              </button>
              <button
                onClick={() => addSubtitleTrack()}
                className="px-2 py-1.5 rounded-md bg-[#22252D] hover:bg-[#303641] border border-[#303542] text-zinc-200 text-[11px] shrink-0 transition"
                title="新增一条独立字幕轨道"
              >
                + 字幕轨
              </button>
            </div>

            <div className="bg-[#1C1E24] rounded-lg p-2.5 border border-[#2A2D35] space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-200">
                  {activeSubMapped ? `字幕编辑（独立轨 T${(activeSubMapped.track_index ?? 0) + 1}）` : '当前时间点字幕编辑'}
                </span>
                {activeSubRaw && (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => duplicateSubtitle(activeSubRaw.id)}
                      className="p-1 rounded bg-[#252933] hover:bg-[#313644] text-zinc-300 hover:text-zinc-200"
                      title="复制此条字幕"
                    >
                      <Copy className="w-3 h-3" />
                    </button>
                    <button
                      onClick={() => deleteSubtitleOnly(activeSubRaw.id)}
                      className="p-1 rounded bg-red-500/15 hover:bg-red-500/30 text-red-300"
                      title="仅删除此条字幕（保留画面）"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                )}
              </div>

              {activeSubRaw && activeSubMapped ? (
                <>
                  <textarea
                    rows={3}
                    value={activeSubRaw.text}
                    onChange={(e) => updateSubtitleText(activeSubRaw.id, e.target.value)}
                    placeholder="输入字幕内容..."
                    className="w-full bg-[#121316] border border-[#2E323C] focus:border-[#5ce5cb] rounded p-2 text-xs text-zinc-100 outline-none"
                  />
                  <input
                    value={activeSubRaw.secondary_text || ''}
                    onChange={(e) => updateSubtitleSecondaryText(activeSubRaw.id, e.target.value)}
                    placeholder="双语/第二行副字幕（可选）"
                    className="w-full bg-[#121316] border border-[#2E323C] focus:border-[#5ce5cb] rounded px-2 py-1 text-[11px] text-zinc-200 outline-none"
                  />

                  {/* Independent Track Selector & Exact Timing Controls */}
                  <div className="grid grid-cols-3 gap-1.5 pt-1 border-t border-[#262934] text-[10px]">
                    <div>
                      <label className="block text-zinc-400 mb-0.5">所属轨道</label>
                      <select
                        value={activeSubMapped.track_index ?? 0}
                        onChange={(e) =>
                          moveSubtitleOnTimeline(
                            activeSubRaw.id,
                            activeSubMapped.start,
                            activeSubMapped.end,
                            parseInt(e.target.value, 10),
                          )
                        }
                        className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1 text-[11px] text-zinc-200"
                      >
                        {Array.from({ length: subTrackCount }, (_, i) => (
                          <option key={i} value={i}>
                            T{i + 1} 字幕
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-zinc-400 mb-0.5">开始 (秒)</label>
                      <input
                        type="number"
                        step={0.1}
                        min={0}
                        value={Number(activeSubMapped.start.toFixed(2))}
                        onChange={(e) => {
                          const ns = Math.max(0, parseFloat(e.target.value) || 0)
                          const dur = Math.max(0.2, activeSubMapped.end - activeSubMapped.start)
                          moveSubtitleOnTimeline(activeSubRaw.id, ns, ns + dur)
                        }}
                        className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1 text-[11px] font-mono text-zinc-100"
                      />
                    </div>
                    <div>
                      <label className="block text-zinc-400 mb-0.5">时长 (秒)</label>
                      <input
                        type="number"
                        step={0.1}
                        min={0.2}
                        value={Number(Math.max(0.2, activeSubMapped.end - activeSubMapped.start).toFixed(2))}
                        onChange={(e) => {
                          const dur = Math.max(0.2, parseFloat(e.target.value) || 0.2)
                          moveSubtitleOnTimeline(activeSubRaw.id, activeSubMapped.start, activeSubMapped.start + dur)
                        }}
                        className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1 text-[11px] font-mono text-zinc-100"
                      />
                    </div>
                  </div>

                  {/* Per-Subtitle Individual Style Override */}
                  <div className="pt-2 border-t border-[#262934] space-y-1.5 text-[10px]">
                    <div className="flex items-center justify-between">
                      <span className="text-zinc-200 font-medium">单独设置本条样式</span>
                      {activeSubRaw.style_override && (
                        <button
                          onClick={() => updateSubtitleStyleOverride(activeSubRaw.id, null)}
                          className="text-zinc-400 hover:text-zinc-100"
                        >
                          清除覆盖
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-3 gap-1.5">
                      <label className="flex items-center justify-between bg-[#121316] border border-[#2A2D35] rounded px-1.5 py-1">
                        <span className="text-zinc-400">字色</span>
                        <input
                          type="color"
                          value={activeSubRaw.style_override?.color || project.subtitle_style.color}
                          onChange={(e) =>
                            updateSubtitleStyleOverride(activeSubRaw.id, { color: e.target.value })
                          }
                          className="w-5 h-4 bg-transparent cursor-pointer"
                        />
                      </label>
                      <div className="flex items-center justify-between bg-[#121316] border border-[#2A2D35] rounded px-1.5 py-1 gap-1">
                        <span className="text-zinc-400">字号</span>
                        <input
                          type="number"
                          min={16}
                          max={96}
                          value={activeSubRaw.style_override?.font_size ?? project.subtitle_style.font_size}
                          onChange={(e) =>
                            updateSubtitleStyleOverride(activeSubRaw.id, {
                              font_size: Math.max(16, Math.min(96, parseInt(e.target.value, 10) || 40)),
                            })
                          }
                          className="w-10 bg-transparent text-right font-mono text-zinc-100 outline-none"
                        />
                      </div>
                      <div className="flex items-center justify-between bg-[#121316] border border-[#2A2D35] rounded px-1.5 py-1 gap-1">
                        <span className="text-zinc-400">Y%</span>
                        <input
                          type="number"
                          min={5}
                          max={96}
                          value={Math.round((activeSubRaw.style_override?.pos_y ?? project.subtitle_style.pos_y) * 100)}
                          onChange={(e) =>
                            updateSubtitleStyleOverride(activeSubRaw.id, {
                              pos_y: Math.max(0.05, Math.min(0.96, (parseFloat(e.target.value) || 88) / 100)),
                            })
                          }
                          className="w-10 bg-transparent text-right font-mono text-zinc-100 outline-none"
                        />
                      </div>
                    </div>
                  </div>
                </>
              ) : (
                <div className="text-[11px] text-zinc-400 py-2 space-y-2">
                  <div>此处没有字幕。双击字幕轨道即可添加。</div>
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="text-xs font-semibold text-zinc-200">快速样式切换</div>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    { id: 'classic', label: '经典白字黑边' },
                    { id: 'box', label: '黑底半透明框' },
                    { id: 'yellow', label: 'Vlog 黄字' },
                    { id: 'minimal', label: '极简轻量' },
                  ] as const
                ).map((p) => (
                  <button
                    key={p.id}
                    onClick={() => updateSubtitleStyle(applySubtitlePreset(p.id, project.subtitle_style))}
                    className={`py-1.5 rounded text-xs border ${
                      project.subtitle_style.preset === p.id
                        ? 'inspector-picked'
                        : 'bg-[#1C1E24] border-[#2A2D35] text-zinc-300'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="flex justify-between text-[11px] text-zinc-400 mb-1">
                <span>全局字号</span>
                <span className="font-mono text-zinc-200">{project.subtitle_style.font_size}px</span>
              </div>
              <input type="range" min={24} max={72} value={project.subtitle_style.font_size} onChange={(e) => updateSubtitleStyle({ font_size: parseInt(e.target.value, 10) })} className="w-full" />
            </div>
          </div>
        )}
      </div>
    </aside>
  )
}
