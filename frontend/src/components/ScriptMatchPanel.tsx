import React, { useMemo, useRef, useState } from 'react'
import { CheckCircle2, FileText, Sparkles, Upload } from 'lucide-react'
import { api } from '../api/client'
import { ensureTimelineSaved, useEditorStore } from '../store/editorStore'
import type { ProjectState, SubtitleSegment, TranscriptWord } from '../types'
import { aspectNumber } from '../utils/canvasAspect'
import { emptyLyricTrack } from '../utils/lyrics'
import { formatTimecode, type MappedSubtitle } from '../utils/timeline'
import { bestSpeechModel, checkSpeechModels, speechClips, useTranscription } from '../utils/transcription'
import type { PunctuationStyle } from '../utils/subtitleSplit'

export interface ScriptMatchItem {
  text: string
  start: number
  end: number
  confidence: number
  origin: 'matched' | 'interpolated'
  words: TranscriptWord[]
}

export interface ScriptMatchPreview {
  items: ScriptMatchItem[]
  matched_count: number
  total_count: number
  match_ratio: number
}

const field =
  'min-w-0 bg-[#101115] rounded border border-[#343944] px-2 py-1 text-zinc-100 focus:border-[#00D4DA] outline-none'

export function ScriptMatchPanel({
  project,
  mapped,
}: {
  project: ProjectState
  mapped: MappedSubtitle[]
}) {
  const portrait = aspectNumber(project.aspect_ratio) < 1
  const [scriptText, setScriptText] = useState('')
  const [maxChars, setMaxChars] = useState(() => (portrait ? 13 : 18))
  const [punctuationMode, setPunctuationMode] = useState<PunctuationStyle>('clean')
  const [clearExisting, setClearExisting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<ScriptMatchPreview | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const speechCount = useMemo(
    () => mapped.filter(s => s.text.trim()).length,
    [mapped],
  )
  const timelineAudibleClips = useMemo(
    () => speechClips(project, project.clips.map(c => c.id)),
    [project],
  )
  const freeTrack = useMemo(() => emptyLyricTrack(project), [project])

  const handleLoadTxt = async (file: File | undefined) => {
    if (!file) return
    setError('')
    try {
      if (file.size > 512 * 1024) throw new Error('文稿文件超过 512 KB，请分段导入')
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      setScriptText(text)
      setPreview(null)
    } catch {
      setError('请使用小于 512 KB 的 UTF-8 文本文件 (.txt)')
    }
  }

  const handleRunMatch = async (forceAsr = false) => {
    const store = useEditorStore.getState()
    const current = store.project
    if (!current || busy) return
    const text = scriptText.trim()
    if (!text) return setError('请先粘贴或导入口播文稿')
    setBusy(true)
    setError('')
    try {
      await ensureTimelineSaved(current)
      const needsAsr = forceAsr || speechCount === 0
      const { model, language, denoise } = useTranscription.getState()
      let chosenModel: string = model
      if (needsAsr) {
        if (!timelineAudibleClips.length) {
          throw new Error('当前时间线上没有可识别的有声视频片段')
        }
        const avail = await checkSpeechModels()
        const resolved = model === 'auto' ? bestSpeechModel(avail, language) : model
        if (!resolved || !avail.includes(resolved)) {
          throw new Error('本机尚未安装可用的语音识别模型，请先打开模型中心下载')
        }
        chosenModel = resolved
      }
      const res = await api.matchScript(current.id, {
        script_text: text,
        max_chars: maxChars,
        punctuation_mode: punctuationMode,
        clear_existing: clearExisting,
        retranscribe: needsAsr,
        model_size: chosenModel,
        language,
        denoise,
      })
      if ('task' in res && res.task) {
        store.pushTaskUpdate(res.task)
        store.showToast('正在识别时间线声音并自动对齐文稿，完成后将写入字幕轨', 'info')
        setPreview(null)
      } else if ('items' in res && Array.isArray(res.items)) {
        setPreview(res as ScriptMatchPreview)
        if (!res.items.length) {
          setError('文稿未拆出有效字幕行，请检查内容')
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const handleApplyPreview = () => {
    if (!preview?.items.length) return
    const store = useEditorStore.getState()
    const targetTrack = clearExisting ? 0 : (freeTrack ?? 0)
    const lockKey = 'T' + (targetTrack + 1)
    if (store.trackLocks[lockKey]) {
      setError(`字幕轨 ${lockKey} 已锁定，请先解锁后再写入`)
      return
    }
    const batchPrefix = 'sub_script_' + Math.random().toString(36).slice(2, 8) + '_'
    const newCues: SubtitleSegment[] = preview.items.map((item, idx) => ({
      id: batchPrefix + idx,
      asset_id: '',
      source_start: item.start,
      source_end: item.end,
      timeline_start: item.start,
      timeline_end: item.end,
      track_index: targetTrack,
      text: item.text.trim(),
      secondary_text: '',
      words: item.words || [],
      is_silence: false,
      deleted: false,
    }))
    store.mutateProject(p => {
      const kept = clearExisting
        ? p.subtitles.filter(s => Boolean(p.track_locks?.['T' + ((s.track_index ?? 0) + 1)]))
        : p.subtitles
      return {
        ...p,
        subtitle_track_count: Math.max(p.subtitle_track_count || 1, targetTrack + 1),
        subtitle_style: { ...p.subtitle_style, enabled: true },
        subtitles: [...kept, ...newCues],
      }
    })
    store.setPreviewMode('timeline')
    store.setPlayhead(newCues[0].timeline_start ?? 0)
    store.showToast(`文稿匹配完成：已写入 ${newCues.length} 句零错字字幕到 T${targetTrack + 1}（Ctrl+Z 可撤销）`, 'success')
    setPreview(null)
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col text-[11px] text-zinc-300">
      <div className="p-2.5 space-y-2 border-b border-[#24272E] shrink-0">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-xs text-white flex items-center gap-1.5">
            <FileText className="w-3.5 h-3.5 text-[#00D4DA]" />
            <span>文稿匹配（剪映同款零错字对齐）</span>
          </span>
          <input
            ref={fileRef}
            type="file"
            accept=".txt"
            className="hidden"
            onChange={e => {
              void handleLoadTxt(e.target.files?.[0])
              e.target.value = ''
            }}
          />
          <button
            onClick={() => fileRef.current?.click()}
            className="px-2 py-0.5 rounded bg-[#21242D] hover:bg-[#2C303D] border border-[#323745] text-[10px] text-zinc-200 flex items-center gap-1"
          >
            <Upload className="w-2.5 h-2.5 text-[#00D4DA]" />
            <span>导入 TXT</span>
          </button>
        </div>

        <p className="text-[10px] text-zinc-400 leading-4">
          {speechCount > 0
            ? `已检测到时间线 ${speechCount} 句语音时间锚点，粘贴标准台词稿即可秒级模糊对齐（容忍同音误识）。`
            : '粘贴提前准备好的口播稿，程序将用本地语音模型自动听辨并对准每句时间码，做到零错字字幕。'}
        </p>

        <textarea
          rows={5}
          value={scriptText}
          onChange={e => {
            setScriptText(e.target.value)
            setPreview(null)
          }}
          placeholder={'粘贴完整口播文稿（自动按语义和屏宽断句）\n例如：\n今天天气温度有点低，这会儿温度是 16 度。\n我买了个大疆，准备下班回家！'}
          className={field + ' w-full leading-5 resize-y'}
        />

        <div className="grid grid-cols-2 gap-1.5 text-[10px]">
          <label className="flex items-center justify-between gap-1 bg-[#14161B] border border-[#282C35] rounded px-1.5 py-1">
            <span className="text-zinc-400">单行字数</span>
            <input
              type="number"
              min={8}
              max={28}
              value={maxChars}
              onChange={e => setMaxChars(Math.max(8, Math.min(28, Number(e.target.value) || 16)))}
              className="w-11 bg-[#0E1014] border border-[#303542] rounded px-1 text-right text-zinc-100"
            />
          </label>
          <select
            aria-label="文稿标点风格"
            value={punctuationMode}
            onChange={e => setPunctuationMode(e.target.value as PunctuationStyle)}
            className="bg-[#14161B] border border-[#282C35] rounded px-1.5 py-1 text-zinc-200 outline-none"
          >
            <option value="clean">去句尾逗号句号（Vlog）</option>
            <option value="keep">保留全部标点</option>
            <option value="none">全部无标点</option>
          </select>
        </div>

        <label className="flex items-center gap-1.5 text-[10px] text-zinc-300 cursor-pointer">
          <input
            type="checkbox"
            checked={clearExisting}
            onChange={e => setClearExisting(e.target.checked)}
            className="accent-[#00D4DA]"
          />
          <span>同时清空未锁定的已有字幕</span>
        </label>

        <div className="flex gap-1.5">
          <button
            disabled={busy || !scriptText.trim()}
            onClick={() => void handleRunMatch(false)}
            className="flex-1 py-1.5 rounded bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] font-semibold text-xs disabled:opacity-40 flex items-center justify-center gap-1"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>{busy ? '正在对齐…' : speechCount > 0 ? '智能匹配预览' : '识别并匹配文稿'}</span>
          </button>
          {speechCount > 0 && (
            <button
              disabled={busy || !scriptText.trim() || !timelineAudibleClips.length}
              onClick={() => void handleRunMatch(true)}
              title="忽略现有字幕，重新听辨时间线人声并对齐文稿"
              className="px-2 py-1.5 rounded bg-[#21242D] hover:bg-[#2C3140] border border-[#323847] text-zinc-200 text-[10px] disabled:opacity-40"
            >
              重听对齐
            </button>
          )}
        </div>
        {error && <p className="text-amber-300 text-[10px]">{error}</p>}
      </div>

      {preview && (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="px-2.5 py-1.5 bg-[#13171F] border-b border-[#252A35] flex items-center justify-between gap-2 text-[10px]">
            <span className="text-teal-300 flex items-center gap-1">
              <CheckCircle2 className="w-3 h-3" />
              命中 {preview.matched_count}/{preview.total_count} 句 ({Math.round(preview.match_ratio * 100)}%)
            </span>
            <button
              onClick={handleApplyPreview}
              className="px-2.5 py-1 rounded bg-emerald-400 hover:bg-emerald-300 text-[#090B0E] font-semibold"
            >
              写入 T{(clearExisting ? 0 : (freeTrack ?? 0)) + 1} 字幕轨
            </button>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1">
            {preview.items.map((item, idx) => (
              <div
                key={idx}
                onClick={() => {
                  useEditorStore.getState().setPreviewMode('timeline')
                  useEditorStore.getState().setPlayhead(item.start)
                }}
                className="rounded p-1.5 bg-[#1B1E25] hover:bg-[#232732] border border-[#2B303D] cursor-pointer space-y-0.5"
              >
                <div className="flex items-center justify-between text-[10px] font-mono">
                  <span className="text-[#00D4DA]">
                    {formatTimecode(item.start)} → {formatTimecode(item.end)}
                  </span>
                  <span className={item.origin === 'matched' ? 'text-emerald-300' : 'text-amber-300'}>
                    {item.origin === 'matched' ? '精准命中' : '平滑插值'}
                  </span>
                </div>
                <input
                  value={item.text}
                  onClick={e => e.stopPropagation()}
                  onChange={e =>
                    setPreview(prev =>
                      prev
                        ? {
                            ...prev,
                            items: prev.items.map((row, i) => (i === idx ? { ...row, text: e.target.value } : row)),
                          }
                        : prev,
                    )
                  }
                  className="w-full bg-transparent text-xs text-zinc-100 outline-none focus:bg-[#101218] rounded px-1"
                />
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
