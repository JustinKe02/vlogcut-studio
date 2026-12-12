import { useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Copy, Trash2 } from 'lucide-react'
import type { ClipKeyframe, KeyframeEasing, TimelineClip } from '../types'
import { useEditorStore } from '../store/editorStore'
import { clipDuration, evaluateClipTransform } from '../utils/timeline'
import { bound, defaultHandles, ease, modes, motionTime, sameFrame, type Handles } from '../utils/motion'
import './MotionGraph.css'

const fields = {
  scale:['缩放',.2,4,.01,1,'%'],pos_x:['水平位置',-1,1,.01,0,'%'],pos_y:['垂直位置',-1,1,.01,0,'%'],
  rotation:['旋转',-360,360,1,0,'°'],opacity:['不透明度',0,1,.01,1,'%'],
} as const
type Axis = keyof typeof fields
const round = (value:number)=>Math.round(value*10000)/10000
const sample = (count:number,fn:(x:number)=>string)=>Array.from({length:count+1},(_,i)=>fn(i/count)).join(' ')

function BezierEditor({frame,update}:{frame:ClipKeyframe;update:(h:Handles,drag?:boolean)=>void}) {
  const drag=useRef<number>()
  const handles=frame.bezier??defaultHandles
  const push=(index:number,value:number,skip=false)=>{
    const next:Handles=[...handles]
    next[index]=round(bound(value,0,1))
    update(next,skip)
  }
  return <div className="vc-bezier">
    <svg viewBox="-10 -10 220 120" aria-label="自定义缓动曲线" onPointerMove={e=>{
      if (drag.current===undefined || !e.currentTarget.hasPointerCapture(e.pointerId)) return
      const {x,y}=new DOMPoint(e.clientX,e.clientY).matrixTransform(e.currentTarget.getScreenCTM()!.inverse())
      const next:Handles=[...handles]
      next[drag.current]=round(bound(x/200,0,1))
      next[drag.current+1]=round(bound(1-y/100,0,1))
      update(next,true)
    }} onLostPointerCapture={()=>{drag.current=undefined}}>
      <path d="M0 0H200V100H0Z M0 50H200 M100 0V100" className="vc-motion-grid"/>
      <path d="M0 100L200 0" className="vc-motion-grid" strokeDasharray="4 4"/>
      <polyline points={sample(80,x=>200*x+','+(100-100*ease(x,'bezier',handles)))} className="vc-motion-line"/>
      {[0,2].map(i=>{
        const x=handles[i]*200,y=(1-handles[i+1])*100
        return <g key={i}>
          <line x1={i ? 200:0} y1={i ? 0:100} x2={x} y2={y} stroke="#f5c172"/>
          <circle cx={x} cy={y} r="6" aria-label={'控制点 '+(i/2+1)} tabIndex={0}
            fill="#efbd74" stroke="#1b2329"
            onPointerDown={e=>{
              if (e.button!==0) return
              useEditorStore.getState().pushUndoSnapshot()
              drag.current=i
              e.currentTarget.ownerSVGElement?.setPointerCapture(e.pointerId)
            }}
            onKeyDown={e=>{
              if (!e.key.startsWith('Arrow')) return
              e.preventDefault()
              const axis=i+Number(e.key==='ArrowUp'||e.key==='ArrowDown')
              push(axis,handles[axis]+(e.key==='ArrowUp'||e.key==='ArrowRight' ? .01:-.01))
            }}/>
        </g>
      })}
    </svg>
    <div className="vc-motion-row">
      <span>拖动手柄调节缓动</span>
      <button onClick={()=>update(defaultHandles)}>重置曲线</button>
    </div>
  </div>
}

