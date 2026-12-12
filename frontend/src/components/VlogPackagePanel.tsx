import { aspectNumber } from '../utils/canvasAspect'
import React, { useEffect, useMemo, useState } from 'react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import type { MusicItem, ProjectState } from '../types'
import { resolveApiUrl } from '../utils/nativeBridge'
import { getTimelineDuration, formatTimecode } from '../utils/timeline'
import { packageTitles, rankSongs, soundClip, starter, suggestSounds, type PersonalTemplate, type Theme } from '../utils/vlogPackage'

const libraryKey = 'vlogcut.packaging.v1'
const field = 'bg-[#101115] border border-[#333844] rounded py-1 px-2 min-w-0 w-full text-zinc-200 focus:border-[#00D4DA] outline-none'
const button = 'py-1.5 px-2 rounded bg-[#242932] hover:bg-[#353d49] disabled:opacity-40'
function loadTemplates(): PersonalTemplate[] {
  try {
    const data = JSON.parse(localStorage.getItem(libraryKey) || '[]')
    return Array.isArray(data) ? data : []
  } catch { return [] }
}

export function VlogPackagePanel({ project }: { project: ProjectState }) {
  const mutate = useEditorStore(s => s.mutateProject)
  const show = useEditorStore(s => s.showToast)
  const sounds = useEditorStore(s => s.sfxLibrary)
  const [templates, setTemplates] = useState(loadTemplates)
  const [tpl, setTpl] = useState(templates[0] || starter)
  const [title, setTitle] = useState(project.name)
  const [location, setLocation] = useState('')
  const [date, setDate] = useState(() => {
    const first = project.clips.find(c => c.track === 'V1' && !c.disabled)
    const recorded = project.assets.find(a => a.id === first?.asset_id)?.creation_time
    return recorded?.match(/^\d{4}-\d\d-\d\d/)?.[0] || new Date().toLocaleDateString('sv-SE')
  })
  const [songs, setSongs] = useState<MusicItem[]>([])
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState('')
  const [withMusic, setWithMusic] = useState(true)
  const [withTitles, setWithTitles] = useState(true)
  const [selected, setSelected] = useState<string[]>([])
  const length = getTimelineDuration(project.clips)
  const hits = useMemo(() => suggestSounds(project).filter(h => h.at < length - 0.1), [project, length])
  const ranked = useMemo(() => rankSongs(songs, tpl.theme, length), [songs, tpl.theme, length])
  const chosen = tpl.musicId ? songs.find(s => s.id === tpl.musicId) : ranked[0]
  const patch = (change: Partial<PersonalTemplate>) => setTpl(prev => ({ ...prev, ...change }))
  useEffect(() => {
    api.listMusic().then(setSongs).catch(e => show(String(e), 'error'))
  }, [show])

  function save() {
    const name = tpl.name.trim()
    if (!name) return show('请填写模板名称', 'info')
    const next = [{ ...tpl, name }, ...templates.filter(t => t.name !== name)]
    try {
      localStorage.setItem(libraryKey, JSON.stringify(next))
      setTemplates(next)
      show('已保存到本机，下期可直接选择此模板', 'success')
    } catch { show('本地模板保存失败', 'error') }
  }

  async function importSongs(files: File[]) {
    setBusy(true)
    const failed: string[] = []
    try {
      for (const file of files) {
        try {
          const song = await api.importMusic(file)
          setSongs(prev => [song, ...prev.filter(s => s.id !== song.id)])
        } catch { failed.push(file.name) }
      }
      if (failed.length) show('未导入 ' + failed.join('、'), 'error')
    } finally { setBusy(false) }
  }

  function apply() {
    const titles = withTitles ? packageTitles(tpl, length, aspectNumber(project.aspect_ratio)<1,
      { 标题: title, 日期: date, 地点: location }) : []
    const music = withMusic && chosen ? [soundClip(chosen, 0, length, 0, tpl.level)] : []
    const fx = hits.flatMap(h => {
      const item = sounds.find(s => s.id === h.id)
      return item && selected.includes(h.id + h.at) ? [soundClip(item, h.at, length - h.at, 2, 0.44)] : []
    })
    if (!titles.length && !music.length && !fx.length) return show('请先选择要添加的内容', 'info')
    if ((titles.length && project.track_locks?.OV) || (music.length && project.track_locks?.A1) ||
        (fx.length && project.track_locks?.A3)) return show('请先解除对应轨道的锁定', 'error')
    mutate(p => ({
      ...p, text_overlays: [...(p.text_overlays || []), ...titles],
      bgm_clips: [...p.bgm_clips, ...music, ...fx], audio_track_count: Math.max(p.audio_track_count || 2, fx.length ? 3 : 2),
    }))
    setSelected([])
    setPreview('')
    show(`加入 ${titles.length} 个标题、${music.length} 首音乐、${fx.length} 个音效，可一次撤销`, 'success')
  }

  return <div className="flex-1 overflow-y-auto px-3 py-2 text-[11px] text-zinc-300 space-y-3">
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <strong className="text-zinc-100 whitespace-nowrap">个人模板</strong>
        <select aria-label="载入个人模板" className={field} value="" onChange={e => setTpl(templates[+e.target.value])}>
          <option value="" disabled>载入已保存模板</option>
          {templates.map((t,i) => <option value={i} key={t.name}>{t.name}</option>)}
        </select>
      </div>
      <div className="flex gap-1">
        <input className={field} aria-label="模板名称" value={tpl.name} onChange={e => patch({ name: e.target.value })} />
        <button className={button + ' shrink-0'} onClick={save}>{templates.some(t => t.name === tpl.name) ? '更新模板' : '保存模板'}</button>
      </div>
      <div className="grid grid-cols-3 gap-1">
        {(['日常','旅行','动感'] as Theme[]).map(theme => <button key={theme} onClick={() => patch({ theme })}
          className={tpl.theme === theme ? 'rounded bg-teal-500/20 text-teal-200' : button}>{theme}</button>)}
      </div>
      <label className="flex gap-2 items-center"><input type="checkbox" checked={withTitles} onChange={e => setWithTitles(e.target.checked)}/>片头、地点角标和片尾</label>
      {withTitles && <>
        <div className="flex gap-2">
          <input type="color" aria-label="标题颜色" value={tpl.accent} onChange={e => patch({ accent: e.target.value })} className="h-7 w-9 bg-transparent"/>
          <input className={field} aria-label="本期标题" value={title} onChange={e => setTitle(e.target.value)} />
        </div>
        <div className="grid grid-cols-2 gap-1">
          <input className={field} placeholder="本期地点" value={location} onChange={e => setLocation(e.target.value)} />
          <input className={field} aria-label="本期日期" value={date} onChange={e => setDate(e.target.value)} />
        </div>
        <input className={field} aria-label="片头模板" placeholder="片头" value={tpl.intro} onChange={e => patch({ intro:e.target.value })} />
        <input className={field} aria-label="片尾模板" placeholder="片尾" value={tpl.outro} onChange={e => patch({ outro:e.target.value })} />
        <p className="text-zinc-400">{'片头和片尾可填 {标题}、{地点}、{日期}。不足 4 秒省略片尾，满 7 秒显示地点角标。'}</p>
      </>}
    </section>
    <section className="border-t border-[#30343c] pt-2 space-y-2">
      <div className="flex justify-between items-center">
        <label className="flex items-center gap-2"><input checked={withMusic} type="checkbox" onChange={e => setWithMusic(e.target.checked)}/>自动配乐 · A1</label>
        <label className={button + ' cursor-pointer'}>{busy ? '分析节奏中…' : '导入本机音乐'}
          <input type="file" accept=".mp3,.wav,.m4a,.flac,.aac,.ogg,.opus" multiple hidden disabled={busy}
            onChange={e => { void importSongs(Array.from(e.target.files || [])); e.target.value = '' }}/>
        </label>
      </div>
      {songs.length ? <>
        <input className={field} value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索曲名或估算 BPM" />
        <select className={field} aria-label="选择配乐" value={tpl.musicId} onChange={e => patch({ musicId: e.target.value })}>
          <option value="">自动推荐 · {ranked[0].name}</option>
          {ranked.filter(s => s.id === tpl.musicId || (s.name + ' ' + (s.bpm || '')).toLowerCase().includes(query.trim().toLowerCase())).map(s =>
            <option key={s.id} value={s.id}>{s.name} · {s.bpm ?? '—'} BPM · {Math.round(s.duration)} 秒</option>)}
        </select>
        {chosen ? <div className="flex gap-2 items-center">
          <button className={button + ' shrink-0'} onClick={() => setPreview(chosen.audio_url)}>试听</button>
          <input type="range" aria-label="配乐音量" min={0.05} max={1} step={0.01} value={tpl.level} className="min-w-0 flex-1" onChange={e => patch({ level: +e.target.value })}/>
          {Math.round(tpl.level * 100)}%
        </div> : <p className="text-amber-300">模板曲目缺失，请另选音乐</p>}
      </> : null}
      <p className="text-zinc-400">从自有曲库按节奏和时长匹配，自动裁短或循环，保留淡出与口播闪避。导入后本机保留一份副本。</p>
      {withMusic && chosen && project.bgm_clips.some(b => b.kind === 'bgm' && !b.disabled) &&
        <p className="text-amber-300">已有配乐，继续会叠加播放。</p>}
    </section>
    <section className="border-t border-[#30343c] pt-2 space-y-1">
      <strong>建议音效 · A3</strong>
      {hits.length === 0 && <p className="text-zinc-400">加入照片、转场、标记或标题后显示建议。</p>}
      {hits.map(h => {
        const key = h.id + h.at
        const item = sounds.find(s => s.id === h.id)
        if (!item) return null
        return <div key={key} className="flex gap-1 items-center">
          <label className="flex gap-1 items-center flex-1 min-w-0">
            <input type="checkbox" checked={selected.includes(key)} onChange={e => setSelected(e.target.checked ? [...selected, key] : selected.filter(k => k !== key))}/>
            <span className="truncate">{formatTimecode(h.at)} · {h.reason} · {item.name}</span>
          </label>
          <button className="text-teal-300" onClick={() => setPreview(item.audio_url)}>试听</button>
        </div>
      })}
    </section>
    <div className="sticky bottom-0 py-2 bg-[#14161b] space-y-2">
      {preview && <audio controls autoPlay key={preview} src={resolveApiUrl(preview)} className="w-full h-8"/>}
      <button className="w-full py-2 bg-[#00D4DA] text-black font-semibold rounded disabled:opacity-50"
        disabled={length < 0.3 || busy || (withMusic && !!tpl.musicId && !chosen)}
        onClick={apply}>{length >= 0.3 ? '添加到当前时间线 · ' + formatTimecode(length) : '请先加入视频'}</button>
    </div>
  </div>
}
