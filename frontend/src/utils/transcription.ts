import { create } from 'zustand'
import { api } from '../api/client'
import { ensureTimelineSaved, useEditorStore } from '../store/editorStore'
import type { ProjectState, TimelineClip } from '../types'
import type { PunctuationStyle } from './subtitleSplit'

export const speechModels = {
  'qwen3-asr': 'Qwen3-ASR · 中文高精度',
  sensevoice: 'SenseVoice · 极速中文',
  'large-v3-turbo': 'Large-v3 Turbo',
  medium: 'Medium',
  small: 'Small',
} as const

export type SpeechModelKey = keyof typeof speechModels
export type SpeechLanguage = 'zh' | 'yue' | 'en' | 'ja' | 'ko' | 'auto'
export type BilingualTarget = '' | 'en' | 'zh-CN' | 'ja' | 'ko'

type SpeechSettings = {
  model: SpeechModelKey | 'auto'
  language: SpeechLanguage
  minSilence: number
  punctuationMode: PunctuationStyle
  removeFillers: boolean
  denoise: boolean
  clearExisting: boolean
  bilingualTarget: BilingualTarget
  maxChars: number | null
  available: SpeechModelKey[] | null
  submitting: boolean
}

// Both entry points must work even when the library panel is hidden.
export const useTranscription = create<SpeechSettings>(() => ({
  model: 'auto',
  language: 'zh',
  minSilence: 0.65,
  punctuationMode: 'clean',
  removeFillers: false,
  denoise: false,
  clearExisting: false,
  bilingualTarget: '',
  maxChars: null,
  available: null,
  submitting: false,
}))

export function bestSpeechModel(available: SpeechModelKey[] | null, language: SpeechLanguage): SpeechModelKey | undefined {
  if (!available?.length) return undefined
  const order: SpeechModelKey[] =
    language === 'en'
      ? ['qwen3-asr', 'large-v3-turbo', 'sensevoice', 'medium', 'small']
      : ['qwen3-asr', 'sensevoice', 'large-v3-turbo', 'medium', 'small']
  return order.find(k => available.includes(k)) ?? available[0]
}

let checking: Promise<SpeechModelKey[]> | undefined
export function checkSpeechModels() {
  if (!checking) {
    checking = api.getSpeechModelsStatus().then(status => {
      const available: SpeechModelKey[] = []
      if (status.qwen3_asr_cached) available.push('qwen3-asr')
      if (status.sensevoice_cached) available.push('sensevoice')
      if (status.whisper_large_cached) available.push('large-v3-turbo')
      if (status.whisper_medium_cached) available.push('medium')
      if (status.whisper_small_cached) available.push('small')
      useTranscription.setState({ available })
      return available
    }).finally(() => { checking = undefined })
  }
  return checking
}

// A selection can contain many uses of one source. Keep each cut and its timing.
export function speechClips(project: ProjectState, clipIds: string[]) {
  if (!clipIds.length) return []
  const selected = new Set(clipIds)
  const audible = new Set(project.assets.filter(a => a.has_audio && a.media_type !== 'image').map(a => a.id))
  return project.clips.filter(c => selected.has(c.id) && !c.disabled && !c.is_compound &&
    c.source_end > c.source_start && audible.has(c.asset_id))
}

export function transcribeClips(clips: TimelineClip[], clearScope: 'clips' | 'timeline' = 'clips') {
  return startTranscription({ clips, clearScope })
}

export function transcribeTimeline() {
  const { project, showToast } = useEditorStore.getState()
  if (!project) return Promise.resolve()
  const cuts = speechClips(project, project.clips.map(c => c.id))
  if (!cuts.length) {
    showToast('当前时间线上没有可识别的有声视频片段', 'info')
    return Promise.resolve()
  }
  return startTranscription({ clips: cuts, clearScope: 'timeline' })
}

export function transcribeAssets(assetIds?: string[]) {
  return startTranscription({ assetIds })
}