export function MotionGraph({clip,fps,playhead}:{clip:TimelineClip;fps:number;playhead:number}) {
  const [axis,setAxis]=useState<Axis>('scale')
  const keys=useMemo(()=>[...(clip.keyframes||[])].sort((a,b)=>a.time-b.time),[clip.keyframes])
  const drag=useRef<{id:string;min:number;range:number;startX:number;startY:number;started:boolean}>()
  const duration=Math.max(1e-6,clipDuration(clip))
  const time=bound(playhead-clip.timeline_start,0,duration)
  const [name,min,max,step,normal,unit]=fields[axis]
  const factor=unit==='%' ? 100 : 1
  const label=(n:number)=>Math.round(n*factor)+unit
  const active=keys.findIndex(k=>sameFrame(k.time,time,fps))
  const selected=keys[active]
  const prev=keys.filter(k=>k.time<time && k!==selected).pop()
  const next=keys.find(k=>k.time>time && k!==selected)
  const points=keys.map(k=>k[axis])
  const pad=axis==='rotation'?15:.15
  const low=Math.max(min,Math.min(normal,...points)-pad)
  const high=Math.min(max,Math.max(normal,...points)+pad)
  const range=Math.max(step,high-low)
  const x=(s:number)=>10+bound(s/duration,0,1)*260
  const y=(v:number)=>98-88*bound((v-low)/range,0,1)
  const curve=useMemo(()=>{
    if (!keys.length) return ''
    const pts=['10,'+y(keys[0][axis])]
    for (let i=0;i<keys.length;i++) {
      const k=keys[i],b=keys[i+1]
      pts.push(x(k.time)+','+y(k[axis]))
      if (!b) break
      if (k.easing==='hold') pts.push(x(b.time)+','+y(k[axis]))
      else if (k.easing!=='linear' && k[axis]!==b[axis]) {
        const steps=Math.ceil(bound((b.time-k.time)*200/duration,3,50))
        for(let j=1;j<steps;j++) {
          const t=j/steps
          pts.push(x(k.time+(b.time-k.time)*t)+','+y(k[axis]+(b[axis]-k[axis])*ease(t,k.easing,k.bezier)))
        }
      }
    }
    pts.push('270,'+y(keys[keys.length-1][axis]))
    return pts.join(' ')
  },[keys,axis,duration,low,range])
  const store=useEditorStore.getState
  const jump=(local:number)=>{
    store().setIsPlaying(false)
    store().setPlayhead(clip.timeline_start+bound(local,0,duration))
  }
  const change=(id:string,patch:Partial<ClipKeyframe>,skip=false)=>{
    store().updateClipKeyframe(clip.id,id,patch,skip)
    if (patch.time!=null) {
      const target=store().project?.clips.find(c=>c.id===clip.id)?.keyframes?.find(k=>k.id===id)
      if (target) jump(target.time)
    }
  }
  const tAt=(left:number,width:number,clientX:number)=>
    motionTime((((clientX-left)/width)*280-10)/260*duration,duration,fps)
  const locked=useEditorStore(s=>s.trackLocks[clip.track])
  if (!keys.length) return <p className="vc-motion-hint">在不同时间调整画面参数，可生成关键帧曲线。</p>
  return <div className="vc-motion" data-locked={locked||undefined}>
    <div className="vc-motion-row">
      <select aria-label="关键帧属性" value={axis} onChange={e=>setAxis(e.target.value as Axis)}>
        {Object.entries(fields).map(([key,[title]])=><option key={key} value={key}>{title}</option>)}
      </select>
      <button title="上一个关键帧" disabled={!prev} onClick={()=>prev && jump(prev.time)}><ChevronLeft size={14}/></button>
      <span>{Math.round(time*fps)} 帧</span>
      <button title="下一个关键帧" disabled={!next} onClick={()=>next && jump(next.time)}><ChevronRight size={14}/></button>
      <b>{label(evaluateClipTransform(clip,time)[axis])}</b>
    </div>
    <svg viewBox="0 0 280 108" className="vc-motion-chart" aria-label={name+'关键帧图表'}
      onPointerDown={e=>{
        if (e.button!==0) return
        const r=e.currentTarget.getBoundingClientRect()
        jump(tAt(r.left,r.width,e.clientX))
      }}
      onPointerMove={e=>{
        const d=drag.current
        if (!d || !e.currentTarget.hasPointerCapture(e.pointerId) || locked) return
        if (!d.started) {
          if (Math.hypot(e.clientX-d.startX,e.clientY-d.startY)<3) return
          store().pushUndoSnapshot()
          d.started=true
        }
        const r=e.currentTarget.getBoundingClientRect()
        const value=d.min+((98-(e.clientY-r.top)*108/r.height)/88)*d.range
        change(d.id,{time:tAt(r.left,r.width,e.clientX),[axis]:round(bound(Math.round(value/step)*step,min,max))},true)
      }} onLostPointerCapture={()=>{drag.current=undefined}}>
      {[10,32,54,76,98].map(v=><path key={v} d={'M10 '+v+'H270'} className="vc-motion-grid"/>)}
      {[10,75,140,205,270].map(v=><path key={v} d={'M'+v+' 10V98'} className="vc-motion-grid"/>)}
      <polyline points={curve} className="vc-motion-line"/>
      <line x1={x(time)} y1="3" x2={x(time)} y2="105" stroke="#f77d69"/>
      {keys.map((k,i)=><circle key={k.id} cx={x(k.time)} cy={y(k[axis])} r={i===active?5:4}
        aria-label={'第 '+(i+1)+' 个画面关键帧'} fill={i===active?'#efbd74':'#49dfd2'} tabIndex={0}
        onPointerDown={e=>{
          if (e.button!==0) return
          e.stopPropagation()
          jump(k.time)
          if (locked) return
          drag.current={id:k.id,min:low,range,startX:e.clientX,startY:e.clientY,started:false}
          e.currentTarget.ownerSVGElement?.setPointerCapture(e.pointerId)
        }}
        onKeyDown={e=>{
          if (e.key==='Enter') { e.preventDefault(); jump(k.time); return }
          if (!e.key.startsWith('Arrow') || locked) return
          e.preventDefault()
          if (e.key==='ArrowRight'||e.key==='ArrowLeft')
            change(k.id,{time:k.time+(e.key==='ArrowRight'?1:-1)/fps})
          else change(k.id,{[axis]:round(bound(k[axis]+step*(e.key==='ArrowUp'?1:-1),min,max))})
        }}><title>{k.time.toFixed(3)} 秒 · {label(k[axis])}</title></circle>)}
    </svg>
    <div className="vc-motion-row vc-motion-chips">
      {keys.map((k,i)=><button key={k.id} aria-pressed={active===i} onClick={()=>jump(k.time)}>{k.time.toFixed(3)}s</button>)}
    </div>
    {selected ? <fieldset disabled={locked}>
      <div className="vc-motion-row">
        <select aria-label="关键帧缓动曲线" value={selected.easing??'ease_in_out'} onChange={e=>
          change(selected.id,{easing:e.target.value as KeyframeEasing})}>
          {Object.entries(modes).map(([mode,label])=><option value={mode} key={mode}>{label}</option>)}
        </select>
        <input aria-label={'关键帧'+name} key={selected.id+axis+selected[axis]} type="number" min={min*factor} max={max*factor}
          step={step*factor} defaultValue={round(selected[axis]*factor)}
          onKeyDown={e=>{if (e.key==='Enter') e.currentTarget.blur()}}
          onBlur={e=>{
            const nextValue=e.target.valueAsNumber/factor
            const value=Number.isFinite(nextValue) ? bound(nextValue,min,max) : selected[axis]
            e.target.value=String(round(value*factor))
            if (Math.abs(value-selected[axis])>.000001) change(selected.id,{[axis]:value})
          }}/>
        <span>{unit}</span>
        <button title="删除当前关键帧" onClick={()=>store().deleteKeyframe(clip.id,selected.id)}><Trash2 size={13}/></button>
      </div>
      {selected.easing==='bezier' && <BezierEditor frame={selected} update={(bezier,drag)=>change(selected.id,{bezier},drag)}/>}
      <p className="vc-motion-hint">{next?'缓动应用到下一个关键帧，拖动圆点调整时间和数值。':'已到最后一个关键帧，新增下一帧后缓动生效。'}</p>
    </fieldset> : <button className="vc-motion-copy" disabled={!prev || locked} onClick={()=>{
      if (!prev) return
      const {scale,pos_x,pos_y,rotation,opacity}=prev
      store().updateClipTransform(clip.id,{scale,pos_x,pos_y,rotation,opacity})
    }}><Copy size={12}/>复制上一帧参数到此处</button>}
  </div>
}
