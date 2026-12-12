import React, { useMemo, useState } from 'react'
import { formatTimecode, type MappedSubtitle } from '../utils/timeline'
import { api } from '../api/client'
import { useEditorStore, ensureTimelineSaved } from '../store/editorStore'
import type { CaptionFormat, CaptionFiles } from '../utils/captionFiles'
import { isTauriDesktop, revealInExplorer, resolveApiUrl } from '../utils/nativeBridge'
import { reviewSubtitles } from '../utils/subtitleReview'

type Language = 'primary' | 'secondary' | 'both'

function CaptionDelivery({subs}:{subs:MappedSubtitle[]}) {
  const start = useEditorStore(s=>s.timelineIn)
  const end = useEditorStore(s=>s.timelineOut)
  const range = start !== null && end !== null && end > start
  const [language, setLanguage] = useState<Language>('primary')
  const [formats, setFormats] = useState<CaptionFormat[]>(['srt'])
  const [mode, setMode] = useState('mix')
  const [useRange, setUseRange] = useState(false)
  const [includeHidden, setIncludeHidden] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result,setResult] = useState<CaptionFiles>()
  const [error,setError] = useState('')
  const tracks = Array.from(new Set(subs.map(s=>s.track_index))).sort((a,b)=>a-b)
  const track = mode.startsWith('T') ? Number(mode.slice(1))-1 : null
  async function run() {
    const project = useEditorStore.getState().project
    if (!project || busy || !formats.length) return
    setBusy(true)
    setResult(undefined)
    setError('')
    try {
      await ensureTimelineSaved(project)
      const files = await api.exportCaptions(project.id, {
        formats, language, track_index:track, split_tracks:mode==='split', include_hidden:includeHidden,
        range_start:useRange && range ? start : null, range_end:useRange && range ? end : null,
      })
      setResult(files)
    } catch(e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }
  return <div className="space-y-2 pt-2 border-t border-[#30343c]">
    <strong>导出字幕文件</strong>
    <fieldset disabled={busy} className="space-y-2">
      <div className="grid grid-cols-4 gap-1">
        {(['srt','vtt','txt','lrc'] as CaptionFormat[]).map(fmt => <button key={fmt} aria-pressed={formats.includes(fmt)}
          className={'rounded py-1 border '+(formats.includes(fmt) ? 'bg-teal-400/10 text-teal-200 border-teal-500/60':'bg-[#1d2228] border-[#343940]')}
          onClick={()=>setFormats(formats.includes(fmt)?formats.filter(f=>f!==fmt):[...formats,fmt])}>{fmt.toUpperCase()}</button>)}
      </div>
      <div className="grid grid-cols-2 gap-1">
        <select aria-label="字幕文件语言" value={language} onChange={e=>setLanguage(e.target.value as Language)} className="bg-[#101115] p-1 rounded">
          <option value="primary">仅原文</option><option value="secondary">仅译文</option><option value="both">原文与译文</option>
        </select>
        <select aria-label="字幕文件轨道" value={mode} onChange={e=>setMode(e.target.value)} className="bg-[#101115] p-1 rounded">
          <option value="mix">合并所有轨</option><option value="split">每轨单独导出</option>
          {tracks.map(t=><option key={t} value={'T'+(t+1)}>仅 T{t+1}</option>)}
        </select>
      </div>
      <label className="flex items-center gap-1.5 text-zinc-300">
        <input type="checkbox" checked={includeHidden} onChange={e=>setIncludeHidden(e.target.checked)}/>包含隐藏或静音的字幕轨
      </label>
      {range && <label className="flex items-center gap-1.5 text-zinc-300">
        <input type="checkbox" checked={useRange} onChange={e=>setUseRange(e.target.checked)}/>仅导出 I/O 选区，从零计时
      </label>}
      {language !== 'primary' && <p className="text-[11px] text-zinc-400">
        {language === 'secondary' ? '缺少译文的条目会跳过，保留其余时间码。' : '缺少译文时仅保留原文。'}
      </p>}
      {formats.includes('lrc') && <p className="text-[11px] text-zinc-400">LRC 与词时间吻合时保留逐词打点。双语合为一行，建议多轨分别导出。</p>}
      <button className="rounded bg-[#5ce5cb] text-[#101115] font-semibold px-3 py-1.5 disabled:opacity-40 w-full"
        disabled={!subs.length || !formats.length || (track !== null && !tracks.includes(track))}
        onClick={run}>{busy ? '导出中…' : !formats.length ? '选择至少一种格式' : '导出 '+formats.join(' / ').toUpperCase()}</button>
    </fieldset>
    {error && <p role="alert" className="text-amber-200">{error}</p>}
    {result && <div role="status" className="text-teal-200">
      已导出 {result.count} 条字幕，共 {result.files.length} 个文件
      {!!result.missing_translations && <span> · {result.missing_translations} 条缺少译文</span>}
      <div className="flex flex-wrap gap-1 mt-2">
        {result.files.map(file => {
          const label=(file.track_index===null?'':'T'+(file.track_index+1)+' ')+file.format.toUpperCase()
          return isTauriDesktop() ? <button key={file.name} title={file.path} className="vc-btn"
            onClick={()=>void revealInExplorer(file.path)}>定位 {label}</button> :
            <a key={file.name} href={resolveApiUrl(file.url)} download={file.name} title={file.name} className="vc-btn">下载 {label}</a>
        })}
      </div>
    </div>}
  </div>
}

