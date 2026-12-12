import React from 'react'
import type { MaskSettings, PenPoint } from '../types'
import { evaluateMaskAtLocalTime } from '../utils/maskKeyframes'

const clamp = (v: number) => Math.min(1, Math.max(0, v))
const xy = (x: number, y: number) => (1000*x).toFixed(2) + ' ' + (1000*y).toFixed(2)
export const starterPen = (): PenPoint[] => [[.22,.22],[.78,.22],[.78,.78],[.22,.78]].map(([x,y]) => ({x,y,dx:0,dy:0}))

function pathData(points: PenPoint[]) {
  if (points.length < 3) return ''
  return 'M' + xy(points[0].x,points[0].y) + points.map((p,i) => {
    const q = points[(i+1)%points.length]
    return ' C' + xy(p.x+p.dx,p.y+p.dy) + ' ' + xy(q.x-q.dx,q.y-q.dy) + ' ' + xy(q.x,q.y)
  }).join('') + ' Z'
}

// Keep this mask in output canvas coordinates so moving the video under it works
// the same way for a full-frame clip and an overlay.
export function penLayer(mask: MaskSettings | undefined, localTime: number, zIndex: number,
  aspect: string | undefined, enabled = true): React.CSSProperties {
  if (!enabled || mask?.type !== 'pen') return {display:'contents'}
  const ev = evaluateMaskAtLocalTime(mask, localTime)
  const path = pathData(ev.points || [])
  if (!path) return {display:'contents'}
  const ratio = aspect === '9:16' ? 9/16 : aspect === '4:3' ? 4/3 : 16/9
  const blur = 150*ev.feather
  const outside = ev.invert ? 'M-1000 -1000H2000V2000H-1000Z ' : ''
  const filter = blur ? '<filter id="f" x="-1" y="-1" width="3" height="3"><feGaussianBlur stdDeviation="' +
      blur / Math.max(1,ratio) + ' ' + blur * Math.min(1,ratio) + '"/></filter>' : ''
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000" viewBox="0 0 1000 1000" preserveAspectRatio="none">' +
    filter + '<path fill="white" fill-rule="evenodd" ' + (blur ? 'filter="url(#f)" ' : '') + 'd="' + outside + path + '"/></svg>'
  return {position:'absolute', inset:0, zIndex, maskImage:'url("data:image/svg+xml,'+encodeURIComponent(svg)+'")', maskSize:'100% 100%'}
}

type PenProps = {
  mask: MaskSettings
  start: () => void
  change: (p: Partial<MaskSettings>) => void
}
export function PenEditor({ mask, start, change }: PenProps) {
  const pts = mask.points || []
  const lockedCount = !!mask.keyframes?.length
  const place = (i: number, p: PenPoint) => change({points: pts.map((v,j) => i===j ? p : v)})
  const drag = (e:React.MouseEvent, i:number, dir:number) => {
    e.preventDefault()
    e.stopPropagation()
    const rect = e.currentTarget.closest('svg')!.getBoundingClientRect()
    const p = pts[i]
    if (e.altKey && dir === 0) {
      start()
      const q = pts[(i+1)%pts.length], r = pts[(i+pts.length-1)%pts.length]
      place(i, Math.hypot(p.dx,p.dy) > 0.001 ? {...p,dx:0,dy:0} : {...p,dx:(q.x-r.x)/6,dy:(q.y-r.y)/6})
      return
    }
    if (e.button !== 0) return
    start()
    const move = (m: MouseEvent) => {
      const x = clamp((m.clientX-rect.left)/rect.width), y = clamp((m.clientY-rect.top)/rect.height)
      place(i, dir ? {...p, dx:dir*(x-p.x), dy:dir*(y-p.y)} : {...p,x,y})
    }
    const stop = () => {
      window.removeEventListener('mousemove',move)
      window.removeEventListener('mouseup',stop)
      window.removeEventListener('blur',stop)
    }
    window.addEventListener('mousemove',move)
    window.addEventListener('mouseup',stop)
    window.addEventListener('blur',stop)
  }
  return <svg aria-label="钢笔蒙版画布" className="absolute inset-0 w-full h-full z-40 cursor-crosshair"
    viewBox="0 0 1000 1000" preserveAspectRatio="none"
    onDoubleClick={e => e.stopPropagation()} onContextMenu={e => e.preventDefault()}
    onMouseDown={e => {
      e.preventDefault()
      e.stopPropagation()
      if (lockedCount || pts.length >= 64 || e.button !== 0) return
      const rect = e.currentTarget.getBoundingClientRect()
      const x = clamp((e.clientX-rect.left)/rect.width), y = clamp((e.clientY-rect.top)/rect.height)
      let segment = 0, best = Infinity
      pts.forEach((p,i) => {
        const q = pts[(i+1)%pts.length], vx=q.x-p.x, vy=q.y-p.y
        const t=clamp(((x-p.x)*vx+(y-p.y)*vy)/(vx*vx+vy*vy || 1))
        const dist=Math.hypot(x-p.x-t*vx,y-p.y-t*vy)
        if (dist < best) { segment=i; best=dist }
      })
      start()
      change({points:[...pts.slice(0,segment+1),{x,y,dx:0,dy:0},...pts.slice(segment+1)]})
    }}>
    <path d={pathData(pts)} stroke="#00e7e0" fill="none" strokeWidth="2" vectorEffect="non-scaling-stroke"/>
    {pts.map((p,i) => <g key={i}>
      {Math.hypot(p.dx,p.dy)>.001 && [-1,1].map(dir =>
        <g key={dir}>
          <line x1={1000*p.x} y1={1000*p.y} x2={1000*(p.x+p.dx*dir)} y2={1000*(p.y+p.dy*dir)}
            stroke="#fde68a" strokeWidth="1" vectorEffect="non-scaling-stroke"/>
          <circle cx={1000*(p.x+p.dx*dir)} cy={1000*(p.y+p.dy*dir)} r={10} fill="#facc15"
            className="cursor-move" onMouseDown={e=>drag(e,i,dir)}/>
        </g>)}
      <circle cx={1000*p.x} cy={1000*p.y} r={12} stroke="#10151c" strokeWidth="2" fill="#00e7e0"
        className="cursor-move" onMouseDown={e=>drag(e,i,0)}
        onContextMenu={e=>{
          e.preventDefault()
          if (!lockedCount && pts.length>3) { start(); change({points:pts.filter((_,j)=>j!==i)}) }
        }}>
        <title>拖动锚点，Alt 单击切换曲线，右键删除</title>
      </circle>
    </g>)}
  </svg>
}
