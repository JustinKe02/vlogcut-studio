import { useEffect, useState } from 'react'
import { Plus, Search, Star, X } from 'lucide-react'
import { useEditorStore } from '../store/editorStore'
import type { TransitionType } from '../types'
import { EFFECT_CATALOG, TRANSITION_OPTIONS } from '../utils/timeline'
import { transitionFrame } from '../utils/transitions'
import './EffectLibrary.css'

const key = 'vlogcut.favorite.effects.v1'
function favorites(): string[] {
  try {
    const values = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(values) ? values.filter(value => typeof value === 'string') : []
  } catch { return [] }
}

function Thumbnail({ type }: { type: TransitionType }) {
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState(.46)
  useEffect(() => {
    if (!running || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const start = performance.now()
    const id = window.setInterval(() => setProgress(Math.min(1, ((performance.now() - start) % 1550) / 1200)), 42)
    return () => clearInterval(id)
  }, [running])
  const v = transitionFrame(type, progress)
  return <span className="vc-tr-example" aria-hidden="true" onPointerEnter={() => setRunning(true)}
    onPointerLeave={() => { setRunning(false); setProgress(.46) }}>
    <span style={{ transform: `translate(${v.outgoingX}%,${v.outgoingY}%) scale(${v.outgoingZoom})` }} />
    <span style={{ opacity: v.opacity, maskImage: v.maskUrl && 'url("' + v.maskUrl + '")', maskSize:'100% 100%',
      transform: `translate(${v.incomingX}%,${v.incomingY}%)` }} />
    {(v.fadeWhite > 0 || v.fadeBlack > 0) && <i style={{ opacity: v.fadeWhite || v.fadeBlack, background: v.fadeWhite ? 'white' : 'black' }} />}
    {v.pixelSize > 0 && <i className="vc-tr-pixels" style={{ opacity: Math.min(.9, v.pixelSize*85) }}/>}
  </span>
}

export function EffectLibrary() {
  const [showTransitions, setShowTransitions] = useState(false)
  const [query, setQuery] = useState('')
  const [saved, setSaved] = useState(favorites)
  const [onlySaved, setOnlySaved] = useState(false)
  const [duration, setDuration] = useState(.5)
  const [scope, setScope] = useState<'selected' | 'all'>('selected')
  const update = useEditorStore(s => s.updateClipTransition)
  const filtered = (id: string, ...labels: string[]) =>
    (!onlySaved || saved.includes(id)) && [id, ...labels].join(' ').toLowerCase().includes(query.trim().toLowerCase())
  const items = showTransitions
    ? TRANSITION_OPTIONS.filter(v => v.value !== 'none' && filtered(v.value, v.label))
    : EFFECT_CATALOG.filter(v => filtered(v.type, v.name, v.category, v.desc))
  const count = TRANSITION_OPTIONS.length - 1
  function star(id: string, name: string) {
    const active = saved.includes(id)
    return <button type="button" className="vc-fav" aria-pressed={active} aria-label={(active ? '取消收藏' : '收藏') + name}
      title={active ? '取消收藏' : '收藏'} onClick={() => {
        const next = active ? saved.filter(v => v !== id) : [...saved, id]
        setSaved(next)
        try { localStorage.setItem(key, JSON.stringify(next)) }
        catch { useEditorStore.getState().showToast('本次收藏仅在当前面板中保留', 'info') }
      }}><Star size={13} fill={active ? 'currentColor' : 'none'} /></button>
  }
  return <div className="vc-effects">
    <div className="vc-effects-tabs">
      {['画面特效', '转场'].map((label, index) =>
        <button key={label} aria-pressed={showTransitions === Boolean(index)}
          onClick={() => { setShowTransitions(!!index); setQuery(''); setScope('selected') }}>
          {label}<small>{index ? count : EFFECT_CATALOG.length}</small>
        </button>)}
    </div>
    <div className="vc-effects-filter">
      <label><Search size={13}/><input type="search" value={query} placeholder={showTransitions ? '搜索转场' : '搜索画面特效'}
        aria-label="搜索效果" onChange={e => setQuery(e.target.value)} /></label>
      <button onClick={() => setOnlySaved(!onlySaved)} aria-pressed={onlySaved}>
        <Star size={13} fill={onlySaved ? 'currentColor' : 'none'} />收藏
      </button>
    </div>
    {showTransitions ? <div className="vc-tr-tools">
      <div>
        <select aria-label="转场应用范围" value={scope} onChange={e => setScope(e.target.value as typeof scope)}>
          <option value="selected">所选主轨片段前</option>
          <option value="all">主轨全部接缝</option>
        </select>
        <button title="移除当前范围的转场" onClick={() => update(scope, { type:'none' })}>
          <X size={13}/>移除转场
        </button>
      </div>
      <label>时长<input aria-label="转场默认时长" type="range" min=".1" max="2" step=".1" value={duration}
        onChange={e => setDuration(Number(e.target.value))} /><output>{duration.toFixed(1)} 秒</output></label>
      <p>悬停预览，点击应用。短镜头会自动缩短转场。</p>
    </div> : <p>点击添加到播放头，选中特效片段可调强度。</p>}
    <div className={'vc-effect-list' + (showTransitions ? ' vc-tr-grid' : '')}>
      {items.map(v => 'value' in v ?
        <article key={v.value}>
          <button type="button" aria-label={v.label} onClick={() => update(scope, { type: v.value, duration })}>
            <Thumbnail type={v.value}/><b>{v.label}</b>
          </button>
          {star(v.value,v.label)}
        </article> :
        <article key={v.type}>
          <button type="button" aria-label={v.name} onClick={() => {
            const s = useEditorStore.getState()
            s.addEffectClip(v.type, s.playhead, 4)
          }}>
            <b>{v.name}<small>{v.category}</small></b>
            <p>{v.desc}</p><Plus size={14} />
          </button>
          {star(v.type,v.name)}
        </article>)}
    </div>
    {!items.length && <p role="status">{onlySaved && !query ? '点星标就能在这里找到常用效果。' : '没有匹配的效果。'}</p>}
  </div>
}