interface Props {
  subs: MappedSubtitle[]
  portrait: boolean
  onJump: (sub: MappedSubtitle) => void
}

export function SubtitleReview({ subs, portrait, onJump }: Props) {
  const [checkTranslation, setCheckTranslation] = useState(() => subs.some(s => s.secondary_text?.trim()))
  const limit = portrait ? 14 : 20
  const issues = useMemo(() => reviewSubtitles(subs, limit, checkTranslation), [subs, limit, checkTranslation])
  return (
    <div className="flex-1 min-h-0 overflow-y-auto text-xs text-zinc-200">
      <div className="p-3 space-y-2 border-b border-[#30343c]">
        <div className="flex justify-between items-center gap-2">
          <strong>待复核 {issues.length} / {subs.length} 条</strong>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={checkTranslation} onChange={e => setCheckTranslation(e.target.checked)}
              className="accent-[#00D4DA]" />检查译文
          </label>
        </div>
        <p className="text-[11px] leading-5 text-zinc-400">
          按当前时间线检查同轨重叠、短于 0.6 秒、每行超过 {limit} 字或每秒超过 7 字。英文按半宽估算。点击条目定位，在右侧修改。
        </p>
        <CaptionDelivery subs={subs}/>
      </div>
      <div className="p-2 space-y-1.5">
        {!issues.length && <p className="text-zinc-400 text-center py-6">{subs.length ? '未发现上述问题' : '当前时间线上还没有字幕'}</p>}
        {issues.map(({ sub, notes }, i) => (
          <button key={i} onClick={() => onJump(sub)}
            className="block w-full text-left rounded-md p-2 bg-[#1C1E24] hover:bg-[#252933] focus:ring-1 focus:ring-[#00D4DA]">
            <div className="text-[11px] font-mono text-zinc-400">T{sub.track_index + 1} · {formatTimecode(sub.start)} – {formatTimecode(sub.end)}</div>
            <div className="my-1 break-words">{sub.text || '（空字幕）'}</div>
            {checkTranslation && sub.secondary_text && <div className="text-zinc-400 break-words mb-1">{sub.secondary_text}</div>}
            <div className="text-[11px] text-amber-300">{notes.join(' · ')}</div>
          </button>
        ))}
      </div>
    </div>
  )
}
