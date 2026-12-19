import { aspectNumber } from '../utils/canvasAspect'
import { readCaptionFile } from '../utils/captionFiles'
import type { PunctuationStyle } from '../utils/subtitleSplit'
import {
  bestSpeechModel,
  checkSpeechModels,
  speechClips,
  speechModels,
  transcribeAssets,
  transcribeClips,
  transcribeTimeline,
  useTranscription,
  type BilingualTarget,
  type SpeechLanguage,
  type SpeechModelKey,
} from '../utils/transcription'
import { MediaName } from './MediaName'
import { resolveSubtitleStyle, subtitleTrackStyle } from '../utils/subtitleStyle'
import { ensureTimelineSaved } from '../store/editorStore'
import React, { useEffect, useRef, useState } from 'react'
import {
  AlignJustify, ArrowDownWideNarrow, CheckSquare2, FolderPlus, LayoutGrid, ListFilter, Loader2, MoreHorizontal, X,
  AlertTriangle,
  AudioWaveform,
  BookOpen,
  Bookmark,
  BookmarkPlus,
  Bot,
  Check,
  Copy,
  FileText,
  Film,
  FolderInput,
  FolderOpen,
  HelpCircle,
  Languages,
  Link2,
  ListOrdered,
  MapPin,
  Merge,
  Mic,
  Music,
  Palette,
  Play,
  Plus,
  RefreshCw,
  Replace,
  RotateCcw,
  Scissors,
  Search,
  Shield,
  Smile,
  Sparkles,
  Star,
  Subtitles,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  Wand2,
  XCircle,
  Zap,
} from 'lucide-react'
import { api } from '../api/client'
import { useSpeakerReview } from './SpeakerReview'
import { useEditorStore, type LeftTab } from '../store/editorStore'
import type {
  ChaptersResult,
  HighlightShot,
  MediaAsset,
  NgCandidate,
  SubtitleStyle,
  TextFontPreset,
  VisualSearchHit,
} from '../types'
import { isTauriDesktop, pickNativeFiles, resolveApiUrl } from '../utils/nativeBridge'
import {
  applySubtitlePreset,
  EMOJI_STICKER_PACK,
  formatShortDur,
  formatTimecode,
  getAudioTrackCount,
  getSubtitleTrackCount,
  mapSubtitlesToTimeline,
  sourceTimeToTimeline,
  transcriptEditDuration,
} from '../utils/timeline'

const EffectLibrary = React.lazy(() => import('./EffectLibrary').then(m => ({default:m.EffectLibrary})))
const VlogPackagePanel = React.lazy(() => import('./VlogPackagePanel').then(m=>({default:m.VlogPackagePanel})))
const SubtitleReview = React.lazy(() => import('./SubtitleReview').then(m=>({default:m.SubtitleReview})))
const SubtitleKeywords = React.lazy(() => import('./LyricsPanel').then(m=>({default:m.SubtitleKeywords})))
const LyricsPanel = React.lazy(() => import('./LyricsPanel').then(m=>({default:m.LyricsPanel})))
const ScriptMatchPanel = React.lazy(() => import('./ScriptMatchPanel').then(m=>({default:m.ScriptMatchPanel})))
const SoundTools = React.lazy(() => import('./SoundTools').then(m=>({default:m.SoundTools})))
const AiAgentBridgePanel = React.lazy(() => import('./AiAgentBridgePanel').then(m => ({default:m.AiAgentBridgePanel})))

function MediaThumbnail({ asset, index }: { asset: MediaAsset; index: number }) {
  const image = asset.thumbnail_url || asset.image_url
  if (image) {
    return <img src={resolveApiUrl(image)} loading="lazy" draggable={false} alt=""
      className="w-full h-full object-cover group-hover:scale-105 transition" />
  }
  // Only preload a few proxies when the background thumbnail job is still pending.
  if (asset.proxy_url && !asset.source_missing && index < 10) {
    return <video src={resolveApiUrl(asset.proxy_url) + '#t=0.1'} preload="metadata"
      className="w-full h-full object-cover pointer-events-none" muted playsInline />
  }
  return <span className="grid place-items-center text-zinc-500 w-full h-full">
    {asset.proxy_status === 'running' ? <Loader2 className="animate-spin" size={17}/> : <Film size={21}/>}
  </span>
}

function mediaInfo(asset:MediaAsset) {
  return [asset.name, [
    asset.width && asset.height ? asset.width+'×'+asset.height : '',
    asset.media_type!=='image' && asset.fps ? Number(asset.fps.toFixed(2))+' fps' : '',
    asset.device_label,
  ].filter(Boolean).join(' · '), asset.source_path].filter(Boolean).join('\n')
}

