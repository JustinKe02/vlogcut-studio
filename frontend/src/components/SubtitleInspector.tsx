import React, { useState } from 'react'
import { Copy, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { useEditorStore } from '../store/editorStore'
import type { ProjectState, SubtitleSegment, SubtitleStyle } from '../types'
import { applySubtitlePreset, getSubtitleTrackCount, type MappedSubtitle } from '../utils/timeline'
import { resolveSubtitleStyle, subtitleTrackStyle } from '../utils/subtitleStyle'

type Scope = 'line' | 'track' | 'global'
const presets = [
  { id: 'classic', label: '经典白字黑边' },
  { id: 'box', label: '半透明黑底' },
  { id: 'yellow', label: 'Vlog 黄字' },
  { id: 'minimal', label: '极简轻量' },
] as const

/** Keep a local draft so typing 6 then 0 is a single edit, not a clamped 16 followed by 0. */
function NumberField({ name, value, min, max, step = 1, commit }: {
  name: string
  value: number
  min: number
  max?: number
  step?: number
  commit: (n: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return <input type="number" aria-label={name} value={draft ?? value} min={min} max={max} step={step}
    onChange={event => setDraft(event.target.value)}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        setDraft(null)
      } else if (event.key === 'Enter') {
        event.preventDefault()
        event.currentTarget.blur()
      }
    }}
    onBlur={event => {
      const n = event.target.valueAsNumber
      setDraft(null)
      if (draft == null || !Number.isFinite(n)) return
      const bounded = Math.min(max ?? Infinity, Math.max(min, n))
      const next = step === 1 ? Math.round(bounded) : Number(bounded.toFixed(3))
      if (next !== value) commit(next)
    }} />
}

interface Props {
  project: ProjectState
  line: SubtitleSegment | null
  mapped: MappedSubtitle[]
  playhead: number
}

