import { useRef, type PointerEvent } from 'react'
import { ChevronLeft, ChevronRight, Diamond, RotateCcw } from 'lucide-react'
import { useEditorStore } from '../store/editorStore'
import type { EffectClip, EffectRegion } from '../types'
import { clamp, hasRegion, initialRegion, regionAt, setPosition } from '../utils/effectRegions'
import './EffectRegionEditor.css'

const limit = () => useEditorStore.getState().showToast('每个区域最多放置 48 个位置关键帧', 'info')

function useMotion(effect: EffectClip, time:number) {
  const fps = useEditorStore(s=>s.project?.fps ?? 30)
  const update = useEditorStore(s=>s.updateEffectClip)
  const local = clamp(time-effect.timeline_start,0,effect.duration)
  const raw = effect.region ?? initialRegion()
  const current = regionAt(effect,time)
  function save(region:EffectRegion | null, skip=false) {
    if (!region) return limit()
    update(effect.id,{region},skip)
  }
  return {raw,current,local,update,save,fps}
}

function Range({ title, value, min, max, change }: {
  title:string; value:number; min:number; max:number; change:(v:number,skip:boolean)=>void
}) {
  const pointer = useRef<number>()
  const changed = useRef(false)
  return <label className="vc-region-range">
    <span>{title}</span>
    <input type="range" min={min} max={max} aria-label={title} step=".01" value={value}
      onPointerDown={e => {
        pointer.current = e.pointerId
        e.currentTarget.setPointerCapture(e.pointerId)
        changed.current = false
      }}
      onChange={e => {
        change(e.target.valueAsNumber, pointer.current !== undefined && changed.current)
        changed.current = true
      }}
      onLostPointerCapture={() => { pointer.current = undefined }} />
    <output>{Math.round(value*100)}%</output>
  </label>
}

export function EffectControls({ effect, time }: { effect: EffectClip; time:number }) {
  const { raw, current, local, update, save, fps } = useMotion(effect,time)
  const locked = useEditorStore(s=>s.trackLocks.FX)
  const visible = time >= effect.timeline_start && time < effect.timeline_start+effect.duration
  const seek = (t:number) => {
    const state = useEditorStore.getState()
    state.setIsPlaying(false)
    state.setPreviewMode('timeline')
    state.setSkimmerTime(null)
    state.setPlayhead(effect.timeline_start+clamp(t,0,Math.max(0,effect.duration-.001)))
  }
  const keys = raw.keyframes
  const near = (t:number) => Math.abs(t-local) <= .501/fps
  const keyed = keys.some(k=>near(k.time))
  const prev = keys.filter(k=>k.time < local && !near(k.time)).pop()
  const next = keys.find(k=>k.time > local && !near(k.time))
  return <fieldset className="vc-region-options" disabled={locked}>
    {effect.effect_type !== 'quad' && <Range title="特效强度" min={.05} max={1} value={effect.intensity}
      change={(intensity,skip) => update(effect.id,{intensity},skip)}/>}
    {hasRegion(effect.effect_type) && <>
      <div className="vc-region-heading">
        <strong>作用区域</strong>
        <button title="重置区域和关键帧" onClick={() => save(initialRegion())}><RotateCcw size={12}/>重置</button>
      </div>
      {!visible && <button className="vc-region-jump" onClick={() => seek(0)}>定位到特效开始处</button>}
      <fieldset disabled={!visible}>
        <Range title="区域宽度" min={.04} max={1} value={current.width} change={(width,skip)=>save({...raw,width},skip)} />
        <Range title="区域高度" min={.04} max={1} value={current.height} change={(height,skip)=>save({...raw,height},skip)} />
        <Range title="水平位置" min={0} max={1} value={current.pos_x}
          change={(x,skip)=>save(setPosition(raw,local,x,current.pos_y,fps),skip)}/>
        <Range title="垂直位置" min={0} max={1} value={current.pos_y}
          change={(y,skip)=>save(setPosition(raw,local,current.pos_x,y,fps),skip)}/>
      </fieldset>
      <div className="vc-region-keys">
        <button title="上一位置关键帧" disabled={!prev} onClick={() => prev && seek(prev.time)}><ChevronLeft size={14}/></button>
        <button aria-pressed={keyed} disabled={!visible} onClick={() => {
          if (keyed) save({...raw, pos_x:current.pos_x, pos_y:current.pos_y, keyframes:keys.filter(k=>!near(k.time))})
          else save(setPosition(raw,local,current.pos_x,current.pos_y,fps,true))
        }}>
          <Diamond size={12} fill={keyed ? 'currentColor' : 'none'}/>
          {keyed ? '移除' : '添加'}位置关键帧 · {keys.length}
        </button>
        <button title="下一位置关键帧" disabled={!next} onClick={() => next && seek(next.time)}><ChevronRight size={14}/></button>
      </div>
      <p>在预览里拖动位置和边角。添加首个关键帧后，移动播放头再拖动区域即可记录新位置。大小对整段生效。</p>
    </>}
  </fieldset>
}

type Drag = {start:EffectRegion; x:number; y:number; w:number; h:number; mode:'move'|'resize'; changed:boolean}

export function EffectBox({ effect, time }: { effect:EffectClip; time:number }) {
  const {raw, current, local, save, fps} = useMotion(effect,time)
  const drag = useRef<Drag>()
  function start(e:PointerEvent<HTMLDivElement>) {
    if (e.button!==0) return
    const rect = e.currentTarget.parentElement!.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    e.stopPropagation()
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = {start:current, x:e.clientX, y:e.clientY, w:rect.width,h:rect.height,changed:false,
      mode:(e.target as HTMLElement).tagName === 'I' ? 'resize' : 'move'}
  }
  function move(e:PointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    if (!d.changed && Math.hypot(e.clientX-d.x,e.clientY-d.y)<2) return
    const dx=(e.clientX-d.x)/d.w, dy=(e.clientY-d.y)/d.h
    const data = d.mode==='move' ? setPosition(raw,local,d.start.pos_x+dx,d.start.pos_y+dy,fps)
      : {...raw,width:clamp(d.start.width+2*dx,.04,1), height:clamp(d.start.height+2*dy,.04,1)}
    if (!data) {drag.current=undefined; return limit()}
    save(data,d.changed)
    d.changed=true
  }
  return <div className="vc-effect-box" data-effect={effect.effect_type} title="拖动作用区域"
    style={{left:current.pos_x*100+'%',top:current.pos_y*100+'%',width:current.width*100+'%',height:current.height*100+'%'}}
    onPointerDown={start} onPointerMove={move} onLostPointerCapture={() => {drag.current=undefined}}
    onDoubleClick={e => e.stopPropagation()}>
    <i title="拖动缩放作用区域"/>
  </div>
}