export const LeftPanel: React.FC<{importButton: React.RefObject<HTMLButtonElement>}> = ({importButton}) => {
  const {
    project,
    previewMode,
    sourcePreviewAssetId,
    systemInfo,
    luts,
    localFonts,
    ttsVoices,
    sfxLibrary,
    userPresets,
    leftTab,
    playhead,
    isPlaying,
    selectedClipId,
    selectedClipIds,
    tasks,
    cacheModalOpen,
    setCacheModalOpen,
    trackLocks,
    selectedSubtitleId,
    setLeftTab,
    selectSubtitle,
    reloadCurrentProject,
    refreshLuts,
    refreshPresets,
    deleteAsset,
    renameAsset,
    rebuildProjectProxies,
    deleteLut,
    pushTaskUpdate,
    pushUndoSnapshot,
    showToast,
    addAssetToTimeline,
    addVideoTrack,
    addAudioTrack,
    createMediaFolder,
    setAssetFolder,
    openSourcePreview,
    setSourcePlayhead,
    setAssetTag,
    toggleAssetAmbientProtected,
    updateAssetCreationTime,
    buildRoughCutFromKept,
    buildHighlightRoughCut,
    addOverlayFromPreset,
    sortClipsByCreationTime,
    setPlayhead,
    setIsPlaying,
    updateSubtitleText,
    updateSubtitleSecondaryText,
    toggleTranscriptWordDeleted,
    updateSubtitleTrackStyle,
    addStandaloneSubtitle,
    addSubtitleTrack,
    moveSubtitleOnTimeline,
    duplicateSubtitle,
    deleteSubtitleOnly,
    importSrtToTrack,
    removeFillerWords,
    splitSubtitleAtCursor,
    mergeSubtitleWithNext,
    smartResegmentSubtitles,
    applyGlossaryReplacements,
    batchReplaceSubtitles,
    toggleSubtitleDeleted,
    deleteMultipleSubtitles,
    applyChaptersAsMarkers,
    applyChaptersAsOverlays,
    removeAllSilences,
    restoreAllDisabledClips,
    updateSubtitleStyle,
    addTextOverlay,
    updateTextOverlay,
    deleteTextOverlay,
    updateClipColor,
    updateDeviceLutRule,
    applyAudioModeToAll,
    updateBgm,
    deleteBgm,
    addEmojiSticker,
    uploadImageSticker,
    addBuiltinSfx,
    detectBgmBeats,
    autoBeatCutClips,
    loadSfxLibrary,
  } = useEditorStore()

  const roughCutDialog = useRef<HTMLDialogElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const lutInputRef = useRef<HTMLInputElement>(null)
  const bgmInputRef = useRef<HTMLInputElement>(null)
  const srtInputRef = useRef<HTMLInputElement>(null)
  const [secondLineTranslation,setSecondLineTranslation] = useState(true)
  const stickerInputRef = useRef<HTMLInputElement>(null)

  const [localPathInput, setLocalPathInput] = useState('')
  const [showPathBox, setShowPathBox] = useState(false)
  const [uploading, setUploading] = useState(false)

  // Media library search, sort, rename & batch selection
  const [view, setView] = useState<'grid'|'list'>(() => {
    try { return localStorage.getItem('vc.library') === 'list' ? 'list' : 'grid' } catch { return 'grid' }
  })
  const [tools, setTools] = useState<'filters'|'smart'|null>(null)
  const [thumbSize, setThumbSize] = useState(() => {
    try {
      const v = localStorage.getItem('vc.thumbnail.size')
      return v==='small' || v==='large' ? v : 'medium'
    } catch { return 'medium' }
  })
  const [transcriptTool,setTranscriptTool] = useState<'speech'|'translation'|'review'|null>(null)
  const hasText = !!project?.subtitles.some(s => !s.is_silence)
  useEffect(()=>{setTranscriptTool(hasText ? null : 'speech')},[project?.id,project?.active_sequence_id,hasText])
  const editDurations = React.useMemo(()=>{
    const result = new Map<string,number>()
    if (!project || leftTab!=='transcript') return result
    const clipsByAsset = new Map<string,typeof project.clips>()
    for (const c of project.clips) {
      if (c.track!=='V1') continue
      const list = clipsByAsset.get(c.asset_id)
      if (list) list.push(c)
      else clipsByAsset.set(c.asset_id,[c])
    }
    for (const s of project.subtitles) {
      result.set(s.id,transcriptEditDuration(clipsByAsset.get(s.asset_id) || [],s))
    }
    return result
  },[project?.clips,project?.subtitles,leftTab])
  const [details, setDetails] = useState<string | null>(null)
  useEffect(() => {
    setActiveFolder('__all__')
    setMediaFilter('all')
    setBatchSelectMode(false)
    setSelectedAssetIds([])
    setShowPathBox(false)
    setShowNewFolder(false)
    setNewFolderInput('')
    setTools(null)
    setDetails(null)
    setMediaSearch('')
    setVisualQuery('')
    setVisualHits(null)
    setVisualIndexed(false)
    setHighlights(null)
  },[project?.id])
  const [mediaSearch, setMediaSearch] = useState('')
  const [mediaSort, setMediaSort] = useState<'creation_time' | 'name' | 'duration' | 'device'>('creation_time')
  const [editingNameId, setEditingNameId] = useState<string | null>(null)
  const [editingNameVal, setEditingNameVal] = useState('')
  const [batchSelectMode, setBatchSelectMode] = useState(false)
  const [selectedAssetIds, setSelectedAssetIds] = useState<string[]>([])

  // Transcript controls + Batch Find & Replace
  const {
    model,
    language,
    minSilence,
    punctuationMode,
    removeFillers,
    denoise,
    clearExisting,
    bilingualTarget,
    available,
    submitting,
  } = useTranscription()
  const [subTab, setSubTab] = useState<'tracks' | 'match' | 'style' | 'overlay' | 'review' | 'lyrics'>('tracks')
  const speechVisible =
    !cacheModalOpen &&
    ((leftTab === 'transcript' && transcriptTool === 'speech') ||
      (leftTab === 'subtitle' && (subTab === 'tracks' || subTab === 'match')))
  const selectedSpeechClips = React.useMemo(() => project && speechVisible
    ? speechClips(project, selectedClipIds.length ? selectedClipIds : selectedClipId ? [selectedClipId] : [])
    : [], [project, speechVisible, selectedClipIds, selectedClipId])
  const timelineSpeechClips = React.useMemo(
    () => (project ? speechClips(project, project.clips.map(c => c.id)) : []),
    [project],
  )
  const downloadedModel = tasks.find(t => t.kind === 'ai_model' && t.status === 'done')?.id
  useEffect(() => {
    if (speechVisible) void checkSpeechModels().catch(() => useTranscription.setState({ available: null }))
  }, [speechVisible, downloadedModel])
  const autoModel = bestSpeechModel(available, language)
  const chosenModel = model === 'auto' ? autoModel : model
  const modelMissing = available && (!chosenModel || !available.includes(chosenModel))
  const speechTask = tasks.find(t => t.kind === 'transcribe' && t.status === 'running') ??
    tasks.find(t => t.kind === 'transcribe' && t.status === 'queued')
  const [searchQuery, setSearchQuery] = useState('')
  const [showReplace, setShowReplace] = useState(false)
  const [findTxt, setFindTxt] = useState('')
  const [replaceTxt, setReplaceTxt] = useState('')
  const [silencePad, setSilencePad] = useState(0.15)
  const mappedSubsAll = React.useMemo(
    () => project && leftTab === 'subtitle' ? mapSubtitlesToTimeline(project) : [],
    [project, leftTab],
  )
  const [activeStyleTrack, setActiveStyleTrack] = useState<'global' | number>('global')
  const [newSubText, setNewSubText] = useState('')
  const [targetSubTrack, setTargetSubTrack] = useState<number>(0)
  const [bgmTab, setBgmTab] = useState<'bgm' | 'sfx' | 'tts' | 'package'>('bgm')
  const [beatLoadingId, setBeatLoadingId] = useState<string | null>(null)
  const [beatSensitivity, setBeatSensitivity] = useState<number>(0.55)
  const [translateLang, setTranslateLang] = useState<'en' | 'zh-CN' | 'ja' | 'ko'>('en')
  const [ttsText, setTtsText] = useState('')
  const [ttsVoice, setTtsVoice] = useState('')
  const [ttsRate, setTtsRate] = useState('+0%')
  const [ttsLoading, setTtsLoading] = useState(false)

  // Planning features: media filter, silence scope, personal glossary & personal subtitle presets
  const [mediaFilter, setMediaFilter] = useState<'all' | 'highlight' | 'maybe' | 'reject'>('all')
  const [silenceScope, setSilenceScope] = useState<'all_speech' | 'selected_asset'>('all_speech')
  const [showGlossary, setShowGlossary] = useState(false)
  const [glossaryTermsInput, setGlossaryTermsInput] = useState('')
  const [glossaryWrong, setGlossaryWrong] = useState('')
  const [glossaryRight, setGlossaryRight] = useState('')
  const [newSubPresetName, setNewSubPresetName] = useState('')
  // Stage 4: Local Semantic Visual Search & Auto Highlight Shot Picker + inline creation_time edit
  const [visualQuery, setVisualQuery] = useState('')
  const [visualHits, setVisualHits] = useState<VisualSearchHit[] | null>(null)
  const [visualIndexed, setVisualIndexed] = useState(false)
  const [searchingVisual, setSearchingVisual] = useState(false)
  const [highlights, setHighlights] = useState<HighlightShot[] | null>(null)
  const [analyzingHl, setAnalyzingHl] = useState(false)
  const [editingTimeId, setEditingTimeId] = useState<string | null>(null)
  const [editingTimeVal, setEditingTimeVal] = useState('')
  const [activeFolder, setActiveFolder] = useState<string>('__all__')
  const [newFolderInput, setNewFolderInput] = useState('')
  const [showNewFolder, setShowNewFolder] = useState(false)
  const [targetAudioTrack, setTargetAudioTrack] = useState<number>(0)

  useEffect(() => {
    if (ttsVoices.length && !ttsVoice) {
      // Prefer instant Windows offline voice or first available local voice
      const winZh = ttsVoices.find((v) => v.id.startsWith('win_local::') && v.lang === 'zh')
      setTtsVoice(winZh?.id || ttsVoices[0].id)
    }
  }, [ttsVoices, ttsVoice])

  useEffect(() => {
    if (userPresets?.glossary_terms) {
      setGlossaryTermsInput(userPresets.glossary_terms.join('、'))
    }
  }, [userPresets?.glossary_terms])

  // SVIP Wave-2: Smart NG Retake Detector & Auto Chapters
  const [ngList, setNgList] = useState<NgCandidate[] | null>(null)
  const [ngSelected, setNgSelected] = useState<Record<string, boolean>>({})
  const [ngLoading, setNgLoading] = useState(false)
  const [chaptersRes, setChaptersRes] = useState<ChaptersResult | null>(null)
  const [chaptersLoading, setChaptersLoading] = useState(false)
  const [copiedChapter, setCopiedChapter] = useState(false)

  const nativeApp = isTauriDesktop()

  // Separation controls
  const [sepQuality, setSepQuality] = useState<'fast' | 'high'>('fast')

  const navItems: Array<{ id: LeftTab; label: string; icon: React.ReactNode }> = [
    { id: 'media', label: '媒体', icon: <Film className="w-4 h-4" /> },
    { id: 'transcript', label: '文本', icon: <FileText className="w-4 h-4" /> },
    { id: 'audio', label: '人声', icon: <AudioWaveform className="w-4 h-4" /> },
    { id: 'lut', label: 'LUT', icon: <Palette className="w-4 h-4" /> },
    { id: 'subtitle', label: '字幕', icon: <Subtitles className="w-4 h-4" /> },
    { id: 'effects', label: '特效', icon: <Wand2 className="w-4 h-4" /> },
    { id: 'stickers', label: '贴纸', icon: <Smile className="w-4 h-4" /> },
    { id: 'bgm', label: '配音/乐', icon: <Music className="w-4 h-4" /> },
    { id: 'ai', label: 'AI 接口', icon: <Bot className="w-4 h-4" /> },
  ]

  const speakerReview = useSpeakerReview(project, searchQuery)
  if (!project) return null

  const handleNativePickMedia = async (directory: boolean) => {
    const paths = await pickNativeFiles({
      title: directory ? '选择整个 Vlog 素材文件夹（自动递归扫描子目录）' : '选择视频或图片素材',
      directory,
      multiple: true,
      extensions: ['mp4', 'mov', 'mkv', 'm4v', 'avi', 'jpg', 'jpeg', 'png', 'webp'],
    })
    if (!paths || !paths.length) return
    setUploading(true)
    try {
      const res = await api.importLocalPaths(project.id, paths, true, true)
      res.tasks.forEach(pushTaskUpdate)
      await reloadCurrentProject()
      showToast(`已通过原生桌面直导 ${paths.length} 项（零拷贝原片）`, 'success')
    } catch (e) {
      showToast(`导入失败: ${String(e)}`, 'error')
    } finally {
      setUploading(false)
    }
  }

  const handleNativePickLuts = async () => {
    const paths = await pickNativeFiles({
      title: '选择官方 .cube 3D LUT 文件',
      directory: false,
      multiple: true,
      extensions: ['cube'],
    })
    if (!paths || !paths.length) return
    try {
      await api.importLutPaths(paths)
      await refreshLuts()
      showToast(`已导入 ${paths.length} 个 .cube LUT 文件`, 'success')
    } catch (e) {
      showToast(`LUT 导入失败: ${String(e)}`, 'error')
    }
  }

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || !files.length) return
    setUploading(true)
    try {
      const res = await api.uploadMedia(project.id, Array.from(files))
      res.tasks.forEach(pushTaskUpdate)
      await reloadCurrentProject()
      showToast(`已导入 ${files.length} 个素材，后台正在生成流畅代理`, 'success')
    } catch (e) {
      showToast(`导入失败: ${String(e)}`, 'error')
    } finally {
      setUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const handleImportLocalPaths = async () => {
    const lines = localPathInput
      .split(/\r?\n/)
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean)
    if (!lines.length) return
    setUploading(true)
    try {
      const res = await api.importLocalPaths(project.id, lines, true, true)
      res.tasks.forEach(pushTaskUpdate)
      await reloadCurrentProject()
      setLocalPathInput('')
      setShowPathBox(false)
      showToast(`已从本机路径直接导入，无需拷贝原片`, 'success')
    } catch (e) {
      showToast(`本机路径导入失败: ${String(e)}`, 'error')
    } finally {
      setUploading(false)
    }
  }

  const handleRunSeparation = async (assetIds?: string[]) => {
    const ids = assetIds ?? project.assets.filter((a) => a.has_audio).map((a) => a.id)
    if (!ids.length) {
      showToast('请先导入带音轨的视频素材', 'info')
      return
    }
    try {
      const task = await api.separateAudio(project.id, ids, sepQuality)
      pushTaskUpdate(task)
      showToast(`已启动人声/背景分离（${sepQuality === 'high' ? '高保真 BS-RoFormer' : '极速 Demucs'}）`, 'info')
    } catch (e) {
      showToast(`启动分离失败: ${String(e)}`, 'error')
    }
  }

  const handleUploadLut = async (files: FileList | null) => {
    if (!files || !files.length) return
    try {
      for (const f of Array.from(files)) {
        await api.uploadLut(f)
      }
      await refreshLuts()
      showToast(`已导入 .cube LUT 文件到 ${systemInfo?.luts_dir || '本地 LUT 目录'}`, 'success')
    } catch (e) {
      showToast(`LUT 导入失败: ${String(e)}`, 'error')
    } finally {
      if (lutInputRef.current) lutInputRef.current.value = ''
    }
  }

  const handleUploadBgm = async (files: FileList | null) => {
    if (!files || !files.length) return
    try {
      await ensureTimelineSaved(project)
      await api.uploadBgm(project.id, files[0], targetAudioTrack, playhead)
      await reloadCurrentProject()
      showToast(`已添加音频「${files[0].name}」到独立音频轨 A${targetAudioTrack + 1}`, 'success')
    } catch (e) {
      showToast(`音频导入失败: ${String(e)}`, 'error')
    } finally {
      if (bgmInputRef.current) bgmInputRef.current.value = ''
    }
  }

  const handleTranslateBilingual = async () => {
    try {
      await ensureTimelineSaved(project)
      const task = await api.translateSubtitles(project.id, translateLang)
      pushTaskUpdate(task)
      showToast('已启动 AI 双语字幕翻译，完成后自动刷新字幕', 'info')
    } catch (e) {
      showToast(`翻译启动失败: ${String(e)}`, 'error')
    }
  }

  const handleGenerateTts = async () => {
    if (!ttsText.trim()) {
      showToast('请先输入需要 AI 朗读的旁白文案', 'info')
      return
    }
    setTtsLoading(true)
    try {
      await ensureTimelineSaved(project)
      await api.generateTts(project.id, {
        text: ttsText.trim(),
        voice: ttsVoice,
        rate: ttsRate,
        timeline_start: playhead,
      })
      await reloadCurrentProject()
      setTtsText('')
      showToast('已将本地配音插入提交时的时间线和播放头位置', 'success')
    } catch (e) {
      showToast(`AI 配音失败: ${String(e)}`, 'error')
    } finally {
      setTtsLoading(false)
    }
  }

  const handleDetectNg = async () => {
    setNgLoading(true)
    try {
      const res = await api.detectNgRetakes(project.id)
      setNgList(res.candidates)
      const sel: Record<string, boolean> = {}
      res.candidates.forEach((c) => {
        // Filler-word lines should NOT be pre-checked for full video deletion; user can clean text only
        sel[c.sub_id] = c.kind !== 'filler'
      })
      setNgSelected(sel)
      setChaptersRes(null)
      if (!res.candidates.length) {
        showToast('文稿非常干净，未检测到明显重录 NG 废片或纯口癖段落', 'info')
      } else {
        showToast(`智能识别到 ${res.candidates.length} 处 NG 重录/卡壳（预计可省 ${res.total_saved_sec.toFixed(1)}s）`, 'success')
      }
    } catch (e) {
      showToast(`NG 检测失败: ${String(e)}`, 'error')
    } finally {
      setNgLoading(false)
    }
  }

  const handleApplyDeleteNg = () => {
    if (!ngList) return
    const ids = ngList.filter((c) => ngSelected[c.sub_id]).map((c) => c.sub_id)
    if (!ids.length) {
      showToast('请至少勾选一条要剪除的 NG 片段', 'info')
      return
    }
    deleteMultipleSubtitles(ids)
    setNgList(null)
  }

  const handleGenerateChapters = async () => {
    setChaptersLoading(true)
    try {
      const res = await api.generateChapters(project.id, 6)
      setChaptersRes(res)
      setNgList(null)
      showToast(`已生成 ${res.chapters.length} 个 B站/YouTube 章节目录与标题灵感`, 'success')
    } catch (e) {
      showToast(`章节生成失败: ${String(e)}`, 'error')
    } finally {
      setChaptersLoading(false)
    }
  }

  const handleCopyText = async (txt: string, label: string) => {
    try {
      await navigator.clipboard.writeText(txt)
      setCopiedChapter(true)
      setTimeout(() => setCopiedChapter(false), 1800)
      showToast(`已复制${label}到剪贴板`, 'success')
    } catch {
      showToast('剪贴板复制失败，请手动选中复制', 'error')
    }
  }

  const handleSaveGlossary = async () => {
    const terms = glossaryTermsInput
      .split(/[、,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    const reps = [...(userPresets?.glossary_replacements || [])]
    if (glossaryWrong.trim() && glossaryRight.trim()) {
      reps.push({ wrong: glossaryWrong.trim(), right: glossaryRight.trim() })
      setGlossaryWrong('')
      setGlossaryRight('')
    }
    try {
      await api.updateGlossary(terms, reps)
      await refreshPresets()
      showToast('个人词库已保存，下次识别字幕时自动使用', 'success')
    } catch (e) {
      showToast(`保存词库失败: ${String(e)}`, 'error')
    }
  }

  const handleRelinkAsset = async (assetId?: string) => {
    let targetPath: string | null = null
    if (nativeApp) {
      const picked = await pickNativeFiles({
        title: assetId ? '重新定位原素材文件' : '选择包含脱机素材的文件夹（批量重连）',
        directory: !assetId,
        multiple: false,
        extensions: assetId
          ? ['mp4', 'mov', 'mkv', 'm4v', 'avi', 'jpg', 'jpeg', 'png', 'webp', 'mp3', 'wav']
          : undefined,
      })
      targetPath = picked?.[0] || null
    } else {
      targetPath = window.prompt(
        assetId
          ? '请输入移动后的原素材完整路径或所在文件夹路径：'
          : '请输入包含原素材的文件夹路径（将递归匹配并重连所有脱机视频/图片/音频）：',
      )
    }
    if (!targetPath) return
    try {
      const res = await api.relinkMedia(project.id, targetPath, assetId)
      await reloadCurrentProject()
      showToast(`已成功重新定位 ${res.relinked} 个原素材`, 'success')
    } catch (e) {
      showToast(`重新定位失败: ${String(e)}`, 'error')
    }
  }

  const handleSaveSubPreset = async () => {
    const name = newSubPresetName.trim() || `个人字幕 ${(userPresets?.subtitle_presets?.length || 0) + 1}`
    try {
      await api.addSubtitlePreset(name, project.subtitle_style as unknown as Record<string, unknown>)
      await refreshPresets()
      setNewSubPresetName('')
      showToast(`已保存个人字幕模板「${name}」到本地预设库`, 'success')
    } catch (e) {
      showToast(`保存字幕模板失败: ${String(e)}`, 'error')
    }
  }

  const handleIndexVisuals = async () => {
    try {
      const task = await api.indexProjectVisuals(project.id)
      pushTaskUpdate(task)
      showToast('已启动本地中文 CLIP 视觉索引构建（完成后可离线按画面内容搜镜头）', 'info')
    } catch (e) {
      showToast(`视觉索引构建失败: ${String(e)}`, 'error')
    }
  }

  const handleVisualSearch = async () => {
    if (!visualQuery.trim()) return
    setSearchingVisual(true)
    try {
      const res = await api.searchProjectVisuals(project.id, visualQuery.trim(), 8)
      setVisualHits(res.hits)
      setVisualIndexed(res.indexed)
      setHighlights(null)
      if (!res.hits.length) {
        showToast(
          res.indexed ? '未找到匹配该描述的镜头' : '未命中台词；点击「建索引」即可开启画面内容语义搜镜头',
          'info',
        )
      }
    } catch (e) {
      showToast(`语义搜镜头失败: ${String(e)}`, 'error')
    } finally {
      setSearchingVisual(false)
    }
  }

  const handleAutoHighlights = async () => {
    setAnalyzingHl(true)
    try {
      const res = await api.analyzeHighlightShots(project.id, 6, 4.0)
      setHighlights(res.highlights)
      setVisualHits(null)
      showToast(`已评估选出 ${res.highlights.length} 段候选精彩镜头，可试看或一键生成高光粗剪`, 'success')
    } catch (e) {
      showToast(`精彩镜头分析失败: ${String(e)}`, 'error')
    } finally {
      setAnalyzingHl(false)
    }
  }

  const handleExportSrtOnly = async (language: 'display' | 'primary' | 'secondary' | 'both' = 'display', includeHidden = false) => {
    try {
      await useEditorStore.getState().flushPendingSave()
      const state = useEditorStore.getState()
      if (state.saveStatus !== 'saved' || state.project !== project) throw new Error('工程未保存或已更改，请重试')
      const res = await api.exportSrtOnly(project.id, language, includeHidden)
      const extra = res.missing_translations ? `（${res.missing_translations} 条缺译文）` : ''
      showToast(`已导出 ${res.count} 条字幕${extra}到 ${res.srt_path}`, 'success')
    } catch (e) {
      showToast(`导出 SRT 失败: ${String(e)}`, 'error')
    }
  }

  const filteredAssets = project.assets
    .filter((a) => {
      if (mediaFilter !== 'all' && a.tag !== mediaFilter) return false
      if (activeFolder === '__video__' && a.media_type === 'image') return false
      if (activeFolder === '__image__' && a.media_type !== 'image') return false
      if (activeFolder !== '__all__' && activeFolder !== '__video__' && activeFolder !== '__image__') {
        if ((a.folder || '') !== activeFolder) return false
      }
      if (mediaSearch.trim()) {
        const q = mediaSearch.trim().toLowerCase()
        if (!a.name.toLowerCase().includes(q) && !(a.device_label || '').toLowerCase().includes(q)) {
          return false
        }
      }
      return true
    })
    .sort((a, b) => {
      if (mediaSort === 'name') return a.name.localeCompare(b.name, 'zh-CN')
      if (mediaSort === 'duration') return (b.duration || 0) - (a.duration || 0)
      if (mediaSort === 'device') return (a.device_label || '').localeCompare(b.device_label || '', 'zh-CN')
      return (a.creation_time || '').localeCompare(b.creation_time || '')
    })

  const filteredSubtitles = speakerReview.rows

  const selectedVideo = project.clips.find(c => c.id === selectedClipId)
  const selectedAsset = selectedVideo?.asset_id
  const protectedAssets = new Set([
    ...project.assets.filter(a=>a.ambient_protected).map(a=>a.id),
    ...project.clips.filter(c=>c.ambient_protected).map(c=>c.asset_id),
  ])
  const silenceSegments = project.subtitles.filter(s => s.is_silence && !s.deleted &&
    !protectedAssets.has(s.asset_id) && s.source_end-s.source_start-2*silencePad>=.15 &&
    (silenceScope==='all_speech' || s.asset_id===selectedAsset))
  const silenceCount = silenceSegments.length
  const silenceSavableSec = silenceSegments.reduce((acc, s) => {
    const segDur = Math.max(0, s.source_end - s.source_start)
    return acc + Math.max(0, segDur - silencePad * 2)
  }, 0)
  const missingAssetsCount = project.assets.filter((a) => a.source_missing).length
  const missingProxyCount = project.assets.filter(
    (a) => a.media_type !== 'image' && !a.source_missing && a.proxy_status !== 'done',
  ).length

  const toggleAssetBatchSelect = (assetId: string) => {
    setSelectedAssetIds((prev) =>
      prev.includes(assetId) ? prev.filter((id) => id !== assetId) : [...prev, assetId],
    )
  }

  const hasMedia = project.assets.length > 0
  const pick = () => nativeApp ? void handleNativePickMedia(false) : fileInputRef.current?.click()
  const compact = view === 'grid'
  const currentAsset = previewMode === 'source' ? sourcePreviewAssetId : project.clips.find(c=>c.id===selectedClipId)?.asset_id
  const filtered = mediaFilter !== 'all' || activeFolder !== '__all__'
  const used = new Map<string,number>()
  for (const c of project.clips) if (!c.disabled) used.set(c.asset_id,(used.get(c.asset_id) || 0)+1)
  const folders = new Map<string,number>()
  for (const asset of project.assets) {
    const type = asset.media_type==='image' ? '__image__' : '__video__'
    folders.set(type,(folders.get(type) || 0)+1)
    if (asset.folder) folders.set(asset.folder,(folders.get(asset.folder) || 0)+1)
  }

  return (
    <aside className="vc-bin">
      <input ref={fileInputRef} type="file" accept="video/*,image/*,.mp4,.mov,.mkv,.m4v,.jpg,.jpeg,.png,.webp"
        multiple className="hidden" onChange={e=>handleUploadFiles(e.target.files)}/>
      <button ref={importButton} className="hidden" disabled={uploading} tabIndex={-1} aria-hidden="true" onClick={pick}/>
      <nav className="vc-rail" aria-label="素材与工具">
        {navItems.map(item => (
          <button key={item.id} onClick={()=>setLeftTab(item.id)} aria-pressed={leftTab===item.id} title={item.label}>
            {item.icon}<span>{item.label}</span>
          </button>
        ))}
      </nav>
      <div className="vc-left-body">
        {leftTab === 'media' && (
          <section className="vc-media" aria-label="本地素材库"
            onDragOver={e=>{if (!nativeApp && e.dataTransfer.types.includes('Files')) e.preventDefault()}}
            onDrop={e=>{if (!nativeApp && e.dataTransfer.files.length) {e.preventDefault();void handleUploadFiles(e.dataTransfer.files)}}}>
            <div className="vc-bin-head">
              <h2>素材库</h2><span className="vc-count">{project.assets.length}</span>
              <div className="flex-1"/>
                <button className="vc-btn" title="管理素材分类文件夹" aria-label="管理素材分类文件夹"
                aria-pressed={tools==='filters'} onClick={() => {
                  setTools(tools==='filters' ? null : 'filters')
                  setShowNewFolder(!hasMedia && tools!=='filters')
                }}><FolderPlus size={16}/></button>
              {hasMedia && <>
                <button className="vc-btn" title="智能搜索与精彩片段" aria-label="智能搜索与精彩片段"
                  aria-pressed={tools==='smart'} onClick={()=>setTools(tools==='smart'?null:'smart')}><Sparkles size={16}/></button>
                <button className="vc-btn" title="多选素材" aria-label="多选素材" aria-pressed={batchSelectMode}
                  onClick={()=>{setBatchSelectMode(!batchSelectMode); setSelectedAssetIds([])}}><CheckSquare2 size={16}/></button>
                <span className="vc-vline"/>
                {(['grid','list'] as const).map(v=><button key={v} aria-pressed={view===v} className="vc-btn"
                  title={v==='grid'?'网格视图':'详细列表'} aria-label={v==='grid'?'网格视图':'详细列表'} onClick={()=>{
                    setView(v); setDetails(null)
                    try { localStorage.setItem('vc.library',v) } catch { /* optional preference */ }
                  }}>{v==='grid'?<LayoutGrid size={15}/>:<AlignJustify size={16}/>}</button>)}
              </>}
            </div>
            <div className="vc-bin-scroll">
              <div className="vc-import">
                <button onClick={pick} className="vc-import-action" disabled={uploading} title="导入视频或图片">
                  {uploading ? <Loader2 size={15} className="animate-spin"/> : <Plus size={17}/>}
                  {uploading ? '导入中' : '导入素材'}
                </button>
                {nativeApp && <button className="vc-btn" onClick={()=>handleNativePickMedia(true)} disabled={uploading}
                  title="导入整个文件夹" aria-label="导入整个文件夹"><FolderOpen size={16}/></button>}
                <button className="vc-btn" title="粘贴本机文件或文件夹路径" aria-label="粘贴本机路径"
                  aria-pressed={showPathBox} onClick={()=>setShowPathBox(!showPathBox)}><FolderInput size={16}/></button>
                {hasMedia && <button className="vc-btn vc-roughcut"
                  onClick={() => {
                    if (trackLocks.V1 || project.clips.some(c => c.track === 'V1')) {
                      roughCutDialog.current?.showModal()
                    } else {
                      buildRoughCutFromKept(false)
                    }
                  }}
                  title="根据拍摄时间自动组接素材"><Wand2 size={14}/>生成粗剪</button>}
              </div>
              <dialog className="vc-rough-dialog" ref={roughCutDialog} aria-labelledby="rough-cut-title"
                key={project.id} onKeyDown={e => e.stopPropagation()}>
                <h3 id="rough-cut-title"><Wand2 size={17}/>生成粗剪</h3>
                <p>将按拍摄时间排列本工程的素材，略过已标为「跳过」或离线的文件。</p>
                <p>{trackLocks.V1 ? '主轨已锁定，可新建序列保留原有剪辑。'
                  : '新建序列会保留当前剪辑。替换主轨会覆盖 V1 上已有的片段。'}</p>
                <div>
                  <button className="vc-btn" onClick={() => roughCutDialog.current?.close()}>取消</button>
                  <button className="vc-btn" disabled={trackLocks.V1} onClick={() => {
                    roughCutDialog.current?.close()
                    buildRoughCutFromKept(false)
                  }}>替换主轨</button>
                  <button className="vc-primary" onClick={() => {
                    roughCutDialog.current?.close()
                    buildRoughCutFromKept(true)
                  }}>新建序列</button>
                </div>
              </dialog>
              {showPathBox && (
                <div className="bg-[#121316] p-2 rounded-md border border-[#2C303A] space-y-1.5">
                  <textarea
                    rows={3}
                    value={localPathInput}
                    onChange={(e) => setLocalPathInput(e.target.value)}
                    placeholder={'粘贴完整文件路径或文件夹路径（每行一个），例如：\nF:\\Vlog\\DJI_20261206_0001_D.MP4'}
                    className="w-full bg-[#1A1C21] border border-[#2E323C] rounded p-1.5 text-[11px] text-zinc-200 outline-none focus:border-[#00D4DA]"
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      onClick={() => setShowPathBox(false)}
                      className="px-2 py-1 text-[11px] text-zinc-400 hover:text-zinc-200"
                    >
                      取消
                    </button>
                    <button
                      onClick={handleImportLocalPaths}
                      disabled={uploading}
                      className="px-2.5 py-1 rounded bg-[#00D4DA] text-[#090B0E] font-semibold text-[11px] hover:bg-[#22E5EA]"
                    >
                      直接导入
                    </button>
                  </div>
                </div>
              )}

              {(hasMedia || tools==='filters') && <>
                {hasMedia && <div className="vc-search">
                  <label><Search size={14}/>
                    <input placeholder="搜索名称或设备" value={mediaSearch} aria-label="搜索名称或设备"
                      onChange={e=>setMediaSearch(e.target.value)}/>
                    {mediaSearch && <button onClick={()=>setMediaSearch('')} aria-label="清空搜索"><X size={14}/></button>}
                  </label>
                  <div className="vc-sort" title="素材排序方式"><ArrowDownWideNarrow size={16}/>
                <select aria-label="素材排序方式"
                  value={mediaSort}
                  onChange={(e) => {
                    setMediaSort(e.target.value as 'creation_time' | 'name' | 'duration' | 'device')
                    e.currentTarget.blur()
                  }}
                  className="bg-[#121316] border border-[#2A2D35] rounded px-1 py-0.5 text-[10px] text-zinc-300 shrink-0"
                  title="素材排序方式"
                >
                  <option value="creation_time">按拍摄时间</option>
                  <option value="name">按文件名</option>
                  <option value="duration">按时长</option>
                  <option value="device">按设备</option>
                </select>

                  </div>
                  <button className="vc-btn" title="筛选与分类" aria-label="筛选与分类"
                    aria-pressed={tools==='filters'||filtered} onClick={()=>setTools(tools==='filters'?null:'filters')}><ListFilter size={17}/></button>
                </div>}
                {tools==='filters' && <div className="vc-bin-tools">
              {compact && hasMedia && <label className="vc-thumb-controls">
                缩略图
                <input type="range" min={0} max={2} step={1} aria-label="缩略图大小"
                  value={['small','medium','large'].indexOf(thumbSize)}
                  onChange={e=>{
                    const next = ['small','medium','large'][Number(e.target.value)]
                    setThumbSize(next)
                    try { localStorage.setItem('vc.thumbnail.size',next) } catch { /* optional preference */ }
                  }}/>
                <span>{thumbSize==='large'?'大':thumbSize==='small'?'小':'中'}</span>
              </label>}
              {/* Quick Screening Filter Bar: 全部 / 保留 / 待定 / 跳过 */}
              <div className="grid grid-cols-4 gap-1">
                {(
                  [
                    { id: 'all', label: '全部' },
                    { id: 'highlight', label: '保留' },
                    { id: 'maybe', label: '待定' },
                    { id: 'reject', label: '跳过' },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    onClick={() => setMediaFilter(f.id)}
                    className={`py-0.5 rounded text-[10px] border transition ${
                      mediaFilter === f.id
                        ? 'bg-[#252A36] border-[#00D4DA]/60 text-[#00D4DA]'
                        : 'bg-[#121318] border-[#252832] text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-1 gap-0.5" role="group" aria-label="素材分类文件夹">
                {[
                  { id: '__all__', label: '全部素材' },
                  { id: '__video__', label: '视频' },
                  { id: '__image__', label: '图片' },
                  ...(project.media_folders || []).map((fn) => ({ id: fn, label: `${fn}` })),
                ].map((f) => (
                  <button
                    key={f.id}
                    onClick={() => setActiveFolder(f.id)}
                    className="vc-folder" aria-pressed={activeFolder===f.id} title={f.label}
                  >
                    <FolderOpen size={14}/><span>{f.label}</span>
                    <small>{f.id==='__all__'?project.assets.length:folders.get(f.id) || 0}</small>
                  </button>
                ))}
                <button
                  onClick={() => setShowNewFolder((v) => !v)}
                  className="px-1.5 py-0.5 rounded text-[9px] bg-[#1E212B] hover:bg-[#2A2E3C] text-zinc-300"
                  title="新建素材分类文件夹（如 log视频 / pics）"
                >
                  +文件夹
                </button>
              </div>
              {showNewFolder && (
                <div className="flex items-center gap-1">
                  <input
                    value={newFolderInput}
                    onChange={(e) => setNewFolderInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newFolderInput.trim()) {
                        createMediaFolder(newFolderInput.trim())
                        setActiveFolder(newFolderInput.trim())
                        setNewFolderInput('')
                        setShowNewFolder(false)
                      }
                    }}
                    placeholder="文件夹名（如旅行素材）"
                    className="min-w-0 flex-1 bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 text-[10px] text-zinc-100 outline-none focus:border-[#00D4DA]"
                  />
                  <button
                    onClick={() => {
                      if (newFolderInput.trim()) {
                        createMediaFolder(newFolderInput.trim())
                        setActiveFolder(newFolderInput.trim())
                        setNewFolderInput('')
                        setShowNewFolder(false)
                      }
                    }}
                    className="px-2 py-0.5 rounded bg-[#00D4DA] text-[#090B0E] text-[10px] font-semibold"
                  >
                    创建
                  </button>
                </div>
              )}

                  {hasMedia && <button className="vc-btn w-full" onClick={sortClipsByCreationTime} disabled={trackLocks.V1}
                    title={trackLocks.V1 ? '请先解锁 V1 主轨' : '根据拍摄时间调整主轨顺序'}>
                    <ArrowDownWideNarrow size={15}/>按拍摄时间重排主轨
                  </button>}
                </div>}
                {tools==='smart' && <div className="vc-bin-tools">
                  <div className="vc-search">
                    <label>
                      <Search size={14}/>
                      <input value={visualQuery} aria-label="搜索画面或台词"
                        onChange={e => setVisualQuery(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing && !searchingVisual) handleVisualSearch()
                        }}
                        placeholder="搜索画面或台词" />
                    </label>
                    <button className="vc-btn" onClick={handleVisualSearch} disabled={searchingVisual}>
                      {searchingVisual ? <Loader2 className="animate-spin" size={14}/> : '搜索'}
                    </button>
                  </div>
                  <div className="vc-smart-actions">
                    <button className="vc-btn" onClick={handleIndexVisuals} title="用本地中文 CLIP 建立视觉索引，支持离线搜画面">
                      建立索引
                    </button>
                    <button className="vc-btn" onClick={handleAutoHighlights} disabled={analyzingHl}
                      title="按清晰度、色彩、运镜和口播挑选候选镜头">
                      {analyzingHl ? <Loader2 className="animate-spin" size={14}/> : <Sparkles size={13}/>}
                      挑选高光
                    </button>
                  </div>
              {visualHits !== null && (
                <div className="bg-[#121318] border border-violet-500/40 rounded-md p-2 space-y-1.5">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-violet-300 font-semibold">
                      语义搜镜头 ({visualHits.length}) {visualIndexed ? '· 视觉索引已启用' : '· 仅台词'}
                    </span>
                    <button onClick={() => setVisualHits(null)} className="text-zinc-400 hover:text-zinc-200">关闭</button>
                  </div>
                  <div className="max-h-32 overflow-y-auto space-y-1">
                    {visualHits.map((h, i) => (
                      <button
                        key={i}
                        onClick={() => {
                          if (h.timeline_time !== null) setPlayhead(h.timeline_time)
                          else {
                            openSourcePreview(h.asset_id)
                            setSourcePlayhead(h.source_time)
                          }
                        }}
                        className="w-full text-left p-1 rounded bg-[#1A1C24] hover:bg-[#232734] text-[10px] flex items-center justify-between gap-1"
                      >
                        <span className="truncate text-zinc-200">{h.asset_name} · {h.reason}</span>
                        <span className="font-mono text-[#00D4DA] shrink-0">{h.source_time.toFixed(1)}s</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {highlights !== null && (
                <div className="bg-[#121318] border border-amber-500/40 rounded-md p-2 space-y-1.5">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-amber-300 font-semibold">本地候选精彩镜头 ({highlights.length})</span>
                    <button onClick={() => setHighlights(null)} className="text-zinc-400 hover:text-zinc-200">关闭</button>
                  </div>
                  <div className="max-h-32 overflow-y-auto space-y-1">
                    {highlights.map((hl, i) => (
                      <button
                        key={i}
                        onClick={() => {
                          openSourcePreview(hl.asset_id)
                          setSourcePlayhead(hl.source_start)
                        }}
                        className="w-full text-left p-1 rounded bg-[#1A1C24] hover:bg-[#242836] text-[10px] flex items-center justify-between gap-1 transition"
                        title="点击在源监视器试看该段高光镜头"
                      >
                        <span className="truncate text-zinc-200">
                          #{i + 1} {hl.asset_name} ({hl.source_start.toFixed(0)}-{hl.source_end.toFixed(0)}s) · {hl.reason}
                        </span>
                        <span className="font-mono text-amber-300 shrink-0">{Math.round(hl.score * 100)}分</span>
                      </button>
                    ))}
                  </div>
                  {highlights.length > 0 && (
                    <div className="grid grid-cols-2 gap-1">
                      <button
                        onClick={() => {
                          buildHighlightRoughCut(highlights, true)
                          setHighlights(null)
                        }}
                        className="py-1 rounded bg-amber-500 hover:bg-amber-400 text-[#090B0E] font-semibold text-[10px]"
                      >
                        新序列生成高光
                      </button>
                      <button
                        onClick={() => {
                          if (trackLocks.V1) {
                            showToast('V1 已锁定，请先解锁轨道', 'info')
                            return
                          }
                          buildHighlightRoughCut(highlights, false)
                          setHighlights(null)
                        }}
                        className="py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 font-medium text-[10px]"
                      >
                        覆盖当前 V1
                      </button>
                    </div>
                  )}
                </div>
              )}

                </div>}
              {batchSelectMode && (
                <div className="bg-[#121318] border border-[#00D4DA]/40 rounded p-1.5 space-y-1 text-[10px]">
                  <div className="flex items-center justify-between text-zinc-300">
                    <span>已选 {selectedAssetIds.length} 项</span>
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => setSelectedAssetIds(filteredAssets.map((a) => a.id))}
                        className="text-[#00D4DA] hover:underline"
                      >
                        全选
                      </button>
                      <button
                        onClick={() => setSelectedAssetIds([])}
                        className="text-zinc-400 hover:text-zinc-200"
                      >
                        清空
                      </button>
                    </div>
                  </div>
                  {selectedAssetIds.length > 0 && (
                    <div className="grid grid-cols-4 gap-1">
                      <button
                        onClick={() => {
                          if (trackLocks.V1) {
                            showToast('V1 已锁定，请先解锁轨道', 'info')
                            return
                          }
                          selectedAssetIds.forEach((id) => addAssetToTimeline(id, 'V1'))
                          showToast(`已将 ${selectedAssetIds.length} 个素材依次加入 V1 主轨`, 'success')
                        }}
                        className="py-0.5 rounded bg-[#00D4DA]/20 text-[#00D4DA]"
                      >
                        +主轨
                      </button>
                      <button
                        onClick={() => {
                          selectedAssetIds.forEach((id) => setAssetTag(id, 'highlight'))
                          showToast(`已批量标记 ${selectedAssetIds.length} 个保留素材`, 'success')
                        }}
                        className="py-0.5 rounded bg-amber-500/20 text-amber-200"
                      >
                        ★保留
                      </button>
                      <button
                        onClick={() => handleRunSeparation(selectedAssetIds)}
                        className="py-0.5 rounded bg-cyan-500/20 text-cyan-200"
                      >
                        分离人声
                      </button>
                      <button
                        disabled={submitting}
                        onClick={() => void transcribeAssets(selectedAssetIds)}
                        className="py-0.5 rounded bg-violet-500/20 text-violet-200"
                      >
                        转文字
                      </button>
                    </div>
                  )}
                </div>
              )}

              {(missingAssetsCount > 0 || missingProxyCount > 0) && (
                <div className="flex items-center gap-1 pt-0.5">
                  {missingAssetsCount > 0 && (
                    <button
                      onClick={() => handleRelinkAsset()}
                      className="flex-1 py-1 px-1.5 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/45 text-amber-200 text-[10px] font-medium flex items-center justify-center gap-1"
                    >
                      <Link2 className="w-3 h-3" />
                      <span>批量重连脱机 ({missingAssetsCount})</span>
                    </button>
                  )}
                  {missingProxyCount > 0 && (
                    <button
                      onClick={() => rebuildProjectProxies()}
                      className="flex-1 py-1 px-1.5 rounded bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/40 text-cyan-200 text-[10px] font-medium flex items-center justify-center gap-1"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>重建代理 ({missingProxyCount})</span>
                    </button>
                  )}
                </div>
              )}

                {hasMedia && filtered && <button className="vc-filter-clear" onClick={()=>{setMediaFilter('all');setActiveFolder('__all__')}}>
                  已筛选 · {filteredAssets.length} 项 <X size={13}/> 清除
                </button>}
              </>}
              {filteredAssets.length === 0 ? (
                <div className="vc-bin-empty">
                  {hasMedia ? <><Search size={24}/><strong>没有匹配的素材</strong>
                    <button className="vc-btn" onClick={()=>{setMediaSearch(''); setActiveFolder('__all__'); setMediaFilter('all')}}>清除筛选</button>
                  </> : <>
                    <FolderPlus size={28} strokeWidth={1.4}/>
                    <strong>还没有素材</strong>
                    <span>{nativeApp?'可导入视频、图片或整个文件夹':'点击导入，或把视频和图片拖到这里'}</span>
                    <button className="vc-btn" onClick={()=>setShowPathBox(true)}>从本机路径添加</button>
                  </>}
                </div>
              ) : <div className={compact ? 'vc-thumbs' : 'vc-detail-list'} data-size={thumbSize}>
                {filteredAssets.map((asset, assetIndex) => compact && details !== asset.id && !asset.source_missing ? (
                  <article key={asset.id} draggable className="vc-asset"
                    data-selected={batchSelectMode ? selectedAssetIds.includes(asset.id) : asset.id===currentAsset}
                    onDragStart={e=>{e.dataTransfer.setData('application/x-vlogcut-asset-id',asset.id); e.dataTransfer.effectAllowed='copy'}}>
                    <div className="relative">
                    <button className="vc-thumb" title={mediaInfo(asset)}
                      aria-label={(batchSelectMode?'选择 ':'预剪 ')+asset.name}
                      aria-pressed={batchSelectMode ? selectedAssetIds.includes(asset.id) : asset.id===currentAsset}
                      onClick={()=>batchSelectMode ? toggleAssetBatchSelect(asset.id) : openSourcePreview(asset.id)}>
                      <MediaThumbnail asset={asset} index={assetIndex}/>
                      <span className="vc-thumb-time">{asset.media_type==='image'?'图片':formatShortDur(asset.duration)}</span>
                      {batchSelectMode ? <span className="vc-thumb-tag">{selectedAssetIds.includes(asset.id)?'已选择':'选择'}</span>
                        : asset.tag && asset.tag!=='none' && <span className="vc-thumb-tag" data-tag={asset.tag}>
                          {{highlight:'保留',reject:'跳过',maybe:'待定'}[asset.tag]}
                        </span>}
                      {!batchSelectMode && used.has(asset.id) && <span className="vc-used" title={'当前时间线已使用 '+used.get(asset.id)+' 次'}>
                        <Check size={12}/>{used.get(asset.id)}
                      </span>}
                    </button>
                    {!batchSelectMode && <button className="vc-asset-add" onClick={()=>addAssetToTimeline(asset.id,'V1')}
                      aria-label={'添加到主轨 '+asset.name} title="添加到主轨"><Plus size={14}/></button>}
                    </div>
                    <div className="vc-file-name">
                      <button title={mediaInfo(asset)} aria-label={asset.name} onClick={()=>batchSelectMode ? toggleAssetBatchSelect(asset.id) : openSourcePreview(asset.id)}><MediaName name={asset.name}/></button>
                      <button title="更多操作与素材信息" aria-label="更多素材操作" onClick={()=>setDetails(asset.id)}><MoreHorizontal size={15}/></button>
                    </div>
                    <span className="vc-media-hint">{mediaInfo(asset)}</span>
                  </article>
                ) : (
                  <div
                    key={asset.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData('application/x-vlogcut-asset-id', asset.id)
                      e.dataTransfer.effectAllowed = 'copy'
                    }}
                    data-selected={batchSelectMode ? selectedAssetIds.includes(asset.id) : asset.id===currentAsset}
                    className={`vc-detail rounded-lg bg-[#1C1E24] border overflow-hidden transition cursor-grab active:cursor-grabbing ${
                      asset.source_missing
                        ? 'border-amber-500/70'
                        : asset.tag === 'highlight'
                          ? 'border-amber-400/50'
                          : asset.tag === 'maybe'
                            ? 'border-sky-400/45'
                            : asset.tag === 'reject'
                              ? 'border-red-500/40 opacity-60'
                              : 'border-[#2A2D35] hover:border-[#3A3F4B]'
                    }`}
                  >
                    {compact && !asset.source_missing && <button className="vc-btn vc-back-grid" onClick={()=>setDetails(null)}>
                      <LayoutGrid size={13}/>收起详情
                    </button>}
                    {asset.source_missing && (
                      <button
                        onClick={() => handleRelinkAsset(asset.id)}
                        className="w-full px-2 py-1 bg-amber-500/20 hover:bg-amber-500/30 border-b border-amber-500/40 text-[10px] text-amber-200 flex items-center justify-between"
                      >
                        <span className="flex items-center gap-1 font-medium">
                          <AlertTriangle className="w-3 h-3" />
                          原素材已移动或离线
                        </span>
                        <span className="flex items-center gap-0.5 underline">
                          <Link2 className="w-3 h-3" />
                          重新定位
                        </span>
                      </button>
                    )}
                    <div className="flex gap-2 p-2">
                      <button
                        onClick={() => batchSelectMode ? toggleAssetBatchSelect(asset.id) : openSourcePreview(asset.id)}
                        aria-label={'预剪 ' + asset.name}
                        className="relative w-24 h-14 bg-black rounded overflow-hidden shrink-0 cursor-pointer group ring-1 ring-transparent hover:ring-[#00D4DA]"
                        title="点击进入「素材预剪」：在预览器里先拖动前后选区再加入时间轴"
                      >
                        <MediaThumbnail asset={asset} index={assetIndex}/>
                        <div className="absolute inset-0 bg-black/0 group-hover:bg-black/35 flex items-center justify-center opacity-0 group-hover:opacity-100 transition">
                          <span className="text-[9px] bg-[#00D4DA] text-black font-bold px-1.5 py-0.5 rounded">
                            {asset.media_type === 'image' ? '预览' : '预剪'}
                          </span>
                        </div>
                        <span className="absolute bottom-0.5 right-0.5 bg-black/75 px-1 rounded text-[10px] font-mono text-zinc-100">
                          {asset.media_type === 'image' ? '图片' : formatShortDur(asset.duration)}
                        </span>
                        {asset.media_type === 'image' ? (
                          <span className="absolute top-0.5 left-0.5 bg-[#00D4DA]/90 text-black font-bold px-1 rounded text-[9px]">
                            {asset.width}×{asset.height}
                          </span>
                        ) : asset.bit_depth >= 10 ? (
                          <span className="absolute top-0.5 left-0.5 bg-amber-500/90 text-black font-bold px-1 rounded text-[9px]">
                            10-bit
                          </span>
                        ) : null}
                      </button>

                      <div className="flex-1 min-w-0 flex flex-col justify-between">
                        <div>
                          <div className="flex items-center justify-between gap-1">
                            {batchSelectMode && (
                              <input
                                type="checkbox"
                                checked={selectedAssetIds.includes(asset.id)}
                                onChange={() => toggleAssetBatchSelect(asset.id)}
                                className="accent-[#00D4DA] shrink-0"
                              />
                            )}
                            {editingNameId === asset.id ? (
                              <input
                                autoFocus
                                value={editingNameVal}
                                onChange={(e) => setEditingNameVal(e.target.value)}
                                onBlur={() => {
                                  if (editingNameVal.trim() && editingNameVal.trim() !== asset.name) {
                                    renameAsset(asset.id, editingNameVal.trim())
                                  }
                                  setEditingNameId(null)
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    if (editingNameVal.trim() && editingNameVal.trim() !== asset.name) {
                                      renameAsset(asset.id, editingNameVal.trim())
                                    }
                                    setEditingNameId(null)
                                  } else if (e.key === 'Escape') {
                                    setEditingNameId(null)
                                  }
                                }}
                                className="flex-1 min-w-0 bg-[#121316] border border-[#00D4DA] rounded px-1 py-0.2 text-xs text-zinc-100 outline-none"
                              />
                            ) : (
                              <button
                                onClick={() => {
                                  setEditingNameId(asset.id)
                                  setEditingNameVal(asset.name)
                                }}
                                className="flex-1 min-w-0 text-left text-xs font-medium text-zinc-100 hover:text-[#00D4DA] truncate"
                                title={`${asset.name}（点击重命名）`}
                              >
                                <MediaName name={asset.name}/>
                              </button>
                            )}
                            <button
                              onClick={() => {
                                if (
                                  window.confirm(
                                    `确定将素材「${asset.name}」从当前工程移除吗？（不会删除硬盘上的原文件，但会移除时间轴上引用它的片段）`,
                                  )
                                ) {
                                  deleteAsset(asset.id)
                                }
                              }}
                              className="p-0.5 rounded text-zinc-500 hover:text-red-400 shrink-0"
                              title="从素材库移除此素材（不删原片）"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                          <div className="flex flex-wrap items-center gap-1 mt-0.5">
                            <span
                              className={`text-[10px] px-1.5 py-0.2 rounded ${
                                asset.device_type === 'dji_action5_log'
                                  ? 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/30'
                                  : asset.device_type === 'phone_log'
                                    ? 'bg-violet-500/15 text-violet-300 border border-violet-500/30'
                                    : 'bg-zinc-800 text-zinc-400'
                              }`}
                            >
                              {asset.device_label}
                            </span>
                            <span className="text-[10px] text-zinc-500">
                              {asset.width}×{asset.height} {Math.round(asset.fps)}fps
                            </span>
                          </div>
                          {/* Inline Editable Shooting Time (Section III: 拍摄时间缺失或错误时可手动纠正) */}
                          <div className="mt-0.5">
                            {editingTimeId === asset.id ? (
                              <input
                                autoFocus
                                value={editingTimeVal}
                                onChange={(e) => setEditingTimeVal(e.target.value)}
                                onBlur={() => {
                                  updateAssetCreationTime(asset.id, editingTimeVal.trim())
                                  setEditingTimeId(null)
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    updateAssetCreationTime(asset.id, editingTimeVal.trim())
                                    setEditingTimeId(null)
                                  }
                                }}
                                className="w-full bg-[#121316] border border-[#00D4DA] rounded px-1 py-0.2 text-[9px] font-mono text-zinc-100 outline-none"
                                placeholder="2026-12-06T10:30:00"
                              />
                            ) : (
                              <button
                                onClick={() => {
                                  setEditingTimeId(asset.id)
                                  setEditingTimeVal(asset.creation_time || '')
                                }}
                                className="text-[9px] font-mono text-zinc-500 hover:text-[#00D4DA] truncate max-w-full text-left"
                                title="点击手动纠正拍摄时间（用于按时间排序）"
                              >
                                ⏱ {asset.creation_time ? asset.creation_time.replace('T', ' ').slice(0, 19) : '补录拍摄时间'}
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center justify-between mt-1.5">
                          <div className="flex items-center gap-0.5">
                            <button
                              onClick={() =>
                                setAssetTag(asset.id, asset.tag === 'highlight' ? 'none' : 'highlight')
                              }
                              className={`p-1 rounded hover:bg-[#2A2D35] ${
                                asset.tag === 'highlight' ? 'text-amber-400' : 'text-zinc-500'
                              }`}
                              title="标记为保留/高光素材"
                            >
                              <Star className="w-3 h-3" />
                            </button>
                            <button
                              onClick={() =>
                                setAssetTag(asset.id, asset.tag === 'maybe' ? 'none' : 'maybe')
                              }
                              className={`p-1 rounded hover:bg-[#2A2D35] ${
                                asset.tag === 'maybe' ? 'text-sky-400' : 'text-zinc-500'
                              }`}
                              title="标记为待定素材"
                            >
                              <HelpCircle className="w-3 h-3" />
                            </button>
                            <button
                              onClick={() =>
                                setAssetTag(asset.id, asset.tag === 'reject' ? 'none' : 'reject')
                              }
                              className={`p-1 rounded hover:bg-[#2A2D35] ${
                                asset.tag === 'reject' ? 'text-red-400' : 'text-zinc-500'
                              }`}
                              title="标记为跳过/废片"
                            >
                              <XCircle className="w-3 h-3" />
                            </button>
                            <button
                              onClick={() => toggleAssetAmbientProtected(asset.id)}
                              className={`p-1 rounded hover:bg-[#2A2D35] ${
                                asset.ambient_protected ? 'text-emerald-400' : 'text-zinc-500'
                              }`}
                              title="保护环境声/风景空镜（防止一键去静音与查 NG 误删）"
                            >
                              <Shield className="w-3 h-3" />
                            </button>
                          </div>

                          <div className="flex items-center gap-1">
                            {(project.media_folders || []).length > 0 && (
                              <select
                                value={asset.folder || ''}
                                onChange={(e) => setAssetFolder(asset.id, e.target.value)}
                                className="bg-[#121316] border border-[#2B2F3B] rounded px-1 py-0.5 text-[9px] text-zinc-400 max-w-[54px]"
                                title="归类到素材文件夹"
                              >
                                <option value="">未分类</option>
                                {(project.media_folders || []).map((fn) => (
                                  <option key={fn} value={fn}>{fn}</option>
                                ))}
                              </select>
                            )}
                            <button
                              onClick={() => {
                                const newTr = addVideoTrack()
                                addAssetToTimeline(asset.id, newTr)
                              }}
                              className="px-1 py-0.5 rounded bg-violet-500/20 hover:bg-violet-500/35 text-violet-200 text-[9px] transition"
                              title="新建一条独立视频轨并放上去"
                            >
                              +新轨
                            </button>
                            <button
                              onClick={() => addAssetToTimeline(asset.id, 'V2')}
                              className="px-1.5 py-0.5 rounded bg-violet-500/15 hover:bg-violet-500/25 text-violet-300 text-[10px] transition"
                              title="添加到 V2 画中画/空镜轨"
                            >
                              +V2
                            </button>
                            <button
                              onClick={() => addAssetToTimeline(asset.id, 'V1')}
                              className="flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#00D4DA]/15 hover:bg-[#00D4DA]/25 text-[#00D4DA] text-[10px] font-medium transition"
                            >
                              <Plus className="w-3 h-3" />
                              <span>主轨</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Mini AI Status Footer */}
                    <div className="px-2 py-1 bg-[#15171B] border-t border-[#24272F] flex items-center justify-between text-[10px]">
                      <span className={asset.separation_status === 'done' ? 'text-cyan-400' : 'text-zinc-500'}>
                        人声分离: {asset.separation_status === 'done' ? '已完成' : '未分离'}
                      </span>
                      <span className={asset.transcription_status === 'done' ? 'text-emerald-400' : 'text-zinc-500'}>
                        转文字: {asset.transcription_status === 'done' ? '已完成' : '未识别'}
                      </span>
                    </div>
                  </div>
                ))}
              </div>}
            </div>
          </section>
        )}
        {/* === TAB 2: TEXT-BASED ROUGH CUT (TRANSCRIPT) === */}
        {leftTab === 'transcript' && (
          <div className="vc-script flex flex-col h-full min-h-0">
            <div className="px-3 py-2.5 border-b border-[#24272E] space-y-2 max-h-[60%] overflow-y-auto shrink-0">
              <div className="vc-script-tabs" role="group" aria-label="文本粗剪工具">
                {([['speech','转写与停顿'],['translation','翻译与词库'],['review','重录与章节']] as const).map(([key,label])=>(
                  <button key={key} aria-expanded={transcriptTool===key}
                    onClick={()=>setTranscriptTool(transcriptTool===key ? null : key)}>{label}</button>
                ))}
              </div>
              <div hidden={transcriptTool!=='speech'} className="space-y-2">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="text-xs font-semibold text-zinc-100">智能语音识别</span>
                  <button
                    onClick={() => { setLeftTab('subtitle'); setSubTab('match') }}
                    className="text-[10px] text-[#00D4DA] hover:underline shrink-0"
                    title="粘贴准备好的口播稿，按声音精准对齐零错字字幕"
                  >
                    文稿匹配 →
                  </button>
                </div>
                <div className="grid grid-cols-[62px_minmax(0,1fr)] gap-1.5">
                  <select
                    aria-label="语音识别语言" value={language}
                    onChange={e => useTranscription.setState({ language: e.target.value as SpeechLanguage })}
                    className="w-full min-w-0 bg-[#1E2025] border border-[#2E323C] rounded px-1 py-0.5 text-[10px] text-zinc-200 outline-none"
                    title="语音识别语言"
                  >
                    <option value="zh">中文</option>
                    <option value="yue">粤语</option>
                    <option value="en">英语</option>
                    <option value="ja">日语</option>
                    <option value="ko">韩语</option>
                    <option value="auto">自动</option>
                  </select>
                  <select
                    aria-label="识别模型" value={model}
                    title="自动模式优先使用中文高精度 Qwen3-ASR，其次为 SenseVoice、Whisper"
                    onChange={e => useTranscription.setState({ model: e.target.value as SpeechModelKey | 'auto' })}
                    className="w-full min-w-0 bg-[#1E2025] border border-[#2E323C] rounded px-1.5 py-0.5 text-[10px] text-zinc-200 outline-none"
                  >
                    <option value="auto">自动{autoModel ? ' · ' + speechModels[autoModel] : ''}</option>
                    <option value="qwen3-asr">Qwen3-ASR · 中文高精度</option>
                    <option value="sensevoice">SenseVoice · 极速中文</option>
                    <option value="large-v3-turbo">Large-v3 Turbo</option>
                    <option value="medium">Medium · 精细</option>
                    <option value="small">Small · 快速</option>
                  </select>
                </div>
              </div>

              {modelMissing && <p className="vc-script-tip">
                {chosenModel ? speechModels[chosenModel] + ' 未就绪。' : '本机未安装语音模型。'}
                {available?.length ? '可切换为自动，或' : '请'}
                <button className="text-[#00D4DA] hover:underline" onClick={() => setCacheModalOpen(true)}>打开模型中心</button>
              </p>}

              <div className="space-y-1.5">
                <button
                  disabled={submitting || !timelineSpeechClips.length}
                  onClick={() => void transcribeTimeline()}
                  title={timelineSpeechClips.length
                    ? `一键识别当前时间线全部 ${timelineSpeechClips.length} 段有声画面，并按画幅自动断句`
                    : '请先向时间线拖入有声视频片段'}
                  className="w-full py-1.5 rounded-md bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] font-semibold text-xs flex items-center justify-center gap-1"
                >
                  <Sparkles className="w-3.5 h-3.5 shrink-0" />
                  <span>识别当前时间线{timelineSpeechClips.length > 0 ? ` (${timelineSpeechClips.length}段)` : ''}</span>
                </button>
                <div className="flex items-stretch gap-1.5">
                  <button
                    disabled={submitting || !selectedSpeechClips.length}
                    onClick={() => void transcribeClips(selectedSpeechClips)}
                    title={selectedSpeechClips.length ? '只识别时间线上所选片段的保留部分，字幕分别对齐每个片段' : '请在时间线上选择一个或多个有声视频片段，可用 Ctrl+A 全选'}
                    className="vc-script-action flex-1"
                  >识别所选片段</button>
                  <button
                    disabled={submitting}
                    onClick={() => void transcribeAssets()}
                    title="完整识别工程内所有有声素材的台词和停顿，包括未放入时间线的素材"
                    className="vc-script-action flex-1"
                  >识别全部素材</button>
                </div>
              </div>

              {/* Jianying-style Smart Subtitle Options */}
              <div className="bg-[#1B1D22] border border-[#2A2D35] rounded-md p-2 space-y-1.5">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-zinc-300">
                  <label className="flex items-center gap-1 cursor-pointer" title="识别前清空未锁定字幕轨上的旧字幕，避免字幕重叠">
                    <input
                      type="checkbox"
                      checked={clearExisting}
                      onChange={e => useTranscription.setState({ clearExisting: e.target.checked })}
                    />
                    <span>清空已有字幕</span>
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer" title="开启 GTCRN 本地神经降噪，适合骑行风噪与嘈杂街头场景">
                    <input
                      type="checkbox"
                      checked={denoise}
                      onChange={e => useTranscription.setState({ denoise: e.target.checked })}
                    />
                    <span>户外降噪</span>
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer" title="识别时自动过滤 嗯/啊/那个/然后 等口语填充词">
                    <input
                      type="checkbox"
                      checked={removeFillers}
                      onChange={e => useTranscription.setState({ removeFillers: e.target.checked })}
                    />
                    <span>去口头禅</span>
                  </label>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <select
                    aria-label="字幕标点风格"
                    value={punctuationMode}
                    onChange={e => useTranscription.setState({ punctuationMode: e.target.value as PunctuationStyle })}
                    className="w-full min-w-0 bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 text-[10px] text-zinc-200 outline-none"
                    title="剪映风格自动去掉句尾逗号句号，仅保留问号与感叹号"
                  >
                    <option value="clean">标点 · 剪映简洁</option>
                    <option value="keep">标点 · 完整保留</option>
                    <option value="none">标点 · 全部去除</option>
                  </select>
                  <select
                    aria-label="同时生成双语"
                    value={bilingualTarget}
                    onChange={e => useTranscription.setState({ bilingualTarget: e.target.value as BilingualTarget })}
                    className="w-full min-w-0 bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 text-[10px] text-zinc-200 outline-none"
                    title="识别完成后自动衔接本地离线翻译，一次生成双语字幕"
                  >
                    <option value="">双语 · 仅原语</option>
                    <option value="en">+ 英文双语</option>
                    <option value="zh-CN">+ 中文双语</option>
                    <option value="ja">+ 日文双语</option>
                    <option value="ko">+ 韩文双语</option>
                  </select>
                </div>
              </div>

              <p className="vc-script-tip">
                人名、地名和品牌名可先加入
                <button className="text-[#00D4DA] hover:underline"
                  onClick={() => { setTranscriptTool('translation'); setShowGlossary(true) }}>个人词库</button>
              </p>
              {selectedClipIds.length > 1 && <p className="vc-script-tip">
                已选 {selectedClipIds.length} 段视频，可识别 {selectedSpeechClips.length} 段。
                {selectedSpeechClips.length < selectedClipIds.length && '自动跳过无声、停用和复合片段。'}
              </p>}
              {submitting ? <p className="vc-script-tip" role="status">正在检查本地模型并保存工程…</p> :
                speechTask && <p className="vc-script-tip [overflow-wrap:anywhere]" role="status">
                  {speechTask.status === 'queued' ? '等待识别' : '识别中 ' + Math.round(speechTask.progress) + '%'}
                  {speechTask.message && ' · ' + speechTask.message}
                </p>}

              {/* One-Click Silence Cleanup Box (Respects Ambient Protection & Selected Scope!) */}
              <div className="bg-[#1B1D22] border border-[#2A2D35] rounded-md p-2 space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-zinc-300">停顿留白 {silencePad.toFixed(2)}s</span>
                  <span className="text-amber-400 font-mono">
                    {silenceCount} 处{silenceSavableSec > 0.1 ? ` · 约省 ${silenceSavableSec.toFixed(1)}s` : ''}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <select
                    value={silenceScope}
                    onChange={(e) => setSilenceScope(e.target.value as 'all_speech' | 'selected_asset')}
                    className="bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 text-[10px] text-zinc-300"
                    title="自动跳过标记了「护原声」的风景和空镜片段" aria-label="停顿清理范围"
                  >
                    <option value="all_speech">全部未保护口播</option>
                    <option value="selected_asset">仅所选素材</option>
                  </select>
                  <button
                    disabled={!silenceCount || (silenceScope==='selected_asset' && !selectedAsset)}
                    title={silenceScope==='selected_asset' && !selectedAsset ? '请先在时间线选择片段' : '剪除检测到的停顿，保留两端留白'}
                    onClick={() => {
                      if (silenceScope==='selected_asset' && !selectedAsset) return
                      removeAllSilences(silencePad, silenceScope === 'selected_asset' ? selectedAsset : null)
                    }}
                    className="vc-script-action flex-1"
                  >
                    <Scissors className="w-3 h-3" />
                    <span>清理停顿</span>
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="range"
                    min={0}
                    max={0.35}
                    step={0.05}
                    value={silencePad}
                    aria-label="停顿留白秒数"
                    onChange={(e) => setSilencePad(parseFloat(e.target.value))}
                    className="flex-1"
                  />
                  <button
                    onClick={restoreAllDisabledClips}
                    className="text-[10px] text-zinc-400 hover:text-zinc-200 flex items-center gap-0.5 shrink-0"
                  >
                    <RotateCcw className="w-2.5 h-2.5" />
                    <span>恢复已删</span>
                  </button>
                </div>
                <div className="flex items-center justify-between gap-2 text-[10px] text-zinc-400 pt-0.5 border-t border-[#242731]">
                  <span>停顿 ≥ {minSilence.toFixed(2)}s</span>
                  <input
                    type="range"
                    min={0.3}
                    max={2.0}
                    step={0.05}
                    value={minSilence}
                    aria-label="停顿检测阈值秒数"
                    onChange={e => useTranscription.setState({ minSilence: e.target.valueAsNumber })}
                    className="w-24"
                  />
                  <button
                    onClick={() => handleExportSrtOnly()}
                    className="text-[#00D4DA] hover:underline shrink-0"
                    title="不渲染视频，直接单独导出 .srt 字幕文件"
                  >
                    仅导SRT
                  </button>
                </div>
              </div>

              </div>
              <div hidden={transcriptTool!=='translation'} className="space-y-2">
              <div className="flex items-center gap-1.5">
                <select
                  value={translateLang}
                  onChange={(e) => setTranslateLang(e.target.value as 'en' | 'zh-CN' | 'ja' | 'ko')}
                  className="bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1 text-[11px] text-zinc-200 outline-none"
                >
                  <option value="en">双语 → 英文</option>
                  <option value="ja">双语 → 日文</option>
                  <option value="ko">双语 → 韩文</option>
                  <option value="zh-CN">双语 → 中文</option>
                </select>
                <button
                  onClick={handleTranslateBilingual}
                  className="vc-script-action flex-1"
                  title="使用本地离线模型翻译，绝不上传字幕到云端"
                >
                  <Languages className="w-3 h-3" />
                  <span>离线翻译</span>
                </button>
                <button
                  onClick={() => setShowGlossary((v) => !v)}
                  className={`py-1 px-2 rounded border text-[11px] flex items-center gap-1 ${
                    showGlossary
                      ? 'bg-[#00D4DA]/20 border-[#00D4DA] text-[#00D4DA]'
                      : 'bg-[#1E2028] hover:bg-[#282B36] border-[#2E323E] text-zinc-200'
                  }`}
                  title="个人专有词库、错词自动校正与智能断句"
                >
                  <BookOpen className="w-3 h-3" />
                  <span>词库</span>
                </button>
              </div>

              {showGlossary && (
                <div className="bg-[#121318] border border-[#00D4DA]/40 rounded-lg p-2 space-y-2 text-[10px]">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-[#00D4DA]">个人词库</span>
                    <button onClick={() => setShowGlossary(false)} className="text-zinc-400 hover:text-zinc-200">收起</button>
                  </div>
                  <p className="vc-script-tip">用顿号分隔人名、地名或品牌名。保存后，识别时会参考这些词，并自动替换下方的常错词。</p>
                  <input
                    aria-label="人名、地名和品牌名"
                    value={glossaryTermsInput}
                    onChange={(e) => setGlossaryTermsInput(e.target.value)}
                    placeholder="例如 林晓、深圳湾、大疆"
                    className="w-full bg-[#1A1C24] border border-[#2E323E] rounded px-2 py-1 text-[11px] text-zinc-100 outline-none focus:border-[#00D4DA]"
                  />
                  <div className="grid grid-cols-2 gap-1">
                    <input
                      value={glossaryWrong}
                      onChange={(e) => setGlossaryWrong(e.target.value)}
                      placeholder="常错词（如：大江）"
                      className="bg-[#1A1C24] border border-[#2E323E] rounded px-1.5 py-1 text-[11px] text-zinc-200"
                    />
                    <input
                      value={glossaryRight}
                      onChange={(e) => setGlossaryRight(e.target.value)}
                      placeholder="正确词（如：大疆）"
                      className="bg-[#1A1C24] border border-[#2E323E] rounded px-1.5 py-1 text-[11px] text-zinc-200"
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-1">
                    <button onClick={handleSaveGlossary} className="py-1 rounded bg-[#00D4DA] text-[#090B0E] font-semibold">
                      保存词库
                    </button>
                    <button onClick={() => applyGlossaryReplacements()} className="py-1 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-200">
                      词库纠错
                    </button>
                    <button
                      onClick={() => smartResegmentSubtitles(undefined, punctuationMode)}
                      title="按当前画幅自动断句（竖屏13字 / 横屏18字）并应用标点风格"
                      className="py-1 rounded bg-violet-500/20 border border-violet-500/40 text-violet-200"
                    >
                      智能断句
                    </button>
                  </div>
                  <button
                    onClick={() => removeFillerWords()}
                    className="w-full py-1 rounded bg-[#1E222D] hover:bg-[#292F3F] text-zinc-300"
                  >
                    一键清理字幕文字里的口头禅（仅改字，不删画面）
                  </button>
                  {(userPresets?.glossary_replacements?.length || 0) > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1 border-t border-[#242834]">
                      {userPresets!.glossary_replacements.map((r, ri) => (
                        <span key={ri} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#1B1E28] text-[9px] text-zinc-300">
                          <span>{r.wrong}→{r.right}</span>
                          <button
                            onClick={async () => {
                              const nextReps = userPresets!.glossary_replacements.filter((_, idx) => idx !== ri)
                              await api.updateGlossary(userPresets!.glossary_terms, nextReps)
                              await refreshPresets()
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
              )}

              </div>
              <div hidden={transcriptTool!=='review'} className="space-y-2">
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  onClick={handleDetectNg}
                  disabled={ngLoading}
                  className="vc-script-action"
                  title="自动识别重录废片、开头卡壳与重复台词并一键删除"
                >
                  <Wand2 className="w-3 h-3" />
                  <span>{ngLoading ? '分析中…' : '检查重录'}</span>
                </button>
                <button
                  onClick={handleGenerateChapters}
                  disabled={chaptersLoading}
                  className="vc-script-action"
                  title="一键生成 B站 / YouTube 时间戳章节目录、标题灵感与时间轴标记"
                >
                  <ListOrdered className="w-3 h-3" />
                  <span>{chaptersLoading ? '生成中...' : 'AI 章节目录'}</span>
                </button>
              </div>

              {/* NG Retake Review Drawer */}
              {ngList !== null && (
                <div className="bg-[#121318] border border-rose-500/40 rounded-lg p-2 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-rose-300">
                      规则/相似度重录候选 ({ngList.length}) · 请先试听确认
                    </span>
                    <button onClick={() => setNgList(null)} className="text-[10px] text-zinc-400 hover:text-zinc-200">
                      关闭
                    </button>
                  </div>
                  {ngList.length === 0 ? (
                    <div className="text-[11px] text-zinc-400 py-1">
                      未发现明显重录或纯口癖 NG 片段。
                    </div>
                  ) : (
                    <>
                      <div className="max-h-40 overflow-y-auto space-y-1.5 pr-0.5">
                        {ngList.map((item) => {
                          const candTl = sourceTimeToTimeline(project.clips, item.asset_id, item.source_start)
                          return (
                            <div
                              key={item.sub_id}
                              className="p-1.5 rounded bg-[#1A1C24] border border-[#2B2F3A] space-y-0.5"
                            >
                              <div className="flex items-center justify-between gap-1">
                                <label className="flex items-center gap-1.5 text-[10px] text-rose-300 font-medium cursor-pointer min-w-0">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(ngSelected[item.sub_id])}
                                    onChange={(e) =>
                                      setNgSelected((prev) => ({ ...prev, [item.sub_id]: e.target.checked }))
                                    }
                                    className="accent-rose-400 shrink-0"
                                  />
                                  <span className="truncate">{item.reason}</span>
                                </label>
                                <div className="flex items-center gap-1 shrink-0">
                                  {candTl !== null && (
                                    <button
                                      onClick={() => {
                                        setPlayhead(candTl)
                                        setIsPlaying(true)
                                      }}
                                      className="px-1 py-0.5 rounded bg-[#00D4DA]/20 text-[#00D4DA] text-[9px] flex items-center gap-0.5 hover:bg-[#00D4DA]/30"
                                      title="跳转到该处试听"
                                    >
                                      <Play className="w-2.5 h-2.5 fill-current" />
                                      <span>试听</span>
                                    </button>
                                  )}
                                  <span className="text-[9px] font-mono text-zinc-400">
                                    -{item.saved_sec.toFixed(1)}s
                                  </span>
                                </div>
                              </div>
                              <div className="text-[11px] text-zinc-200 line-through decoration-rose-400/70">
                                {item.text}
                              </div>
                              {item.kind === 'filler' && item.cleaned_text ? (
                                <div className="flex items-center justify-between gap-1 pt-0.5">
                                  <span className="text-[10px] text-cyan-300 truncate">
                                    清字预览：{item.cleaned_text}
                                  </span>
                                  <button
                                    onClick={() => {
                                      updateSubtitleText(item.sub_id, item.cleaned_text!)
                                      setNgList((prev) => (prev ? prev.filter((x) => x.sub_id !== item.sub_id) : null))
                                      showToast('已仅清理该句口头禅文字（画面保留不动）', 'success')
                                    }}
                                    className="px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-200 text-[9px] shrink-0"
                                  >
                                    仅清口头禅字
                                  </button>
                                </div>
                              ) : (
                                item.matched_text && (
                                  <div className="text-[10px] text-emerald-300/90 truncate">
                                    ✓ 保留：{item.matched_text}
                                  </div>
                                )
                              )}
                            </div>
                          )
                        })}
                      </div>
                      <button
                        onClick={handleApplyDeleteNg}
                        className="w-full py-1.5 rounded bg-rose-500 hover:bg-rose-400 text-white font-semibold text-[11px] transition"
                      >
                        一键删选中的 NG 废片（支持 Ctrl+Z）
                      </button>
                    </>
                  )}
                </div>
              )}

              {/* Auto Bilibili / YouTube Chapters Drawer */}
              {chaptersRes && (
                <div className="bg-[#121318] border border-[#00D4DA]/45 rounded-lg p-2 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-[#00D4DA]">
                      B站 / YouTube 章节目录 ({chaptersRes.chapters.length})
                    </span>
                    <button onClick={() => setChaptersRes(null)} className="text-[10px] text-zinc-400 hover:text-zinc-200">
                      关闭
                    </button>
                  </div>

                  <div className="max-h-36 overflow-y-auto space-y-1">
                    {chaptersRes.chapters.map((ch, idx) => (
                      <button
                        key={idx}
                        onClick={() => setPlayhead(ch.time)}
                        className="w-full text-left px-1.5 py-1 rounded bg-[#1A1C24] hover:bg-[#232734] flex items-center gap-1.5 text-[11px]"
                      >
                        <span className="font-mono text-[10px] text-[#00D4DA] shrink-0">{ch.timecode}</span>
                        <span className="text-zinc-100 truncate">{ch.title}</span>
                      </button>
                    ))}
                  </div>

                  <div className="grid grid-cols-3 gap-1">
                    <button
                      onClick={() => handleCopyText(chaptersRes.bilibili_text, '章节目录')}
                      className="py-1 rounded bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] font-semibold text-[10px] flex items-center justify-center gap-0.5"
                    >
                      {copiedChapter ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                      <span>复制目录</span>
                    </button>
                    <button
                      onClick={() => applyChaptersAsMarkers(chaptersRes.chapters)}
                      className="py-1 rounded bg-[#1E222E] hover:bg-[#2A2F3F] border border-[#32384A] text-zinc-200 text-[10px] flex items-center justify-center gap-0.5"
                    >
                      <BookmarkPlus className="w-3 h-3 text-[#00D4DA]" />
                      <span>写标记点</span>
                    </button>
                    <button
                      onClick={() => applyChaptersAsOverlays(chaptersRes.chapters)}
                      className="py-1 rounded bg-[#1E222E] hover:bg-[#2A2F3F] border border-[#32384A] text-zinc-200 text-[10px]"
                    >
                      加章节字
                    </button>
                  </div>

                  {chaptersRes.title_suggestions.length > 0 && (
                    <div className="space-y-1 pt-1 border-t border-[#242834]">
                      <div className="text-[10px] text-zinc-400">爆款标题灵感（点击复制）</div>
                      {chaptersRes.title_suggestions.slice(0, 2).map((t, i) => (
                        <button
                          key={i}
                          onClick={() => handleCopyText(t, '标题')}
                          className="w-full text-left text-[10px] text-amber-200/90 hover:text-amber-100 bg-[#191B22] rounded px-1.5 py-1 truncate"
                          title={t}
                        >
                          ✦ {t}
                        </button>
                      ))}
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {chaptersRes.tags.map((tg) => (
                          <span key={tg} className="text-[9px] px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300">
                            #{tg}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              </div>
              {project.subtitles.length>0 && <>
              {hasText && <p className="vc-script-tip">编辑文字只改字幕。{project.subtitles.some(s=>s.asset_id) && '「剪除音画」会同步剪掉主轨片段，可按 Ctrl+Z 撤销。'}</p>}
              {speakerReview.panel}
              <div className="flex gap-1.5">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-2" />
                  <input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜索台词" aria-label="搜索台词"
                    className="w-full bg-[#121316] border border-[#2A2D35] focus:border-[#00D4DA] rounded-md pl-8 pr-2 py-1.5 text-xs text-zinc-200 outline-none"
                  />
                </div>
                <button
                  onClick={() => setShowReplace((v) => !v)}
                  className={`px-2 rounded-md border text-[11px] flex items-center gap-1 transition ${
                    showReplace
                      ? 'bg-[#00D4DA]/15 border-[#00D4DA] text-[#00D4DA]'
                      : 'bg-[#1C1E24] border-[#2A2D35] text-zinc-300 hover:text-white'
                  }`}
                  title="批量查找替换错别字"
                >
                  <Replace className="w-3.5 h-3.5" />
                  <span>替换</span>
                </button>
              </div>

              {showReplace && (
                <div className="bg-[#121316] border border-[#2C303A] rounded-md p-2 space-y-1.5">
                  <div className="grid grid-cols-2 gap-1.5">
                    <input
                      value={findTxt}
                      onChange={(e) => setFindTxt(e.target.value)}
                      placeholder="查找（如：大江）"
                      className="bg-[#1A1C22] border border-[#2E323C] rounded px-2 py-1 text-[11px] text-zinc-200 outline-none focus:border-[#00D4DA]"
                    />
                    <input
                      value={replaceTxt}
                      onChange={(e) => setReplaceTxt(e.target.value)}
                      placeholder="替换为（如：大疆）"
                      className="bg-[#1A1C22] border border-[#2E323C] rounded px-2 py-1 text-[11px] text-zinc-200 outline-none focus:border-[#00D4DA]"
                    />
                  </div>
                  <button
                    onClick={() => batchReplaceSubtitles(findTxt, replaceTxt)}
                    className="w-full py-1 rounded bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] font-semibold text-[11px]"
                  >
                    全部替换（Ctrl+Z 撤销）
                  </button>
                </div>
              )}
              </>}
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
              {filteredSubtitles.length === 0 ? (
                <div className="text-center py-10 text-xs text-zinc-500 space-y-1 px-4">
                  <p>{project.subtitles.length ? '没有匹配的台词，请检查筛选条件。' : '暂无转写文稿'}</p>
                  {!project.subtitles.length && <p className="text-[11px]">
                    在「转写与停顿」中识别台词。环境嘈杂时，可先在人声页分离人声。
                  </p>}
                </div>
              ) : (
                filteredSubtitles.map((sub) => {
                  const duration = editDurations.get(sub.id) ?? 0
                  const action = duration ? sub.deleted ? '恢复音画' : '剪除音画' : sub.deleted ? '恢复字幕' : '隐藏字幕'
                  const tlTime = sub.timeline_start ?? sourceTimeToTimeline(project.clips, sub.asset_id, sub.source_start)
                  const tlEnd = sub.timeline_end ?? sourceTimeToTimeline(project.clips, sub.asset_id, sub.source_end)
                  const isActiveNow =
                    !sub.deleted &&
                    tlTime !== null &&
                    playhead >= tlTime - 0.05 &&
                    playhead <= (tlEnd !== null ? tlEnd + 0.05 : tlTime + Math.max(0.2, sub.source_end - sub.source_start))
                  return (
                    <div
                      key={sub.id}
                      className={`rounded-md p-2 border transition ${
                        sub.deleted
                          ? 'bg-[#131417] border-[#23252C] opacity-50'
                          : isActiveNow
                            ? 'bg-[#00D4DA]/10 border-[#00D4DA]/75 shadow-sm shadow-cyan-500/10'
                            : sub.is_silence
                              ? 'bg-amber-500/5 border-amber-500/25 hover:border-amber-500/50'
                              : 'bg-[#1C1E24] border-[#2A2D35] hover:border-[#3A404D]'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1 mb-1">
                        <button
                          onClick={() => {
                            if (tlTime !== null) setPlayhead(tlTime)
                          }}
                          disabled={tlTime===null}
                          className="text-[10px] font-mono text-[#00D4DA] hover:underline"
                          title="点击跳转到该句画面"
                        >
                          {formatTimecode(tlTime ?? sub.source_start)} → {formatTimecode(tlEnd ?? sub.source_end)}
                        </button>

                        <div className="flex items-center gap-1">
                          {!sub.is_silence && !sub.deleted && (
                            <button
                              onClick={() => mergeSubtitleWithNext(sub.id)}
                              className="px-1.5 py-0.5 rounded bg-[#232632] hover:bg-[#2E3342] text-zinc-300 text-[10px] flex items-center gap-0.5 transition"
                              title="与下一句字幕合并（保留完整时间范围）"
                            >
                              <Merge className="w-2.5 h-2.5" />
                              <span>合并</span>
                            </button>
                          )}
                          <button
                            title={duration ? '同步处理主轨中对应的音画 · Ctrl+Z 撤销' : '仅影响该条字幕'}
                            aria-label={action}
                            onClick={() => toggleSubtitleDeleted(sub.id)}
                            className={`px-1.5 py-0.5 rounded text-[10px] font-medium transition ${
                              sub.deleted
                                ? 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                                : 'bg-red-500/15 text-red-300 hover:bg-red-500/25'
                            }`}
                          >
                            {action}{duration>0 && ' ≈'+duration.toFixed(1)+'s'}
                          </button>
                        </div>
                      </div>

                      {speakerReview.badge(sub)}
                      {sub.is_silence ? (
                        <div className={`text-[11px] text-amber-300/90 ${sub.deleted ? 'line-through' : ''}`}>
                          {sub.text}
                        </div>
                      ) : (
                        <>
                          <textarea
                            rows={Math.max(1, Math.ceil(sub.text.length / 18))}
                            value={sub.text}
                            onChange={(e) => updateSubtitleText(sub.id, e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                e.preventDefault()
                                const pos = e.currentTarget.selectionStart ?? 0
                                splitSubtitleAtCursor(sub.id, pos)
                              }
                            }}
                            title="按 Enter 可在光标处将本句拆分为两条字幕（Shift+Enter 换行）"
                            className={`w-full bg-transparent text-xs text-zinc-100 outline-none resize-none leading-relaxed ${
                              sub.deleted ? 'line-through text-zinc-500' : ''
                            }`}
                          />
                          {sub.words && sub.words.length > 0 && !sub.deleted && (
                            <div
                              className="flex flex-wrap gap-1 pt-1 mt-1 border-t border-[#262933]"
                              title="左键点词定位画面 · 右键或 Alt+点击剪除/恢复该词对应的视频切片"
                            >
                              {sub.words.map((w, wi) => {
                                const wTl = sourceTimeToTimeline(project.clips, sub.asset_id, w.start)
                                const wTlEnd = sourceTimeToTimeline(project.clips, sub.asset_id, w.end)
                                const wActive =
                                  !w.deleted &&
                                  wTl !== null &&
                                  playhead >= wTl - 0.03 &&
                                  playhead <= (wTlEnd ?? wTl + Math.max(0.08, w.end - w.start))
                                return (
                                  <button
                                    key={`${sub.id}_w_${wi}`}
                                    onClick={(e) => {
                                      if (e.altKey) {
                                        e.preventDefault()
                                        toggleTranscriptWordDeleted(sub.id, wi)
                                      } else if (wTl !== null) {
                                        setPlayhead(wTl)
                                      }
                                    }}
                                    onContextMenu={(e) => {
                                      e.preventDefault()
                                      toggleTranscriptWordDeleted(sub.id, wi)
                                    }}
                                    className={`px-1 py-0.2 rounded text-[10px] leading-tight transition ${
                                      w.deleted
                                        ? 'bg-rose-500/15 text-rose-400/75 line-through'
                                        : wActive
                                          ? 'bg-[#00D4DA] text-[#090B0E] font-semibold'
                                          : isPlaying && isActiveNow
                                            ? 'bg-[#232734] text-zinc-200 hover:bg-[#2F3546]'
                                            : 'bg-[#14161C] text-zinc-300 hover:bg-[#252A36] hover:text-[#00D4DA]'
                                    }`}
                                  >
                                    {w.word}
                                  </button>
                                )
                              })}
                            </div>
                          )}
                          {sub.secondary_text && (
                            <input
                              value={sub.secondary_text}
                              onChange={(e) => updateSubtitleSecondaryText(sub.id, e.target.value)}
                              className="w-full bg-transparent text-[11px] text-violet-300/90 outline-none border-t border-[#262932] pt-1 mt-0.5"
                            />
                          )}
                        </>
                      )}
                    </div>
                  )
                })
              )}
            </div>
          </div>
        )}

        {/* === TAB 3: VOCAL & BACKGROUND SEPARATION === */}
        {leftTab === 'audio' && (
          <div className="h-full overflow-y-auto">
            <React.Suspense fallback={<p className="p-2">加载声音工具…</p>}>
              <SoundTools key={project.id + '/' + project.active_sequence_id} project={project} />
            </React.Suspense>
            <div className="px-3 py-2.5 border-b border-[#24272E] space-y-2.5">
              <div className="text-xs font-semibold text-zinc-100">
                AI 人声 / 背景音分离 ({systemInfo?.gpu_name || (systemInfo?.cuda_available ? 'CUDA GPU' : '本地推理')})
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  onClick={() => setSepQuality('fast')}
                  className={`p-2 rounded-md border text-left transition ${
                    sepQuality === 'fast'
                      ? 'bg-[#00D4DA]/15 border-[#00D4DA] text-zinc-100'
                      : 'bg-[#1C1E24] border-[#2A2D35] text-zinc-400'
                  }`}
                >
                  <div className="text-[11px] font-semibold">极速 Demucs</div>
                  <div className="text-[10px] opacity-75">日常长 Vlog 首选</div>
                </button>
                <button
                  onClick={() => setSepQuality('high')}
                  className={`p-2 rounded-md border text-left transition ${
                    sepQuality === 'high'
                      ? 'bg-[#00D4DA]/15 border-[#00D4DA] text-zinc-100'
                      : 'bg-[#1C1E24] border-[#2A2D35] text-zinc-400'
                  }`}
                >
                  <div className="text-[11px] font-semibold">高保真 RoFormer</div>
                  <div className="text-[10px] opacity-75">人声隔离天花板</div>
                </button>
              </div>

              <button
                onClick={() => handleRunSeparation()}
                className="w-full py-1.5 rounded-md bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] font-semibold text-xs flex items-center justify-center gap-1.5 transition"
              >
                <AudioWaveform className="w-3.5 h-3.5" />
                <span>一键分离全部素材人声与背景</span>
              </button>

              {/* Global Quick Audio Presets */}
              <div className="pt-1 border-t border-[#24272E]">
                <div className="text-[11px] text-zinc-400 mb-1.5">一键全局应用音轨保留策略：</div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    onClick={() =>
                      applyAudioModeToAll({ mode: 'vocals_only', vocals_volume: 1.0, background_volume: 0.0 })
                    }
                    className="px-2 py-1.5 rounded bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/30 text-cyan-300 text-[11px] font-medium"
                  >
                    仅保留人声
                  </button>
                  <button
                    onClick={() =>
                      applyAudioModeToAll({ mode: 'background_only', vocals_volume: 0.0, background_volume: 1.0 })
                    }
                    className="px-2 py-1.5 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-300 text-[11px] font-medium"
                  >
                    仅保留背景音
                  </button>
                  <button
                    onClick={() =>
                      applyAudioModeToAll({ mode: 'custom', vocals_volume: 1.0, background_volume: 0.2 })
                    }
                    className="px-2 py-1.5 rounded bg-[#1E2025] hover:bg-[#282B33] border border-[#2E323C] text-zinc-200 text-[11px]"
                  >
                    人声100% + 背景20%
                  </button>
                  <button
                    onClick={() =>
                      applyAudioModeToAll({ mode: 'original', vocals_volume: 1.0, background_volume: 1.0 })
                    }
                    className="px-2 py-1.5 rounded bg-[#1E2025] hover:bg-[#282B33] border border-[#2E323C] text-zinc-300 text-[11px]"
                  >
                    恢复全部原声
                  </button>
                </div>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2.5 space-y-2">
              {project.assets.map((a) => (
                <div
                  key={a.id}
                  className="bg-[#1C1E24] border border-[#2A2D35] rounded-lg p-2.5 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="text-xs text-zinc-200 truncate">{a.name}</div>
                    <div className="text-[10px] text-zinc-500 mt-0.5">
                      {!a.has_audio || a.media_type === 'image'
                        ? '静态图片或无音轨素材，无需分离'
                        : a.separation_status === 'done'
                          ? `已分离 (${a.separation_model || 'CUDA'}) · 选中任意片段可单独调节`
                          : '尚未分离，分离后可逐段开关人声/环境音'}
                    </div>
                  </div>
                  {a.has_audio && a.media_type !== 'image' ? (
                    <button
                      onClick={() => handleRunSeparation([a.id])}
                      className="px-2 py-1 rounded bg-[#262A34] hover:bg-[#313643] text-[11px] text-[#00D4DA] shrink-0"
                    >
                      {a.separation_status === 'done' ? '重新分离' : '分离'}
                    </button>
                  ) : (
                    <span className="text-[10px] text-zinc-600 shrink-0">无音轨</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* === TAB 4: LUT COLOR LIBRARY === */}
        {leftTab === 'lut' && (
          <div className="flex flex-col h-full min-h-0">
            <div className="px-3 py-2.5 border-b border-[#24272E] space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-100">LUT 色彩还原库 (.cube)</span>
                <button
                  onClick={() => refreshLuts()}
                  className="p-1 rounded hover:bg-[#262930] text-zinc-400 hover:text-white"
                  title={`重新扫描 ${systemInfo?.luts_dir || '本地 LUT'} 目录`}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              </div>

              <button
                onClick={() => (nativeApp ? handleNativePickLuts() : lutInputRef.current?.click())}
                className="w-full py-1.5 rounded-md bg-[#1E2025] hover:bg-[#272B33] border border-dashed border-[#383D4A] hover:border-[#00D4DA] text-xs text-zinc-200 flex items-center justify-center gap-1.5 transition"
              >
                <input
                  ref={lutInputRef}
                  type="file"
                  accept=".cube"
                  multiple
                  className="hidden"
                  onChange={(e) => handleUploadLut(e.target.files)}
                />
                <Upload className="w-3.5 h-3.5 text-[#00D4DA]" />
                <span>导入官方 .cube LUT（支持大疆/苹果官方）</span>
              </button>

              {/* Device Auto-Bind Rules */}
              <div className="bg-[#1B1D22] border border-[#2A2D35] rounded-md p-2 space-y-1.5">
                <div className="text-[11px] font-medium text-zinc-300">导入自动匹配规则</div>
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-cyan-300 shrink-0">Action 5 Pro</span>
                  <select
                    value={project.device_lut_rules.dji_action5_log || ''}
                    onChange={(e) => updateDeviceLutRule('dji_action5_log', e.target.value || null)}
                    className="flex-1 min-w-0 bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 text-[11px] text-zinc-200 outline-none"
                  >
                    <option value="">不自动套用</option>
                    {luts.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-violet-300 shrink-0">手机 Log</span>
                  <select
                    value={project.device_lut_rules.phone_log || ''}
                    onChange={(e) => updateDeviceLutRule('phone_log', e.target.value || null)}
                    className="flex-1 min-w-0 bg-[#121316] border border-[#2E323C] rounded px-1.5 py-0.5 text-[11px] text-zinc-200 outline-none"
                  >
                    <option value="">不自动套用</option>
                    {luts.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2.5 space-y-1.5">
              <div className="text-[10px] text-zinc-500 px-0.5">
                点击下方 LUT 即可实时预览并应用到当前选中片段（WebGL 零延迟）
              </div>
              {luts.map((lut) => {
                const selectedClip = project.clips.find((c) => c.id === selectedClipId)
                const isApplied = selectedClip?.color.lut_id === lut.id && selectedClip?.color.lut_enabled
                return (
                  <div
                    key={lut.id}
                    onClick={() => {
                      if (!selectedClipId) {
                        showToast('请先在下方时间轴选中一个视频片段', 'info')
                        return
                      }
                      updateClipColor(selectedClipId, { lut_id: lut.id, lut_enabled: true })
                    }}
                    className={`w-full text-left p-2.5 rounded-lg border transition flex items-center justify-between gap-2 cursor-pointer ${
                      isApplied
                        ? 'bg-[#00D4DA]/15 border-[#00D4DA] text-white'
                        : 'bg-[#1C1E24] border-[#2A2D35] hover:border-[#3D4250] text-zinc-200'
                    }`}
                  >
                    <div className="min-w-0 pr-1">
                      <div className="text-xs font-medium truncate">{lut.name}</div>
                      <div className="text-[10px] text-zinc-500 mt-0.5">
                        {lut.lut_size}³ 3D LUT · {lut.is_builtin ? '内置起步预设' : '用户自定义'}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {isApplied && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#00D4DA] text-[#090B0E] font-semibold">
                          使用中
                        </span>
                      )}
                      {!lut.is_builtin && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            if (window.confirm(`确定删除自定义 LUT「${lut.name}」吗？`)) {
                              deleteLut(lut.id)
                            }
                          }}
                          className="p-1 rounded hover:bg-red-500/20 text-zinc-500 hover:text-red-400"
                          title="删除此自定义 .cube LUT"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* === TAB 5: INDEPENDENT SUBTITLE TRACKS + STYLES + VLOG TITLE / LOCATION OVERLAYS === */}
        {leftTab === 'subtitle' && (() => {
          const subTrackCount = getSubtitleTrackCount(project)
          const safeTargetTrack = Math.min(targetSubTrack, subTrackCount - 1)
          return (
          <div className="flex flex-col h-full min-h-0">
            {/* Hidden local .srt importer */}
            <input
              ref={srtInputRef}
              type="file"
              accept=".srt,.vtt"
              className="hidden"
              onChange={async (e) => {
                const file = e.target.files?.[0]
                if (!file) return
                e.target.value = ''
                try {
                  const text = await readCaptionFile(file)
                  const current = useEditorStore.getState().project
                  if (current?.id !== project.id || current.active_sequence_id !== project.active_sequence_id)
                    return showToast('时间线已切换，请重新选择字幕文件', 'info')
                  importSrtToTrack(text, safeTargetTrack, secondLineTranslation)
                } catch (error) { showToast('读取字幕失败，'+String(error),'error') }
              }}
            />

            <div className="vc-sub-tabs">
              <button
                onClick={() => setSubTab('tracks')}
                className={`py-1.5 rounded text-[11px] font-medium transition ${
                  subTab === 'tracks'
                    ? 'bg-[#252830] text-[#5ce5cb]'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                字幕轨
              </button>
              <button
                onClick={() => setSubTab('match')}
                className={`py-1.5 rounded text-[11px] font-medium transition ${
                  subTab === 'match'
                    ? 'bg-[#252830] text-[#00D4DA]'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                文稿匹配
              </button>
              <button
                onClick={() => setSubTab('style')}
                className={`py-1.5 rounded text-[11px] font-medium transition ${
                  subTab === 'style'
                    ? 'bg-[#252830] text-[#00D4DA]'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                样式
              </button>
              <button
                onClick={() => setSubTab('overlay')}
                className={`py-1.5 rounded text-[11px] font-medium flex items-center justify-center gap-0.5 transition ${
                  subTab === 'overlay'
                    ? 'bg-[#252830] text-[#5ce5cb]'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <MapPin className="w-3 h-3" />
                <span>标题</span>
              </button>
              <button onClick={() => setSubTab('lyrics')}
                className={`py-1.5 rounded text-[11px] font-medium ${subTab === 'lyrics' ? 'bg-[#252830] text-[#00D4DA]' : 'text-zinc-400 hover:text-zinc-200'}`}>
                歌词
              </button>
              <button onClick={() => setSubTab('review')}
                className={`py-1.5 rounded text-[11px] font-medium ${subTab === 'review' ? 'bg-[#252830] text-[#00D4DA]' : 'text-zinc-400 hover:text-zinc-200'}`}>
                字幕质检
              </button>
            </div>

            <div className={subTab === 'lyrics' ? 'flex-1 min-h-0 flex flex-col' : 'hidden'}>
              <React.Suspense fallback={<p className="p-2">加载歌词…</p>}>
                <LyricsPanel key={project.id + '/' + project.active_sequence_id} project={project} mapped={mappedSubsAll} />
              </React.Suspense>
            </div>
            {subTab === 'lyrics' ? null : subTab === 'match' ? (
              <React.Suspense fallback={<p className="p-2">加载文稿匹配…</p>}>
                <ScriptMatchPanel
                  key={project.id + '/' + project.active_sequence_id}
                  project={project}
                  mapped={mappedSubsAll}
                />
              </React.Suspense>
            ) : subTab === 'review' ? (
              <React.Suspense fallback={<p className="p-2">加载字幕质检…</p>}><SubtitleReview
                key={project.id + '/' + project.active_sequence_id}
                subs={mappedSubsAll}
                portrait={aspectNumber(project.aspect_ratio)<1}
                onJump={sub => {
                  setIsPlaying(false)
                  selectSubtitle(sub.id)
                  setPlayhead(sub.start)
                }}
              /></React.Suspense>
            ) : subTab === 'tracks' ? (
              <div className="flex-1 flex flex-col min-h-0">
                {/* Jianying-style Smart Subtitle Quick Entry */}
                <div className="px-2.5 py-2 border-b border-[#24272E] bg-[#14171D] space-y-1.5">
                  <div className="flex items-center justify-between gap-1 text-[10px]">
                    <span className="font-semibold text-[#00D4DA] flex items-center gap-1">
                      <Sparkles className="w-3 h-3 shrink-0" />
                      <span>智能识别字幕</span>
                    </span>
                    <button
                      onClick={() => { setLeftTab('transcript'); setTranscriptTool('speech') }}
                      className="text-zinc-400 hover:text-zinc-200"
                    >
                      识别设置 →
                    </button>
                  </div>
                  <div className="flex items-stretch gap-1.5">
                    <button
                      disabled={submitting || !timelineSpeechClips.length}
                      onClick={() => void transcribeTimeline()}
                      title="一键识别当前时间线全部有声片段并按画幅自动断句"
                      className="flex-1 py-1.5 rounded bg-[#00D4DA] hover:bg-[#22E5EA] disabled:opacity-45 text-[#090B0E] font-semibold text-[11px]"
                    >
                      {speechTask
                        ? `识别中 ${Math.round(speechTask.progress)}%`
                        : '一键识别当前时间线'}
                    </button>
                    <button
                      onClick={() => setSubTab('match')}
                      className="px-2 py-1.5 rounded bg-[#21242D] hover:bg-[#2B2F3C] border border-[#303542] text-zinc-200 text-[10px] shrink-0"
                    >
                      文稿匹配
                    </button>
                  </div>
                </div>
                {/* Direct Add to Independent Subtitle Track Box */}
                <div className="p-2.5 border-b border-[#24272E] space-y-2 bg-[#16181D]">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-zinc-100">添加独立字幕</span>
                    <span className="font-mono text-[10px] text-zinc-400">位置 {formatTimecode(playhead)}</span>
                  </div>
                  <textarea
                    rows={2}
                    value={newSubText}
                    onChange={(e) => setNewSubText(e.target.value)}
                    placeholder="输入字幕文字（留空也可直接插入后编辑）..."
                    className="w-full bg-[#101115] border border-[#2E323C] focus:border-amber-400 rounded px-2 py-1.5 text-xs text-zinc-100 outline-none resize-none"
                  />
                  <div className="flex items-center gap-1.5">
                    <select
                      value={safeTargetTrack}
                      onChange={(e) => setTargetSubTrack(parseInt(e.target.value, 10))}
                      className="bg-[#101115] border border-[#2E323C] rounded px-1.5 py-1 text-[11px] text-amber-200 outline-none"
                      title="选择要添加到的独立字幕轨"
                    >
                      {Array.from({ length: subTrackCount }, (_, i) => (
                        <option key={i} value={i}>
                          T{i + 1} 字幕轨
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={() => {
                        addStandaloneSubtitle(newSubText.trim() || '双击或右侧输入字幕内容', playhead, 3.0, safeTargetTrack)
                        setNewSubText('')
                      }}
                      className="vc-btn vc-sub-add"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>添加到轨道 (T)</span>
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      onClick={() => {
                        const nextIdx = addSubtitleTrack()
                        setTargetSubTrack(nextIdx)
                      }}
                      className="py-1 rounded bg-[#21242D] hover:bg-[#2B2F3C] border border-[#303542] text-amber-200 text-[10px] flex items-center justify-center gap-1"
                    >
                      <Plus className="w-3 h-3" />
                      <span>新建字幕轨 T{subTrackCount + 1}</span>
                    </button>
                    <button
                      onClick={() => srtInputRef.current?.click()}
                      className="py-1 rounded bg-[#21242D] hover:bg-[#2B2F3C] border border-[#303542] text-zinc-200 text-[10px] flex items-center justify-center gap-1"
                    >
                      <Upload className="w-3 h-3 text-[#00D4DA]" />
                      <span>导入 SRT / VTT</span>
                    </button>
                  </div>
                  <label className="flex items-center gap-1.5 text-zinc-400 text-[11px]">
                    <input type="checkbox" checked={secondLineTranslation} onChange={e => setSecondLineTranslation(e.target.checked)}/>
                    导入时把第二行作为译文
                  </label>
                </div>

                {/* All Subtitles on Independent Tracks List */}
                <div className="flex-1 overflow-y-auto p-2.5 space-y-2">
                  {mappedSubsAll.length === 0 ? (
                    <div className="text-center py-8 text-[11px] text-zinc-500 space-y-1">
                      <div>当前独立字幕轨为空</div>
                      <div>点上方「添加到轨道」、按快捷键 T，或直接双击下方 T1 字幕轨空白处即可添加</div>
                    </div>
                  ) : (
                    mappedSubsAll.map((sub) => {
                      const raw = project.subtitles.find((s) => s.id === sub.id)
                      const isSel = selectedSubtitleId === sub.id
                      return (
                        <div
                          key={`${sub.id}_${sub.start}`}
                          onClick={() => {
                            selectSubtitle(sub.id)
                            setPlayhead(sub.start)
                          }}
                          className={`rounded-lg p-2 border space-y-1.5 cursor-pointer transition ${
                            isSel
                              ? 'bg-[#203b3b] border-[#5ce5cb]/70'
                              : 'bg-[#1C1E24] border-[#2A2D35] hover:border-[#3D4250]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1 text-[10px]">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-mono font-semibold">
                                T{(sub.track_index ?? 0) + 1}
                              </span>
                              <span className="font-mono text-zinc-400 truncate">
                                {formatTimecode(sub.start)} - {formatTimecode(sub.end)}
                              </span>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              <select
                                value={sub.track_index ?? 0}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) =>
                                  moveSubtitleOnTimeline(sub.id, sub.start, sub.end, parseInt(e.target.value, 10))
                                }
                                className="bg-[#121316] border border-[#2E323C] rounded px-1 py-0.5 text-[9px] text-zinc-300"
                                title="切换到其他独立字幕轨"
                              >
                                {Array.from({ length: subTrackCount }, (_, i) => (
                                  <option key={i} value={i}>
                                    T{i + 1}
                                  </option>
                                ))}
                              </select>
                              <button
                                onClick={(e) => {
                                  e.stopPropagation()
                                  duplicateSubtitle(sub.id)
                                }}
                                className="text-zinc-400 hover:text-amber-300"
                                title="复制字幕"
                              >
                                <Copy className="w-3 h-3" />
                              </button>
                              <button
                                onClick={(e) => {
                                  e.stopPropagation()
                                  deleteSubtitleOnly(sub.id)
                                }}
                                className="text-zinc-500 hover:text-red-400"
                                title="仅删除字幕"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </div>
                          </div>
                          {raw && (
                            <input
                              value={raw.text}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => updateSubtitleText(raw.id, e.target.value)}
                              className="w-full bg-[#121316] border border-[#2B2F3A] focus:border-amber-400 rounded px-2 py-1 text-xs text-zinc-100 outline-none"
                            />
                          )}
                          {isSel && raw && <React.Suspense fallback={null}><SubtitleKeywords key={raw.style_override?.highlight_terms?.join(',')} sub={raw} /></React.Suspense>}
                        </div>
                      )
                    })
                  )}
                </div>
              </div>
            ) : subTab === 'style' ? (() => {
              const isTrackScope = typeof activeStyleTrack === 'number'
              const trackOv = isTrackScope ? subtitleTrackStyle(project,activeStyleTrack) : undefined
              const effStyle: SubtitleStyle = isTrackScope
                ? resolveSubtitleStyle(project,activeStyleTrack)
                : project.subtitle_style
              const applyStylePatch = (patch: Partial<SubtitleStyle>) => {
                if (isTrackScope) {
                  updateSubtitleTrackStyle(activeStyleTrack, patch)
                } else {
                  updateSubtitleStyle(patch)
                }
              }
              const fontChoices =
                localFonts.length > 0
                  ? localFonts
                  : [
                      { family: 'Microsoft YaHei', label: '微软雅黑（推荐）', path: '' },
                      { family: 'SimHei', label: '黑体（醒目）', path: '' },
                      { family: 'KaiTi', label: '楷体（文艺）', path: '' },
                      { family: 'SimSun', label: '宋体（纪录片）', path: '' },
                    ]
              return (
              <div className="flex-1 overflow-y-auto p-3 space-y-3">
                {/* Global vs Per-Track Subtitle Style Scope */}
                <div className="bg-[#121318] border border-[#262934] rounded-md p-2 space-y-1.5">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-zinc-400">当前编辑样式作用域</span>
                    {isTrackScope && trackOv && (
                      <button
                        onClick={() => updateSubtitleTrackStyle(activeStyleTrack, null)}
                        className="text-amber-300 hover:underline"
                      >
                        清除 T{activeStyleTrack + 1} 独立样式
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-1 flex-wrap">
                    <button
                      onClick={() => setActiveStyleTrack('global')}
                      className={`px-2 py-0.5 rounded text-[10px] border transition ${
                        !isTrackScope
                          ? 'bg-[#00D4DA]/20 border-[#00D4DA] text-[#00D4DA] font-semibold'
                          : 'bg-[#1B1D24] border-[#2A2D35] text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      全局默认
                    </button>
                    {Array.from({ length: subTrackCount }, (_, ti) => {
                      const hasOv = Boolean(subtitleTrackStyle(project,ti))
                      return (
                        <button
                          key={ti}
                          onClick={() => setActiveStyleTrack(ti)}
                          className={`px-2 py-0.5 rounded text-[10px] border transition ${
                            activeStyleTrack === ti
                              ? 'bg-amber-500/20 border-amber-400 text-amber-200 font-semibold'
                              : 'bg-[#1B1D24] border-[#2A2D35] text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          T{ti + 1}{hasOv ? ' •' : ''}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-zinc-100">
                    {isTrackScope ? `T${activeStyleTrack + 1} 轨道独立样式` : '全局字幕样式预设'}
                  </span>
                  <label className="flex items-center gap-1.5 text-xs text-zinc-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={effStyle.enabled}
                      onChange={(e) => applyStylePatch({ enabled: e.target.checked })}
                      className="accent-[#00D4DA]"
                    />
                    <span>显示字幕</span>
                  </label>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      { id: 'classic', label: '经典白字黑边', sampleCls: 'text-white [text-shadow:0_1px_4px_#000]' },
                      { id: 'box', label: '半透明黑底框', sampleCls: 'text-white bg-black/75 px-1.5 py-0.5 rounded' },
                      { id: 'yellow', label: 'Vlog 醒目黄字', sampleCls: 'text-[#FFE047] [text-shadow:0_1px_4px_#000]' },
                      { id: 'minimal', label: '极简轻量字幕', sampleCls: 'text-slate-100' },
                    ] as const
                  ).map((p) => (
                    <button
                      key={p.id}
                      onClick={() => applyStylePatch(applySubtitlePreset(p.id, effStyle))}
                      className={`p-2.5 rounded-lg border text-center transition ${
                        effStyle.preset === p.id
                          ? 'bg-[#00D4DA]/15 border-[#00D4DA]'
                          : 'bg-[#1C1E24] border-[#2A2D35] hover:border-[#3D4250]'
                      }`}
                    >
                      <div className="h-9 flex items-center justify-center bg-[#0F1014] rounded mb-1.5">
                        <span className={`text-xs font-semibold ${p.sampleCls}`}>日常 Vlog 字幕</span>
                      </div>
                      <div className="text-[11px] text-zinc-300">{p.label}</div>
                    </button>
                  ))}
                </div>

                <div className="space-y-2.5 pt-2 border-t border-[#24272E]">
                  <div>
                    <div className="flex justify-between text-[11px] text-zinc-400 mb-1">
                      <span>字号大小</span>
                      <span className="font-mono text-zinc-200">{effStyle.font_size}px</span>
                    </div>
                    <input
                      type="range"
                      min={18}
                      max={80}
                      value={effStyle.font_size}
                      onMouseDown={pushUndoSnapshot}
                      onChange={(e) => applyStylePatch({ font_size: parseInt(e.target.value, 10) })}
                      className="w-full"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <div className="flex justify-between text-[10px] text-zinc-400 mb-1">
                        <span>描边粗细</span>
                        <span className="font-mono text-zinc-200">{effStyle.outline_width}</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={5}
                        step={0.5}
                        value={effStyle.outline_width}
                        onChange={(e) => applyStylePatch({ outline_width: parseFloat(e.target.value) })}
                        className="w-full"
                      />
                    </div>
                    <div>
                      <div className="flex justify-between text-[10px] text-zinc-400 mb-1">
                        <span>字间距</span>
                        <span className="font-mono text-zinc-200">{effStyle.letter_spacing ?? 0}px</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={12}
                        step={1}
                        value={effStyle.letter_spacing ?? 0}
                        onChange={(e) => applyStylePatch({ letter_spacing: parseInt(e.target.value, 10) })}
                        className="w-full"
                      />
                    </div>
                  </div>

                  <div>
                    <div className="flex justify-between text-[11px] text-zinc-400 mb-1">
                      <span>垂直位置（支持顶部至底部自由摆位）</span>
                      <span className="font-mono text-zinc-200">{Math.round(effStyle.pos_y * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0.05}
                      max={0.95}
                      step={0.01}
                      value={effStyle.pos_y}
                      onChange={(e) => applyStylePatch({ pos_y: parseFloat(e.target.value) })}
                      className="w-full"
                    />
                  </div>

                  {/* Full Typography (Local Fonts), Bold/Italic, Colors, Shadow, Bg & Karaoke/Highlight Animation */}
                  <div className="grid grid-cols-2 gap-2 pt-1 border-t border-[#24272E]">
                    <div>
                      <label className="block text-[10px] text-zinc-400 mb-0.5">
                        本机字体 ({fontChoices.length})
                      </label>
                      <select
                        value={effStyle.font_family}
                        onChange={(e) => applyStylePatch({ font_family: e.target.value })}
                        className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1 text-[11px] text-zinc-100"
                      >
                        {!fontChoices.some((f) => f.family === effStyle.font_family) && (
                          <option value={effStyle.font_family}>{effStyle.font_family}</option>
                        )}
                        {fontChoices.map((f) => (
                          <option key={f.family} value={f.family}>
                            {f.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] text-zinc-400 mb-0.5">字幕动效</label>
                      <select
                        value={effStyle.animation || 'none'}
                        onChange={(e) =>
                          applyStylePatch({
                            animation: e.target.value as 'none' | 'karaoke' | 'pop' | 'highlight',
                          })
                        }
                        className="w-full bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1 text-[11px] text-zinc-100"
                      >
                        <option value="none">无动效</option>
                        <option value="karaoke">逐字卡拉OK高亮</option>
                        <option value="pop">轻快弹出</option>
                        <option value="highlight">关键词自动划重点</option>
                      </select>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 text-[10px] text-zinc-300">
                    <label className="flex items-center gap-1">
                      <span>字色</span>
                      <input
                        type="color"
                        value={effStyle.color}
                        onChange={(e) => applyStylePatch({ color: e.target.value })}
                        className="w-5 h-4 bg-transparent cursor-pointer"
                      />
                    </label>
                    <label className="flex items-center gap-1">
                      <span>描边</span>
                      <input
                        type="color"
                        value={effStyle.outline_color}
                        onChange={(e) => applyStylePatch({ outline_color: e.target.value })}
                        className="w-5 h-4 bg-transparent cursor-pointer"
                      />
                    </label>
                    <label className="flex items-center gap-1">
                      <span>重点色</span>
                      <input
                        type="color"
                        value={effStyle.highlight_color || '#FFE047'}
                        onChange={(e) => applyStylePatch({ highlight_color: e.target.value })}
                        className="w-5 h-4 bg-transparent cursor-pointer"
                      />
                    </label>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5 text-[11px] text-zinc-300">
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={effStyle.bg_enabled}
                        onChange={(e) => applyStylePatch({ bg_enabled: e.target.checked })}
                        className="accent-[#00D4DA]"
                      />
                      <span>半透明底框</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={effStyle.shadow_enabled !== false}
                        onChange={(e) => applyStylePatch({ shadow_enabled: e.target.checked })}
                        className="accent-[#00D4DA]"
                      />
                      <span>文字投影</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={effStyle.bold !== false}
                        onChange={(e) => applyStylePatch({ bold: e.target.checked })}
                        className="accent-[#00D4DA]"
                      />
                      <span>加粗 (Bold)</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(effStyle.italic)}
                        onChange={(e) => applyStylePatch({ italic: e.target.checked })}
                        className="accent-[#00D4DA]"
                      />
                      <span>斜体 (Italic)</span>
                    </label>
                  </div>

                  {/* Bilingual Secondary Subtitle Independent Styling */}
                  <div className="pt-2 border-t border-[#24272E] space-y-1.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-violet-300 font-medium">双语第二行独立样式</span>
                      <label className="flex items-center gap-1 text-[10px] text-zinc-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={effStyle.secondary_enabled !== false}
                          onChange={(e) => applyStylePatch({ secondary_enabled: e.target.checked })}
                          className="accent-violet-400"
                        />
                        <span>显示双语</span>
                      </label>
                    </div>
                    {effStyle.secondary_enabled !== false && (
                      <div className="grid grid-cols-2 gap-2 text-[10px]">
                        <div>
                          <div className="flex justify-between text-zinc-400">
                            <span>副字幕字号</span>
                            <span className="font-mono">{effStyle.secondary_font_size ?? 24}px</span>
                          </div>
                          <input
                            type="range"
                            min={14}
                            max={48}
                            value={effStyle.secondary_font_size ?? 24}
                            onChange={(e) =>
                              applyStylePatch({ secondary_font_size: parseInt(e.target.value, 10) })
                            }
                            className="w-full"
                          />
                        </div>
                        <label className="flex items-center justify-between bg-[#121316] border border-[#2A2D35] rounded px-2 py-1 self-end">
                          <span className="text-zinc-400">副字幕颜色</span>
                          <input
                            type="color"
                            value={effStyle.secondary_color || '#E5E7EB'}
                            onChange={(e) => applyStylePatch({ secondary_color: e.target.value })}
                            className="w-5 h-4 bg-transparent cursor-pointer"
                          />
                        </label>
                      </div>
                    )}
                  </div>
                </div>

                {/* Personal Reusable Subtitle Presets */}
                <div className="pt-2 border-t border-[#24272E] space-y-2">
                  <div className="text-[11px] font-semibold text-zinc-200">个人字幕模板（跨工程本地复用）</div>
                  <div className="flex gap-1">
                    <input
                      value={newSubPresetName}
                      onChange={(e) => setNewSubPresetName(e.target.value)}
                      placeholder="例如：横屏旅行 / 竖屏口播..."
                      className="flex-1 bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-[11px] text-zinc-100 outline-none focus:border-[#00D4DA]"
                    />
                    <button
                      onClick={handleSaveSubPreset}
                      className="px-2 py-1 rounded bg-[#232734] hover:bg-[#2E3446] text-zinc-200 text-[10px] flex items-center gap-0.5 shrink-0"
                    >
                      <Bookmark className="w-3 h-3 text-[#00D4DA]" />
                      <span>保存</span>
                    </button>
                  </div>
                  {(userPresets?.subtitle_presets?.length || 0) > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {userPresets!.subtitle_presets.map((sp) => (
                        <div key={sp.id} className="flex items-center bg-[#121318] border border-[#2E3340] rounded text-[10px] overflow-hidden">
                          <button
                            onClick={() => {
                              applyStylePatch(sp.style)
                              showToast(`已套用个人字幕模板「${sp.name}」`, 'success')
                            }}
                            className="px-2 py-0.5 text-zinc-200 hover:bg-[#222634]"
                          >
                            {sp.name}
                          </button>
                          <button
                            onClick={async () => {
                              await api.deletePreset('subtitle', sp.id)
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
              </div>
              )
            })() : (
              <div className="flex-1 overflow-y-auto p-3 space-y-3">
                <div className="text-[11px] text-zinc-400">
                  在当前播放头位置添加贴片（同步导出 MP4 与剪映文字轨）
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    onClick={() => addTextOverlay('location_badge')}
                    className="p-2 rounded-lg bg-[#1C1E24] hover:bg-[#252933] border border-[#2D313B] hover:border-[#00D4DA] text-left"
                  >
                    <div className="text-xs font-semibold text-[#00D4DA]">📍 地点角标</div>
                    <div className="text-[10px] text-zinc-400 mt-0.5">左上角 Day 1 · 地点</div>
                  </button>
                  <button
                    onClick={() => addTextOverlay('chapter_title')}
                    className="p-2 rounded-lg bg-[#1C1E24] hover:bg-[#252933] border border-[#2D313B] hover:border-[#00D4DA] text-left"
                  >
                    <div className="text-xs font-semibold text-amber-300">🎬 章节片头</div>
                    <div className="text-[10px] text-zinc-400 mt-0.5">居中章节大标题</div>
                  </button>
                  <button
                    onClick={() => addTextOverlay('lower_third')}
                    className="p-2 rounded-lg bg-[#1C1E24] hover:bg-[#252933] border border-[#2D313B] hover:border-[#00D4DA] text-left"
                  >
                    <div className="text-xs font-semibold text-violet-300">🏷️ 信息贴条</div>
                    <div className="text-[10px] text-zinc-400 mt-0.5">左下角介绍/攻略条</div>
                  </button>
                  <button
                    onClick={() => addTextOverlay('center_big')}
                    className="p-2 rounded-lg bg-[#1C1E24] hover:bg-[#252933] border border-[#2D313B] hover:border-[#00D4DA] text-left"
                  >
                    <div className="text-xs font-semibold text-emerald-300">✨ 居中醒目字</div>
                    <div className="text-[10px] text-zinc-400 mt-0.5">转场强调大字</div>
                  </button>
                </div>

                <div className="space-y-2 pt-2 border-t border-[#24272E]">
                  {/* Personal Reusable Packaging Presets (Section VII: 个人包装预设) */}
                  {(userPresets?.overlay_presets?.length || 0) > 0 && (
                    <div className="space-y-1 pb-2 border-b border-[#24272E]">
                      <div className="text-[10px] font-semibold text-zinc-300">已保存的个人包装预设（点选复用）</div>
                      <div className="flex flex-wrap gap-1">
                        {userPresets!.overlay_presets!.map((op) => (
                          <div key={op.id} className="flex items-center bg-[#121318] border border-[#2E3340] rounded text-[10px] overflow-hidden">
                            <button
                              onClick={() => addOverlayFromPreset(op.overlay)}
                              className="px-2 py-0.5 text-[#00D4DA] hover:bg-[#222634]"
                            >
                              + {op.name}
                            </button>
                            <button
                              onClick={async () => {
                                await api.deletePreset('overlay', op.id)
                                await refreshPresets()
                              }}
                              className="px-1 text-zinc-500 hover:text-red-400"
                            >
                              ×
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {(project.text_overlays || []).length === 0 ? (
                    <div className="text-center py-6 text-[11px] text-zinc-500">
                      点击上方预设即可添加 Vlog 地点角标或片头标题
                    </div>
                  ) : (
                    (project.text_overlays || []).map((ov) => (
                      <div key={ov.id} className="bg-[#1C1E24] border border-[#2A2D35] rounded-lg p-2 space-y-1.5">
                        <div className="flex items-center justify-between text-[10px]">
                          <button
                            onClick={() => setPlayhead(ov.timeline_start)}
                            className="font-mono text-[#00D4DA] hover:underline"
                          >
                            {formatTimecode(ov.timeline_start)} · 持续 {ov.duration.toFixed(1)}s
                          </button>
                          <div className="flex items-center gap-1">
                            <button
                              onClick={async () => {
                                const nm = ov.text.trim().slice(0, 12) || '个人包装'
                                await api.addOverlayPreset(nm, ov as unknown as Record<string, unknown>)
                                await refreshPresets()
                                showToast(`已保存包装贴片「${nm}」到个人预设库`, 'success')
                              }}
                              className="text-zinc-400 hover:text-[#00D4DA]"
                              title="存为个人常用包装预设（跨工程复用）"
                            >
                              <Bookmark className="w-3 h-3" />
                            </button>
                            <button
                              onClick={() => deleteTextOverlay(ov.id)}
                              className="text-zinc-500 hover:text-red-400"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                        <input
                          value={ov.text}
                          onChange={(e) => updateTextOverlay(ov.id, { text: e.target.value })}
                          className="w-full bg-[#121316] border border-[#2B2F3A] rounded px-2 py-1 text-xs text-white outline-none focus:border-[#00D4DA]"
                          placeholder="主标题"
                        />
                        <input
                          value={ov.subtext}
                          onChange={(e) => updateTextOverlay(ov.id, { subtext: e.target.value })}
                          className="w-full bg-[#121316] border border-[#2B2F3A] rounded px-2 py-1 text-[11px] text-zinc-300 outline-none focus:border-[#00D4DA]"
                          placeholder="副标题（可选）"
                        />
                        <div className="flex items-center gap-2 text-[10px] text-zinc-400">
                          <span>时长</span>
                          <input
                            type="range"
                            min={1}
                            max={15}
                            step={0.5}
                            value={ov.duration}
                            onChange={(e) => updateTextOverlay(ov.id, { duration: parseFloat(e.target.value) })}
                            className="flex-1"
                          />
                        </div>
                        <div className="flex items-center flex-wrap gap-1 pt-0.5">
                          {(
                            [
                              { id: 'default', label: '默认' },
                              { id: 'neon', label: '霓虹' },
                              { id: 'gold', label: '鎏金' },
                              { id: 'variety', label: '综艺' },
                              { id: 'bubble', label: '气泡' },
                              { id: 'minimal', label: '极简' },
                            ] as Array<{ id: TextFontPreset; label: string }>
                          ).map((fp) => (
                            <button
                              key={fp.id}
                              onClick={() => updateTextOverlay(ov.id, { font_preset: fp.id })}
                              className={`px-1.5 py-0.5 rounded text-[9px] border ${
                                (ov.font_preset || 'default') === fp.id
                                  ? 'bg-[#00D4DA]/20 border-[#00D4DA] text-[#00D4DA]'
                                  : 'bg-[#121316] border-[#2A2D35] text-zinc-400 hover:text-zinc-200'
                              }`}
                            >
                              {fp.label}
                            </button>
                          ))}
                          <button
                            onClick={() => updateTextOverlay(ov.id, { vertical: !ov.vertical })}
                            className={`px-1.5 py-0.5 rounded text-[9px] border ${
                              ov.vertical
                                ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                                : 'bg-[#121316] border-[#2A2D35] text-zinc-400'
                            }`}
                          >
                            竖排
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
          )
        })()}

        {/* === TAB 6: BGM MUSIC + BUILT-IN OFFLINE SFX LIBRARY + SVIP AI NEURAL TTS === */}
        {leftTab === 'bgm' && (
          <div className="flex flex-col h-full min-h-0">
            <div className="p-2 border-b border-[#24272E] grid grid-cols-4 gap-1">
              <button
                onClick={() => setBgmTab('bgm')}
                className={`py-1.5 rounded text-[11px] font-medium transition ${
                  bgmTab === 'bgm' ? 'bg-[#252830] text-emerald-300' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                BGM 音乐
              </button>
              <button
                onClick={() => {
                  setBgmTab('sfx')
                  if (!sfxLibrary.length) loadSfxLibrary()
                }}
                className={`py-1.5 rounded text-[11px] font-medium flex items-center justify-center gap-0.5 transition ${
                  bgmTab === 'sfx' ? 'bg-[#252830] text-amber-300' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Zap className="w-3 h-3" />
                <span>音效库</span>
              </button>
              <button
                onClick={() => setBgmTab('tts')}
                className={`py-1.5 rounded text-[11px] font-medium flex items-center justify-center gap-0.5 transition ${
                  bgmTab === 'tts' ? 'bg-[#252830] text-[#00D4DA]' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Mic className="w-3 h-3" />
                <span>AI 朗读</span>
              </button>
              <button
                className={`py-1.5 rounded text-[11px] font-medium ${bgmTab === 'package' ? 'bg-[#252830] text-[#00D4DA]' : 'text-zinc-400 hover:text-white'}`}
                onClick={() => setBgmTab('package')}
              >智能包装</button>
            </div>

            {bgmTab === 'package' ? (
              <React.Suspense fallback={<p className="p-2">加载模板…</p>}>
                <VlogPackagePanel project={project} key={project.id + '/' + project.active_sequence_id}/>
              </React.Suspense>
            ) : bgmTab === 'bgm' ? (
              <>
                <div className="p-3 border-b border-[#24272E] space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-zinc-100">多轨独立音频 (BGM/音效)</span>
                    <button
                      onClick={() => {
                        const idx = addAudioTrack()
                        setTargetAudioTrack(idx)
                      }}
                      className="text-[10px] text-sky-300 hover:underline"
                    >
                      +新音频轨
                    </button>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <select
                      value={Math.min(targetAudioTrack, getAudioTrackCount(project) - 1)}
                      onChange={(e) => setTargetAudioTrack(parseInt(e.target.value, 10))}
                      className="bg-[#121316] border border-[#2E323C] rounded px-1.5 py-1 text-[11px] text-sky-200"
                    >
                      {Array.from({ length: getAudioTrackCount(project) }, (_, i) => (
                        <option key={i} value={i}>放入 A{i + 1} 轨</option>
                      ))}
                    </select>
                    <button
                      onClick={() => bgmInputRef.current?.click()}
                      className="flex-1 py-1.5 rounded-md bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 font-medium text-xs flex items-center justify-center gap-1 transition"
                    >
                      <input
                        ref={bgmInputRef}
                        type="file"
                        accept="audio/*,.mp3,.wav,.m4a,.flac"
                        className="hidden"
                        onChange={(e) => handleUploadBgm(e.target.files)}
                      />
                      <Plus className="w-3.5 h-3.5" />
                      <span>导入音频</span>
                    </button>
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto p-2.5 space-y-2">
                  {project.bgm_clips.length === 0 ? (
                    <div className="text-center py-10 text-xs text-zinc-500">
                      暂无 BGM，导入后支持「自动踩点打节拍」与「说话自动压低音乐」闪避功能
                    </div>
                  ) : (
                    project.bgm_clips.map((bgm) => (
                      <div key={bgm.id} className="bg-[#1C1E24] border border-[#2A2D35] rounded-lg p-2.5 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-medium text-emerald-300 truncate pr-2">{bgm.name}</span>
                          <button onClick={() => deleteBgm(bgm.id)} className="text-zinc-500 hover:text-red-400" title="移除 BGM">
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <div>
                          <div className="flex justify-between text-[11px] text-zinc-400 mb-0.5">
                            <span className="flex items-center gap-1">
                              {bgm.volume > 0 ? <Volume2 className="w-3 h-3" /> : <VolumeX className="w-3 h-3" />}
                              BGM 音量
                            </span>
                            <span className="font-mono text-zinc-200">{Math.round(bgm.volume * 100)}%</span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={1.5}
                            step={0.02}
                            value={bgm.volume}
                            onMouseDown={pushUndoSnapshot}
                            onChange={(e) => updateBgm(bgm.id, { volume: parseFloat(e.target.value) }, true)}
                            className="w-full"
                          />
                        </div>
                        <div className="space-y-1.5 pt-1 border-t border-[#262930]">
                          <label className="flex items-center justify-between text-[11px] text-zinc-300 cursor-pointer">
                            <span>说话时自动压低 BGM（闪避）</span>
                            <input
                              type="checkbox"
                              checked={bgm.ducking_enabled}
                              onChange={(e) => updateBgm(bgm.id, { ducking_enabled: e.target.checked })}
                              className="accent-emerald-400"
                            />
                          </label>
                          {bgm.ducking_enabled && (
                            <div>
                              <div className="flex justify-between text-[10px] text-zinc-400">
                                <span>闪避压低至</span>
                                <span className="font-mono text-emerald-300">
                                  {Math.round((bgm.ducking_volume ?? 0.25) * 100)}%
                                </span>
                              </div>
                              <input
                                type="range"
                                min={0.05}
                                max={0.8}
                                step={0.05}
                                value={bgm.ducking_volume ?? 0.25}
                                onMouseDown={pushUndoSnapshot}
                                onChange={(e) =>
                                  updateBgm(bgm.id, { ducking_volume: parseFloat(e.target.value) }, true)
                                }
                                className="w-full"
                              />
                            </div>
                          )}
                          <label className="flex items-center justify-between text-[11px] text-zinc-300 cursor-pointer">
                            <span>自动循环铺满全片</span>
                            <input
                              type="checkbox"
                              checked={Boolean(bgm.loop)}
                              onChange={(e) => updateBgm(bgm.id, { loop: e.target.checked })}
                              className="accent-emerald-400"
                            />
                          </label>
                        </div>
                        <div className="space-y-1 pt-1 border-t border-[#262930]">
                          <div className="flex justify-between text-[10px] text-zinc-400">
                            <span>鼓点检测灵敏度</span>
                            <span className="font-mono text-yellow-200">{Math.round(beatSensitivity * 100)}%</span>
                          </div>
                          <input
                            type="range"
                            min={0.2}
                            max={0.9}
                            step={0.05}
                            value={beatSensitivity}
                            onChange={(e) => setBeatSensitivity(parseFloat(e.target.value))}
                            className="w-full"
                          />
                          <button
                            onClick={async () => {
                              setBeatLoadingId(bgm.id)
                              await detectBgmBeats(bgm.id, beatSensitivity)
                              setBeatLoadingId(null)
                            }}
                            disabled={beatLoadingId === bgm.id}
                            className="w-full py-1.5 rounded bg-yellow-500/15 hover:bg-yellow-500/25 border border-yellow-400/45 text-yellow-200 text-[11px] font-medium flex items-center justify-center gap-1 transition"
                            title="纯本地离线鼓点/节拍分析，波形自动标黄点并支持剪辑吸附卡点"
                          >
                            <Zap className="w-3 h-3" />
                            <span>
                              {beatLoadingId === bgm.id
                                ? '正在离线分析鼓点...'
                                : (bgm.beat_markers?.length || 0) > 0
                                  ? `重新自动踩点（已标 ${bgm.beat_markers!.length} 拍）`
                                  : '一键自动踩点（离线卡点黄点）'}
                            </span>
                          </button>
                          {(bgm.beat_markers?.length || 0) >= 2 && (
                            <div className="pt-1 border-t border-[#262A34] space-y-1">
                              <div className="text-[10px] text-yellow-200/90 flex items-center justify-between">
                                <span>按鼓点自动卡点剪辑 (V1 主轨)</span>
                                <span className="text-[9px] text-zinc-500">支持 Ctrl+Z</span>
                              </div>
                              <div className="grid grid-cols-3 gap-1">
                                {([1, 2, 4] as const).map((step) => (
                                  <button
                                    key={step}
                                    onClick={() => autoBeatCutClips(bgm.id, step, 'v1')}
                                    className="py-1 rounded bg-yellow-500/15 hover:bg-yellow-500/30 border border-yellow-400/40 text-yellow-200 text-[10px] font-medium transition"
                                  >
                                    每 {step} 拍对齐
                                  </button>
                                ))}
                              </div>
                              <button
                                onClick={() => autoBeatCutClips(bgm.id, 2, 'selected')}
                                className="w-full py-1 rounded bg-[#202430] hover:bg-[#2A3040] border border-[#343B4E] text-zinc-200 text-[10px] transition"
                                title="仅对当前时间线选中的 V1 片段执行鼓点卡点/自动切分"
                              >
                                仅对当前选中片段卡点切分（每 2 拍）
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </>
            ) : bgmTab === 'sfx' ? (
              <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-amber-300">内置免版权本地音效库</span>
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300">100% 离线 WAV</span>
                </div>
                <p className="text-[10px] text-zinc-400">
                  全部音效均在本地实时合成缓存，无版权风险，支持试听与一键插入当前播放头音频轨。
                </p>
                <div className="space-y-1.5">
                  {sfxLibrary.map((sfx) => (
                    <div
                      key={sfx.id}
                      className="bg-[#1C1E24] border border-[#2A2D35] hover:border-amber-400/50 rounded-lg px-2.5 py-2 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-zinc-100 truncate">{sfx.name}</div>
                        <div className="text-[10px] text-zinc-400 flex items-center gap-1.5">
                          <span className="px-1 rounded bg-[#262A34] text-amber-200/90">{sfx.category}</span>
                          <span className="font-mono">{sfx.duration.toFixed(2)}s</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          onClick={() => {
                            const audio = new Audio(resolveApiUrl(sfx.audio_url))
                            audio.play().catch(() => {})
                          }}
                          className="p-1.5 rounded bg-[#252834] hover:bg-[#323646] text-zinc-200"
                          title="试听音效"
                        >
                          <Play className="w-3 h-3 fill-current" />
                        </button>
                        <button
                          onClick={() => addBuiltinSfx(sfx.id, playhead, targetAudioTrack)}
                          className="px-2 py-1 rounded bg-[#00D4DA]/20 hover:bg-[#00D4DA]/35 border border-[#00D4DA]/45 text-[#00D4DA] text-[10px] font-medium"
                          title="插入到当前播放头"
                        >
                          +插入
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex-1 overflow-y-auto p-3 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-zinc-100">本地离线文本配音</span>
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold">100% 离线不上传</span>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">选择本地离线音色（本机语音 / MeloTTS 神经语音）</label>
                  <select
                    value={ttsVoice}
                    onChange={(e) => setTtsVoice(e.target.value)}
                    className="w-full bg-[#121316] border border-[#2E323C] rounded px-2 py-1.5 text-xs text-zinc-100 outline-none focus:border-[#00D4DA]"
                  >
                    {ttsVoices.map((v) => (
                      <option key={v.id} value={v.id}>{v.name}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">语速调节</label>
                  <select
                    value={ttsRate}
                    onChange={(e) => setTtsRate(e.target.value)}
                    className="w-full bg-[#121316] border border-[#2E323C] rounded px-2 py-1 text-xs text-zinc-200"
                  >
                    <option value="-20%">0.8x 舒缓叙述</option>
                    <option value="-10%">0.9x 略慢</option>
                    <option value="+0%">1.0x 标准语速</option>
                    <option value="+15%">1.15x 轻快 Vlog</option>
                    <option value="+30%">1.3x 紧凑解说</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">输入旁白文案（生成后插入播放头位置）</label>
                  <textarea
                    rows={4}
                    value={ttsText}
                    onChange={(e) => setTtsText(e.target.value)}
                    placeholder="例如：今天带着相机来到海边，看看下午四点的日落有多治愈..."
                    className="w-full bg-[#121316] border border-[#2E323C] focus:border-[#00D4DA] rounded-md p-2 text-xs text-zinc-100 outline-none resize-none"
                  />
                </div>

                <button
                  onClick={handleGenerateTts}
                  disabled={ttsLoading}
                  className="w-full py-2 rounded-md bg-[#00D4DA] hover:bg-[#22E5EA] disabled:opacity-50 text-[#090B0E] font-semibold text-xs flex items-center justify-center gap-1.5 transition"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{ttsLoading ? '正在合成拟真配音...' : '生成 AI 配音并加入时间轴'}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* === TAB 7: DEDICATED EFFECTS TRACK + 12 TRANSITIONS LIBRARY === */}
        {leftTab === 'effects' && <React.Suspense fallback={<p className="p-3">加载特效库…</p>}><EffectLibrary /></React.Suspense>}

        {/* === TAB 8: LOCAL STICKER LIBRARY (EMOJI + PNG/GIF UPLOAD) === */}
        {leftTab === 'stickers' && (
          <div className="flex flex-col h-full min-h-0">
            <div className="p-3 border-b border-[#24272E] space-y-2">
              <div className="text-xs font-semibold text-emerald-300 flex items-center gap-1.5">
                <Smile className="w-3.5 h-3.5" />
                <span>Vlog 贴纸库（画布直接拖拽/缩放/旋转）</span>
              </div>
              <button
                onClick={() => stickerInputRef.current?.click()}
                className="w-full py-1.5 rounded-md bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/45 text-emerald-200 text-xs font-medium flex items-center justify-center gap-1.5 transition"
              >
                <input
                  ref={stickerInputRef}
                  type="file"
                  accept="image/png,image/gif,image/webp,image/jpeg"
                  className="hidden"
                  onChange={async (e) => {
                    const f = e.target.files?.[0]
                    if (f) await uploadImageSticker(f, playhead)
                    e.target.value = ''
                  }}
                />
                <Upload className="w-3.5 h-3.5" />
                <span>导入本地 PNG / GIF 透明贴纸</span>
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-3">
              <div className="text-[10px] text-zinc-400 mb-2">点击任意贴纸即刻添加到当前播放头（预览画面可自由摆位）</div>
              <div className="grid grid-cols-4 gap-1.5">
                {EMOJI_STICKER_PACK.map((item) => (
                  <button
                    key={item.emoji}
                    onClick={() => addEmojiSticker(item.emoji, item.name, playhead)}
                    className="p-2 rounded-lg bg-[#1B1D24] hover:bg-emerald-500/20 border border-[#2A2E3A] hover:border-emerald-400/60 flex flex-col items-center gap-1 transition"
                    title={`添加 ${item.name}`}
                  >
                    <span className="text-2xl leading-none">{item.emoji}</span>
                    <span className="text-[9px] text-zinc-400 truncate w-full text-center">{item.name}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* === TAB 9: LOCAL AI AGENT CONTROL BRIDGE (MCP / CLI / HTTP LIVE CONTROL) === */}
        {leftTab === 'ai' && <React.Suspense fallback={<p className="p-3">加载 AI 接口…</p>}><AiAgentBridgePanel /></React.Suspense>}
      </div>
    </aside>
  )
}
