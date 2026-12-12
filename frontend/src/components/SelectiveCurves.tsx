import { useId, useRef, useState, type PointerEvent } from 'react'
import { RotateCcw } from 'lucide-react'
import type { ColorSettings, SelectiveChannel, ToneCurvePoint } from '../types'
import { SELECTIVE_CHANNELS, curveSampler } from '../utils/curveTable'

type Point = ToneCurvePoint
type Props = {
  color: ColorSettings
  snapshot: () => void
  change: (patch: Partial<ColorSettings>, skip?: boolean) => void
}
const clamp = (value: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, value))
const rounded = (v: number) => Math.round(v*10000)/10000
const channels = Object.keys(SELECTIVE_CHANNELS) as SelectiveChannel[]
const rainbow = ['#ef5555','#eecd4d','#58df81','#4ad9df','#4a76ef','#e260e8','#ef5555']

export function SelectiveCurves({ color, snapshot, change }: Props) {
  const [channel, setChannel] = useState<SelectiveChannel>('hue_sat')
  const [active, setActive] = useState<number | null>(null)
  const id = useId().replace(/:/g, '')
  const drag = useRef<{ index: number; pts: Point[]; snapshot: boolean } | null>(null)
  const hue = channel.startsWith('hue_')
  const colors = hue ? rainbow : channel === 'lum_sat' ? ['#13171d', '#e7ecf3'] : ['#7c848d', '#e44949']
  const defaults = hue ? [0,1/6,2/6,3/6,4/6,5/6] : [0,.25,.5,.75,1]
  const curves = color.selective_curves ?? {}
  const pts = curves[channel]?.length ? curves[channel]! : defaults.map(x => ({x,y:.5}))
  const focus = active != null ? pts[active] : undefined
  const sample = curveSampler(pts, hue)
  const path = Array.from({length:241}, (_,i) => (i+10) + ',' + (110-sample(i/240)*100)).join(' ')
  const position = (event: PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return {
      x: rounded(clamp(((event.clientX-rect.left)/rect.width*260-10)/240)),
      y: rounded(clamp(1-((event.clientY-rect.top)/rect.height*130-10)/100)),
    }
  }
  const store = (next: Point[], skip = false) => {
    const result = {...curves}
    if (next.length) result[channel] = next
    else delete result[channel]
    change({selective_curves:result}, skip)
  }
  const move = (original: Point[], index: number, p: Point, skip = false) => {
    const edge = index === 0 || (!hue && index === original.length-1)
    const lo = (original[index-1]?.x ?? 0)+.01
    const hi = (original[index+1]?.x ?? 1)-.01
    store(original.map((v,i) => i !== index ? v : {x:edge ? v.x : rounded(clamp(p.x,lo,hi)),y:rounded(clamp(p.y))}), skip)
  }
  const remove = (index: number) => {
    if (index === 0 || (!hue && index === pts.length-1) || pts.length <= 2) {
      store(pts.map((p,i) => i === index ? {...p,y:.5} : p))
    } else store(pts.filter((_,i) => i !== index))
    setActive(null)
  }
  const down = (e: PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return
    const p = position(e)
    let i = pts.findIndex(q => Math.abs(q.x-p.x)<.024)
    if (hue && p.x > .985) i = 0
    let next = pts
    const add = i < 0
    if (add) {
      if (pts.length >= 24) return
      next = [...pts, p].sort((a,b) => a.x-b.x)
      i = next.indexOf(p)
      snapshot()
      store(next, true)
    } else if (Math.abs(pts[i].y-p.y) > .08) {
      snapshot()
      next = pts.map((q,j) => i === j ? {...q,y:p.y} : q)
      store(next, true)
    }
    drag.current = {index:i,pts:next,snapshot:next !== pts}
    setActive(i)
    e.currentTarget.focus()
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const display = focus ? (hue ? Math.round(focus.x*360)+'°' : Math.round(focus.x*100)+'%') +
    '   ' + (focus.y > .5 ? '+' : '') + Math.round((focus.y-.5)*(channel === 'hue_hue' ? 180 : 200)) +
    (channel === 'hue_hue' ? '°' : '%') : '单击加点 · 拖动调整 · 右键移除'
  return <section className="rounded-lg border border-[#2b303a] bg-[#1a1d23] p-2.5 space-y-2">
    <div className="flex items-center justify-between">
      <h4 className="text-xs font-semibold">色相和饱和度曲线</h4>
      <button type="button" className="flex gap-1 items-center text-[11px] text-zinc-300"
        onClick={() => { store([]); setActive(null) }} aria-label="重置当前分色曲线">
        <RotateCcw size={12} />重置
      </button>
    </div>
    <select aria-label="分色曲线类型" className="w-full rounded bg-[#111419] p-1.5 text-xs" value={channel}
      onChange={e => { setChannel(e.target.value as SelectiveChannel); setActive(null) }}>
      {channels.map(k => <option key={k} value={k}>{SELECTIVE_CHANNELS[k]}{curves[k]?.some(p => p.y !== .5) ? ' •' : ''}</option>)}
    </select>
    <svg className="w-full block cursor-crosshair rounded bg-[#0e1115] focus-visible:outline focus-visible:outline-teal-300"
      style={{height:140,touchAction:'none'}} role="group" tabIndex={0} aria-label="分色曲线控制点"
      viewBox="0 0 260 130" preserveAspectRatio="none" onPointerDown={down}
      onPointerMove={e => {
        const d = drag.current
        if (!d) return
        if (!d.snapshot) { snapshot(); d.snapshot = true }
        move(d.pts,d.index,position(e),true)
      }}
      onLostPointerCapture={() => { drag.current = null }}
      onKeyDown={e => {
        if (!focus || active == null) return
        if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); remove(active); return }
        if (!e.key.startsWith('Arrow')) return
        e.preventDefault()
        const step = e.shiftKey ? .05 : .01
        move(pts, active, { x:focus.x + (e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0),
          y:focus.y + (e.key === 'ArrowUp' ? step : e.key === 'ArrowDown' ? -step : 0) })
      }}>
      <defs><linearGradient id={id}>
        {colors.map((c,i) => <stop key={i} offset={i/(colors.length-1)} stopColor={c}/>)}
      </linearGradient></defs>
      <rect x="10" y="10" width="240" height="100" fill={`url(#${id})`} opacity=".085"/>
      <rect x="10" y="114" width="240" height="7" rx="2" fill={`url(#${id})`}/>
      {[0,1,2,3,4].map(i => <path key={i} d={`M10 ${10+25*i}h240 M${10+60*i} 10v100`} stroke="#ffffff20" fill="none"/>)}
      <path d="M10 60h240" stroke="#adb7c2" strokeDasharray="3 4" opacity=".6"/>
      <polyline points={path} fill="none" stroke="#e4f5f6" strokeWidth="1.6" />
      {pts.map((p,i) => <circle key={i} cx={10+240*p.x} cy={110-p.y*100}
        r={i === active ? 4.6 : 3.5} fill={i === active ? '#62e4cb' : '#22282e'} stroke="#edfcfe" strokeWidth="1.5"
        onContextMenu={e => { e.preventDefault(); remove(i) }}/>)}
    </svg>
    <div className="text-[11px] leading-4 text-zinc-400 tabular-nums">{display}</div>
  </section>
}
