import React, { useEffect, useMemo, useState } from 'react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import type { ProjectState, SubtitleSegment } from '../types'

const input = 'min-w-0 px-1.5 py-1 rounded bg-[#16191f] border border-[#343944] text-zinc-200'
const button = 'rounded px-2 py-1 bg-[#282d36] hover:bg-[#343944] disabled:opacity-40 shrink-0'

export function useSpeakerReview(project: ProjectState | null, query: string) {
  const [expanded, setExpanded] = useState(false)
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [speaker, setSpeaker] = useState('')
  const [groups, setGroups] = useState<string[][]>([])
  const [count, setCount] = useState(2)
  const [busy, setBusy] = useState(false)
  const subtitles = project?.subtitles
  const labels = useMemo(() => Array.from(new Set(
    (subtitles || []).map(s => s.speaker_id || '').filter(Boolean),
  )), [subtitles])
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (subtitles || []).filter(s => {
      if (filter && (s.is_silence || (s.speaker_id || '') !== filter.slice(1))) return false
      return !q || s.text.toLowerCase().includes(q) || (s.secondary_text || '').toLowerCase().includes(q)
    })
  }, [subtitles, filter, query])
  const assignable = useMemo(() => rows.filter(s => !s.is_silence && !s.deleted), [rows])
  const checked = useMemo(() => assignable.filter(s => selected.has(s.id)), [assignable, selected])
  const candidates = useMemo(() => new Map(groups.flatMap((group, i) =>
    group.map(id => [id, i + 1] as const))), [groups])

  useEffect(() => {
    setFilter('')
    setSpeaker('')
    setSelected(new Set())
    setGroups([])
  }, [project?.id, project?.active_sequence_id])
  useEffect(() => { setSelected(new Set()) }, [filter, query])

  const apply = (label: string) => {
    if (!checked.length) return
    const ids = new Set(checked.map(s => s.id))
    useEditorStore.getState().mutateProject(p => ({
      ...p, subtitles: p.subtitles.map(s => ids.has(s.id) ? { ...s, speaker_id: label } : s),
    }))
    setSelected(new Set())
    if (filter && label !== filter.slice(1)) setFilter('')
    useEditorStore.getState().showToast(`已更新 ${ids.size} 条说话人标注，可撤销`, 'success')
  }
  const analyze = async () => {
    if (!project) return
    const ids = (checked.length ? checked : assignable).filter(s => !s.speaker_id && s.asset_id).map(s => s.id)
    const store = useEditorStore.getState
    if (ids.length > 600 || ids.length < count * 2) {
      store().showToast(`请勾选 ${count * 2} 至 600 条未标注的原声台词`, 'info')
      return
    }
    setBusy(true)
    try {
      await store().flushPendingSave()
      if (store().saveStatus !== 'saved' || store().project !== project) throw new Error('工程已更改，请重试')
      const result = await api.suggestSpeakerGroups(project.id, ids, count)
      if (store().project !== project) throw new Error('工程已更改，请重新分组')
      setGroups(result.groups)
      setSelected(new Set())
      store().showToast(`已按音色估算 ${result.groups.length} 组，跳过 ${result.skipped} 句。请试听后标注。`, 'info')
    } catch (error) {
      store().showToast(String(error), 'error')
    } finally {
      setBusy(false)
    }
  }
  const panel = (
    <div className="text-[11px] text-zinc-300 space-y-1.5">
      <div className="flex gap-1.5">
        <select className={input + ' flex-1'} value={filter} aria-label="按说话人筛选" onChange={e => setFilter(e.target.value)}>
          <option value="">全部说话人</option>
          <option value="#">未标注</option>
          {labels.map(s => <option key={s} value={'#' + s}>{s}</option>)}
        </select>
        <button className={button} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起标注' : '按人标注'}
        </button>
      </div>
      {expanded && (
        <>
          <div className="flex gap-1">
            <button className={button} onClick={() => setSelected(checked.length === assignable.length
              ? new Set() : new Set(assignable.map(s => s.id)))}>{checked.length && checked.length === assignable.length ? '全不选' : '全选'}</button>
            <input className={input + ' flex-1'} value={speaker} maxLength={48} list="speaker-labels"
              onChange={e => setSpeaker(e.target.value)} placeholder="例如 我、朋友" />
            <datalist id="speaker-labels">{labels.map(s => <option key={s} value={s} />)}</datalist>
            <button className={button + ' text-cyan-300'} disabled={!checked.length || !speaker.trim()}
              onClick={() => apply(speaker.trim())}>标注 {checked.length} 句</button>
            <button className={button} disabled={!checked.length} onClick={() => apply('')}>清除标注</button>
          </div>
          <div className="flex gap-1 items-center">
            <select className={input} value={count} aria-label="预计说话人数" onChange={e => setCount(Number(e.target.value))}>
              {[2, 3, 4, 5, 6].map(n => <option key={n} value={n}>{n} 人</option>)}
            </select>
            <button className={button} disabled={busy} onClick={analyze}>
              {busy ? '分析中…' : '按音色分组'}
            </button>
            <span className="text-zinc-400">{checked.length ? '仅勾选句' : '当前列表'} · 仅未标注原声</span>
          </div>
          {groups.length > 0 && (
            <div className="flex gap-1 flex-wrap items-center">
              <span>选中候选</span>
              {groups.map((group, i) => {
                const ids = assignable.filter(s => !s.speaker_id && candidates.get(s.id) === i + 1).map(s => s.id)
                return <button key={group[0]} className={button} disabled={!ids.length}
                  onClick={() => setSelected(new Set(ids))}>组 {i + 1}（{ids.length}）</button>
              })}
              <p className="text-amber-300/90">音色相似可能误分，请试听并修正勾选后再标注。</p>
            </div>
          )}
        </>
      )}
    </div>
  )
  const badge = (sub: SubtitleSegment) => {
    if (sub.is_silence || sub.deleted || (!expanded && !sub.speaker_id)) return null
    return (
      <label className="flex items-center gap-1 text-[11px] text-cyan-200 mb-1">
        {expanded && <input type="checkbox" checked={selected.has(sub.id)} onChange={e => {
          const next = new Set(selected)
          if (e.target.checked) next.add(sub.id)
          else next.delete(sub.id)
          setSelected(next)
        }} />}
        <span className="truncate">{sub.speaker_id || (candidates.has(sub.id) ? `候选组 ${candidates.get(sub.id)}` : '未标注')}</span>
      </label>
    )
  }
  return { rows, panel, badge }
}
