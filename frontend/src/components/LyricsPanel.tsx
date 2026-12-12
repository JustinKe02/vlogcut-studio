import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useEditorStore } from '../store/editorStore'
import type { ProjectState, SubtitleSegment } from '../types'
import { addLyrics, alignLyrics, emptyLyricTrack, keywordList, lyricEnd, lyricError, lyricsForMusic, parseLyrics, type Lyric } from '../utils/lyrics'
import { formatTimecode, getTimelineDuration, type MappedSubtitle } from '../utils/timeline'

const field = 'min-w-0 bg-[#101115] rounded border border-[#343944] px-1.5 py-1 text-zinc-100 focus:border-[#00D4DA] outline-none'
const button = 'px-2 py-1 rounded bg-[#262933] text-zinc-200 hover:bg-[#323742] disabled:opacity-40'
const action = 'px-2 py-1 rounded bg-[#00D4DA] text-[#101115] font-semibold hover:bg-cyan-300 disabled:opacity-40'
const pageSize = 12

export function SubtitleKeywords({ sub }: { sub: SubtitleSegment }) {
  const [text, setText] = useState(() => sub.style_override?.highlight_terms?.join('，') || '')
  const apply = () => {
    const terms = keywordList(text)
    const store = useEditorStore.getState()
    if (terms.some(t => !sub.text.includes(t))) {
      store.showToast('重点词需要与本句文字完全一致', 'info')
      return
    }
    store.updateSubtitleStyleOverride(sub.id, {
      animation: terms.length ? 'highlight' : 'none', highlight_terms: terms,
    })
  }
  return (
    <div className="flex gap-1 text-[11px]" onClick={e => e.stopPropagation()}>
      <input className={field + ' flex-1'} value={text} onChange={e => setText(e.target.value)} maxLength={160}
        placeholder="重点词，用逗号分开" onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) apply() }} />
      <button className={button} onClick={apply}>{text.trim() ? '突出显示' : '清除高亮'}</button>
    </div>
  )
}