export function SubtitleInspector({ project, line, mapped, playhead }: Props) {
  const {
    addStandaloneSubtitle, addSubtitleTrack, selectSubtitle, duplicateSubtitle, deleteSubtitleOnly,
    updateSubtitleText, updateSubtitleSecondaryText, moveSubtitleOnTimeline,
    updateSubtitleStyleOverride, updateSubtitleTrackStyle, updateSubtitleStyle, trackLocks,
  } = useEditorStore()
  const [scope, setScope] = useState<Scope>(line ? 'line' : 'global')
  const track = line?.track_index ?? 0
  const trackName = 'T' + (track + 1)
  const trackCount = getSubtitleTrackCount(project)
  const atHead = mapped.filter(s => s.start <= playhead && playhead < s.end)
  const cue = line && (atHead.find(s => s.id === line.id) ?? mapped.find(s => s.id === line.id))
  const start = cue?.start ?? line?.timeline_start ?? line?.source_start ?? 0
  const end = cue?.end ?? line?.timeline_end ?? line?.source_end ?? 0
  const duration = Math.max(0.15, end - start)
  const trackStyle = subtitleTrackStyle(project, track)
  const override = scope === 'line' ? line?.style_override : scope === 'track' ? trackStyle : null
  const style = scope === 'global' ? project.subtitle_style : resolveSubtitleStyle(project, track, override)
  const locked = Boolean(line && trackLocks[trackName])
  const labels = { line: '本条', track: trackName + ' 轨道', global: '全局' }
  const source = (key: keyof SubtitleStyle) => {
    if (scope === 'global') return '全局默认'
    if (override?.[key] != null) return labels[scope] + '设置'
    return scope === 'line' && trackStyle?.[key] != null ? '继承 ' + trackName : '继承全局'
  }
  const apply = (patch: Partial<SubtitleStyle>) => {
    if (scope === 'line' && line) updateSubtitleStyleOverride(line.id, patch)
    else if (scope === 'track') updateSubtitleTrackStyle(track, patch)
    else updateSubtitleStyle(patch)
  }
  const reset = () => {
    if (!override) return
    // Explicitly disclose the wider effect of removing styles authored in the full editor.
    if (Object.keys(override).some(k => !['font_size','pos_y','color','preset','outline_color','outline_width','bg_enabled','bg_color'].includes(k))
      && !window.confirm('恢复继承将一并清除' + labels[scope] + '的其他独立样式，包括字体、动效或重点词。继续吗？')) return
    if (scope === 'line' && line) updateSubtitleStyleOverride(line.id, null)
    if (scope === 'track') updateSubtitleTrackStyle(track, null)
  }
  return <div className="inspector-subtitles">
    <div className="ip-sub-row">
      <button className="inspector-button vc-sub-primary" onClick={() => addStandaloneSubtitle()}>
        <Plus size={14}/>添加字幕 (T)
      </button>
      <button className="inspector-button" disabled={trackCount >= 6}
        title={trackCount >= 6 ? '已达到 6 条字幕轨上限' : '新增一条独立字幕轨道'} onClick={() => addSubtitleTrack()}>
        <Plus size={14}/>字幕轨
      </button>
    </div>
    {line ? <section>
      <div className="ip-sub-row">
        <h3>{trackName} · 字幕编辑{locked && '（已锁定）'}</h3>
        <div className="inspector-actions">
          <button onClick={() => duplicateSubtitle(line.id)} disabled={locked}
            aria-label="复制此条字幕" title="复制此条字幕"><Copy size={14}/></button>
          <button onClick={() => deleteSubtitleOnly(line.id)} disabled={locked}
            aria-label="仅删除此条字幕" title="仅删除此条字幕（保留画面）"><Trash2 size={14}/></button>
        </div>
      </div>
      <fieldset disabled={locked} className="ip-sub-fields">
        <textarea rows={2} aria-label="字幕正文" value={line.text} onChange={e => updateSubtitleText(line.id, e.target.value)}
          placeholder="输入字幕内容" />
        <input aria-label="副字幕" value={line.secondary_text ?? ''} onChange={e => updateSubtitleSecondaryText(line.id, e.target.value)}
          placeholder="第二行字幕或译文（可选）" />
        <div className="ip-sub-timing">
          <label>轨道
            <select value={track} aria-label="字幕所属轨道"
              onChange={e => moveSubtitleOnTimeline(line.id, start, end, Number(e.target.value))}>
              {Array.from({ length: trackCount }, (_, i) =>
                <option key={i} value={i} disabled={Boolean(trackLocks['T' + (i + 1)])}>T{i + 1}</option>)}
            </select>
          </label>
          <label>开始 (秒)
            <NumberField name="字幕开始时间" min={0} step={0.01} value={Number(start.toFixed(3))}
              commit={n => moveSubtitleOnTimeline(line.id, n, n + duration)} />
          </label>
          <label>时长 (秒)
            <NumberField name="字幕时长" min={0.15} step={0.01} value={Number(duration.toFixed(3))}
              commit={n => moveSubtitleOnTimeline(line.id, start, start + n)} />
          </label>
        </div>
      </fieldset>
    </section> : <section>
      {atHead.length > 0 ? <>
        <h3>播放头处的字幕</h3>
        {atHead.map(s => <button key={s.id + ':' + s.clip_id} className="ip-sub-jump" onClick={() => selectSubtitle(s.id)}>
          T{s.track_index+1} · {s.text || '空字幕'}
        </button>)}
      </> : <p className="inspector-note">选择字幕编辑文字，或按 T 在播放头处添加。</p>}
    </section>}

    <section>
      <div className="ip-sub-row">
        <h3>{line ? '字幕样式' : '全局字幕样式'}</h3>
        {override && Object.keys(override).length > 0 &&
          <button className="ip-inherit" onClick={reset} disabled={locked} title={'清除' + labels[scope] + '独立样式'}>
            <RotateCcw size={13}/>恢复继承
          </button>}
      </div>
      {line && <div role="group" aria-label="字幕样式作用范围" className="inspector-choice">
        {(['line', 'track', 'global'] as const).map(key => <button key={key} aria-pressed={scope === key}
          onClick={() => setScope(key)}>{labels[key]}</button>)}
      </div>}
      {scope !== 'line' && <p className="inspector-note">
        {scope === 'global' ? '更改所有轨道的默认样式，独立设置优先。' : '更改 ' + trackName + ' 的默认样式，单条设置优先。'}
      </p>}
      <fieldset key={scope} disabled={scope !== 'global' && locked} className="ip-sub-fields">
        <label className="ip-sub-value">
          <span>字号</span><small>{source('font_size')}</small>
          <NumberField name="字幕字号" min={16} max={96} value={style.font_size} commit={font_size => apply({font_size})} />
          <span>px</span>
        </label>
        <label className="ip-sub-value">
          <span>垂直位置</span><small>{source('pos_y')}</small>
          <NumberField name="字幕垂直位置" min={5} max={96} value={Math.round(style.pos_y*100)} commit={n => apply({pos_y:n/100})} />
          <span>%</span>
        </label>
        <label className="ip-sub-value">
          <span>字色</span><small>{source('color')}</small>
          <input type="color" aria-label="字幕字色" value={style.color} onChange={e => apply({color:e.target.value})}/>
        </label>
        <div className="ip-presets" role="group" aria-label={labels[scope] + '字幕预设'}>
          {presets.map(p => <button key={p.id} aria-pressed={style.preset === p.id} onClick={() => {
            // A preset should not lock inherited size, position or animation to their current values.
            const {preset, color, outline_color, outline_width, bg_enabled, bg_color} = applySubtitlePreset(p.id,style)
            apply({preset, color, outline_color, outline_width, bg_enabled, ...(bg_enabled ? {bg_color} : {})})
          }}>{p.label}</button>)}
        </div>
      </fieldset>
    </section>
  </div>
}