async function startTranscription(
  target: { clips: TimelineClip[]; clearScope?: 'clips' | 'timeline' } | { assetIds?: string[] },
) {
  const { project, showToast } = useEditorStore.getState()
  if (!project) return
  const clips = 'clips' in target ? target.clips : undefined
  const clearScope = 'clips' in target ? (target.clearScope ?? 'clips') : 'clips'
  const clipIds = clips?.map(c => c.id)
  const requested = 'assetIds' in target && target.assetIds ? new Set(target.assetIds) : null
  const ids = clips ? [...new Set(clips.map(c => c.asset_id))] : project.assets
    .filter(a => a.has_audio && a.media_type !== 'image' && (!requested || requested.has(a.id)))
    .map(a => a.id)
  if (!ids.length) return showToast('所选素材没有可识别的音轨', 'info')

  const {
    model, language, minSilence, punctuationMode, removeFillers, denoise, clearExisting,
    bilingualTarget, maxChars, submitting,
  } = useTranscription.getState()
  if (submitting) return showToast('正在准备字幕识别，请稍候', 'info')
  useTranscription.setState({ submitting: true })
  try {
    const available = await checkSpeechModels()
    const chosen = model === 'auto' ? bestSpeechModel(available, language) : model
    if (!chosen || !available.includes(chosen)) {
      const missing = chosen ? speechModels[chosen] + ' 未就绪' : '本机还没有可用的语音识别模型'
      const hint = available.length ? '请在文本页切换为自动，或到模型中心下载' : '请到模型中心下载 Qwen3-ASR 或 SenseVoice'
      return showToast(missing + '，' + hint, 'info')
    }
    await ensureTimelineSaved(project)
    const { project: saved, tasks } = useEditorStore.getState()
    if (!saved || saved.id !== project.id || saved.active_sequence_id !== project.active_sequence_id) return
    if (clips && clipIds) {
      const latestCuts = new Map(speechClips(saved, clipIds).map(c => [c.id, c]))
      const sourcePaths = new Map(saved.assets.map(a => [a.id, a.source_path]))
      const selectedAssets = new Set(ids)
      if (clips.some(clip => {
        const current = latestCuts.get(clip.id)
        return !current || current.asset_id !== clip.asset_id || current.source_start !== clip.source_start ||
          current.source_end !== clip.source_end
      }) || project.assets.some(a => selectedAssets.has(a.id) && sourcePaths.get(a.id) !== a.source_path)) {
        return showToast('选定片段已更改，请重新识别', 'info')
      }
    }
    const task = await api.transcribe(project.id, ids, chosen, language, minSilence, clipIds, {
      max_chars: maxChars,
      punctuation_mode: punctuationMode,
      remove_fillers: removeFillers,
      denoise,
      clear_existing: clearExisting,
      clear_scope: clearScope,
      bilingual_target: bilingualTarget || null,
    })
    const current = useEditorStore.getState()
    if (current.project?.id !== project.id) return
    // A fast job can finish via WebSocket before the POST response arrives.
    const known = current.tasks.find(t => t.id === task.id)
    const latest = known && known.updated_at >= task.updated_at ? known : task
    if (latest === task) current.pushTaskUpdate(task)
    if (latest.status !== 'queued' && latest.status !== 'running') return
    if (tasks.some(t => t.id === task.id)) return showToast('相同的识别任务已在后台处理，无需重复提交', 'info')
    const scope = clearScope === 'timeline'
      ? `当前时间线 ${clips?.length || 0} 段视频`
      : clips ? `所选 ${clips.length} 段视频` : ids.length + ' 份素材'
    showToast(`已提交${scope}的字幕识别（${speechModels[chosen]}），可在后台任务中查看进度`, 'info')
  } catch (error) {
    if (useEditorStore.getState().project?.id === project.id)
      showToast('启动字幕识别失败，' + (error instanceof Error ? error.message : String(error)), 'error')
  } finally {
    useTranscription.setState({ submitting: false })
  }
}