export function LyricsPanel({ project, mapped }: { project: ProjectState; mapped: MappedSubtitle[] }) {
  const [source, setSource] = useState('')
  const [lines, setLines] = useState<Lyric[]>([])
  const [focus, setFocus] = useState(0)
  const [karaoke, setKaraoke] = useState(true)
  const [projected, setProjected] = useState(false)
  const [message, setMessage] = useState('')
  const file = useRef<HTMLInputElement>(null)
  const activeRow = useRef<HTMLButtonElement>(null)
  const playhead = useEditorStore(s => s.playhead)
  const playing = useEditorStore(s => s.isPlaying)
  const duration = useMemo(() => getTimelineDuration(project.clips, project), [project])
  const speech = useMemo(() => mapped.filter(s => !s.is_standalone && s.asset_id && s.text), [mapped])
  const music = useMemo(() => project.bgm_clips.filter(b => !b.disabled && b.kind !== 'sfx'), [project.bgm_clips])
  const track = useMemo(() => emptyLyricTrack(project), [project])
  const error = useMemo(() => lyricError(lines, duration), [lines, duration])
  const current = lines[focus]
  const page = Math.floor(focus / pageSize) * pageSize
  useEffect(() => {
    activeRow.current?.scrollIntoView({ block: 'nearest' })
  }, [focus])
  const store = useEditorStore.getState
  const reset = () => {
    setProjected(false)
    setLines([])
    setMessage('')
    setFocus(0)
  }
  const parse = (text: string) => {
    try {
      const loaded = parseLyrics(text)
      setLines(loaded)
      setFocus(0)
      setMessage('')
    } catch (e) { setMessage(String(e)) }
  }
  const adjust = (idx: number, patch: Partial<Lyric>) => {
    setMessage('')
    setLines(prev => prev.map((l, i) => i === idx ? { ...l, ...patch, origin: '手动' } : l))
  }
  const seek = (t: number) => {
    store().setPreviewMode('timeline')
    store().setPlayhead(t)
  }
  const stamp = () => {
    const time = Number(store().playhead.toFixed(3))
    if (focus && lines[focus - 1].start !== null && time - lines[focus - 1].start! < 0.08) {
      setMessage('播放头需在上一句之后，或先调整上一句。')
      return
    }
    adjust(focus, { start: time, end: null })
    const pending = lines.findIndex((l, i) => i > focus && l.start === null)
    setFocus(pending < 0 ? Math.min(focus + 1, lines.length - 1) : pending)
  }
  const shift = (delta: number) => setLines(prev => prev.map(l => ({
    ...l, start: l.start === null ? null : Number((l.start + delta).toFixed(3)),
    end: l.end === null ? null : Number((l.end + delta).toFixed(3)),
  })))
  const apply = () => {
    try {
      store().mutateProject(p => addLyrics(p, lines, duration, karaoke))
      store().showToast(`已写入 ${lines.length} 句到 T${track! + 1}，Ctrl+Z 可整批撤销`, 'success')
      seek(lines[0].start!)
      setSource('')
      reset()
    } catch (e) { setMessage(String(e)) }
  }
  return (
    <div className="flex-1 min-h-0 flex flex-col text-[11px] text-zinc-300">
      {!lines.length ? (
        <div className="space-y-2 p-3 overflow-y-auto">
          <strong className="text-sm text-white">导入自己的歌词</strong>
          <p className="text-zinc-400 leading-5">LRC 按时间标签排布，增强 LRC 保留逐词打点。纯文本每行一句，可匹配时间线已有转写，也可边听边打点。工程只在点「写入」后改变。</p>
          <input ref={file} type="file" accept=".txt,.lrc" className="hidden" onChange={async e => {
            const chosen = e.target.files?.[0]
            e.target.value = ''
            if (!chosen) return
            try {
              if (chosen.size > 512 * 1024) throw new Error('歌词文件超过 512 KB，请分段导入。')
              const text = new TextDecoder('utf-8', { fatal: true }).decode(await chosen.arrayBuffer())
              setSource(text)
              parse(text)
            } catch { setMessage('请使用小于 512 KB 的 UTF-8 歌词文件。') }
          }} />
          <textarea className={field + ' w-full leading-5'} rows={8} maxLength={100000} value={source}
            placeholder={'粘贴歌词，或从本地文件导入\n[00:03.20]今天出发\n[00:06.50]沿着海岸走'}
            onChange={e => setSource(e.target.value)} />
          <div className="flex gap-2">
            <button className={button} onClick={() => file.current?.click()}>选择 LRC / TXT</button>
            <button className={action} disabled={!source.trim()} onClick={() => parse(source)}>整理歌词</button>
          </div>
          {message && <p className="text-amber-300">{message}</p>}
        </div>
      ) : (
        <>
          <div className="p-2 space-y-1.5 border-b border-[#343944]">
            <div className="flex items-center justify-between gap-1">
              <button className={button} onClick={() => { if (window.confirm('放弃本次校时，回到原始文本？')) reset() }}>重选</button>
              <button className={button} disabled={!speech.length} title="按当前序列的原声转写，顺序匹配尚未打点的歌词"
                onClick={() => {
                  const aligned = alignLyrics(lines, speech)
                  const next = aligned.findIndex(l => l.start === null)
                  setLines(aligned)
                  setFocus(Math.max(0, next))
                  setMessage(next < 0 ? '已完成对齐，请试听复核。' : '已保留所有校时，未匹配的句子请手动打点。')
                }}>匹配转写 ({speech.length})</button>
              <button className={button} onClick={() => {
                if (store().previewMode !== 'timeline') store().setPreviewMode('timeline')
                store().togglePlay()
              }}>{playing ? '暂停' : '播放'} {formatTimecode(playhead)}</button>
            </div>
            <div className="flex gap-1 items-center">
              <button className={action + ' flex-1'} onClick={stamp}>打点第 {focus + 1} 句并前进</button>
              <button className={button} onClick={() => shift(-0.1)}>全体 −0.1s</button>
              <button className={button} onClick={() => shift(0.1)}>+0.1s</button>
            </div>
            {!projected && music.length > 0 && lines.every(l => l.origin === 'LRC') && (
              <select aria-label="按音乐片段校时" className={field + ' w-full'} value="" onChange={e => {
                const song = music.find(b => b.id === e.target.value)
                if (!song) return
                try {
                  const updated = lyricsForMusic(lines, song, duration)
                  setLines(updated)
                  setProjected(true)
                  setFocus(0)
                  setMessage(`已按音乐剪辑和变速校时，保留 ${updated.length} 句。${song.loop ? '已按当前片长重复歌词。' : ''}`)
                } catch (e) { setMessage(String(e)) }
              }}>
                <option value="">按音乐校时并裁去片段外歌词…</option>
                {music.map(b => <option key={b.id} value={b.id}>{formatTimecode(b.timeline_start)} {b.name}</option>)}
              </select>
            )}
            <div className="flex gap-1 items-center">
              <button className={button} disabled={page === 0} onClick={() => setFocus(page - pageSize)}>上一页</button>
              <span className="flex-1 text-center">{page + 1}–{Math.min(page + pageSize, lines.length)} / {lines.length}</span>
              <button className={button} disabled={page + pageSize >= lines.length} onClick={() => setFocus(page + pageSize)}>下一页</button>
            </div>
          </div>
          <div key={page} className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1">
            {lines.slice(page, page + pageSize).map((l, i) => {
              const idx = i + page
              return <button key={idx} ref={idx === focus ? activeRow : undefined} className={`flex gap-2 items-center text-left rounded p-1.5 w-full ${idx === focus ? 'bg-cyan-500/15 text-cyan-200' : 'bg-[#1d2026]'}`}
                onClick={() => { setFocus(idx); if (l.start !== null) seek(l.start) }}>
                <span>{idx + 1}</span><span className="truncate flex-1">{l.text}</span>
                {!!l.stamps?.length && <small className="text-teal-300">逐词</small>}
                <span className={l.start == null ? 'text-amber-300' : 'text-zinc-400'}>{l.origin} {l.start?.toFixed(2)}</span>
              </button>
            })}
          </div>
          <div className="p-2 space-y-1.5 border-t border-[#343944] max-h-[54%] overflow-y-auto">
            <input aria-label="当前句歌词" className={field + ' w-full'} value={current.text} onChange={e => adjust(focus, { text: e.target.value, stamps:undefined })} />
            {current.stamps?.length && current.start !== null ? <div className="flex flex-wrap gap-1">
              {current.stamps.map((w,i) => <button key={i} className={button} onClick={() => seek(current.start!+w.offset)}
                title={'跳转至 '+(current.start!+w.offset).toFixed(3)+' 秒'}>{w.word}</button>)}
              <span className="text-zinc-400">改写正文会改用按字计时</span>
            </div> : null}
            <div className="flex gap-1 items-center">
              起始 <input aria-label="起始秒" className={field + ' flex-1'} type="number" step="0.05" min={0}
                value={current.start ?? ''} onChange={e => adjust(focus, { start: e.target.value === '' ? null : Number(e.target.value) })}/>
              结束 <input aria-label="结束秒" className={field + ' flex-1'} type="number" step="0.05" min={0}
                placeholder={lyricEnd(lines, focus, duration)?.toFixed(2) || '自动'}
                value={current.end ?? ''} onChange={e => adjust(focus, { end: e.target.value === '' ? null : Number(e.target.value) })}/>
              <button className={button} onClick={() => adjust(focus, { end: Number(playhead.toFixed(3)) })}>此处结束</button>
            </div>
            <input aria-label="本句重点词" className={field + ' w-full'} placeholder="本句重点词，用逗号分开，优先于逐字高亮"
              value={current.terms} maxLength={160} onChange={e => adjust(focus, { terms: e.target.value })}/>
            <div className="flex gap-1 items-center justify-between">
              <label><input type="checkbox" checked={karaoke} onChange={e => setKaraoke(e.target.checked)} /> 逐词高亮（无打点时按字计时）</label>
              <button className={action} disabled={!!error || track === undefined} onClick={apply}>
                {track !== undefined ? `写入独立轨 T${track + 1}` : '没有空闲字幕轨'}
              </button>
            </div>
            {(!project.subtitle_style.enabled || project.track_muted?.T || project.track_hidden?.T) &&
              <p className="text-amber-300">字幕全局已关闭，写入后需开启才会显示。</p>}
            {(lyricEnd(lines, lines.length - 1, duration) || 0) > duration &&
              <p className="text-amber-300">歌词超过当前片尾，直接渲染可能有黑底延长。</p>}
            {message && <p className="text-zinc-400">{message}</p>}
            {error && <p className="text-amber-300">{error}</p>}
          </div>
        </>
      )}
    </div>
  )
}
