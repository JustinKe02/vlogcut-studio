import React, { useEffect, useRef, useState } from 'react'
import { LeftPanel } from './LeftPanel'
import { PreviewPlayer } from './PreviewPlayer'
import { InspectorPanel } from './InspectorPanel'
import { Timeline } from './Timeline'
import { useEditorStore } from '../store/editorStore'

type Axis = 'library' | 'settings' | 'timeline'
type Dimensions = Record<Axis, number>
const storageKey = 'vlogcut.workspace.sizes.v1'
const limit = (v:number, low:number, high:number) => Math.max(low, Math.min(high,v))

function readSizes(): Partial<Dimensions> {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey) || '{}')
    return Object.fromEntries(Object.entries(data).filter(([k,v]) =>
      ['library','settings','timeline'].includes(k) && Number.isFinite(v)))
  } catch { return {} }
}

export function EditingWorkspace({ importButton }: { importButton: React.RefObject<HTMLButtonElement> }) {
  const [saved, setSaved] = useState(readSizes)
  const [viewport, setViewport] = useState({w: window.innerWidth, h: window.innerHeight})
  const drag = useRef<{axis:Axis; start:number; initial:number} | null>(null)
  useEffect(() => {
    const resize = () => setViewport({ w: window.innerWidth, h: window.innerHeight })
    window.addEventListener('resize',resize)
    return () => window.removeEventListener('resize',resize)
  },[])
  useEffect(() => {
    const id = window.setTimeout(() => {
      try { localStorage.setItem(storageKey, JSON.stringify(saved)) } catch { /* optional preference */ }
    },200)
    return () => window.clearTimeout(id)
  },[saved])
  const { w,h } = viewport
  const leftMax = Math.max(314, Math.min(550, w*.32))
  const rightMax = Math.max(279, Math.min(455, w*.266))
  const bottomMax = Math.max(215, h-418)
  const sizes:Dimensions = {
    library: limit(saved.library ?? limit(w*.26,320,428), 310, leftMax),
    settings: limit(saved.settings ?? limit(w*.222,282,364), 278, rightMax),
    timeline: limit(saved.timeline ?? limit(h*.352,246,414), 215, bottomMax),
  }
  const set = (axis:Axis, value?:number) => {
    const next = value === undefined ? undefined : Math.round(axis === 'library' ? limit(value,310,leftMax)
      : axis === 'settings' ? limit(value,278,rightMax) : limit(value,215,bottomMax))
    setSaved(prev => ({...prev, [axis]:next}))
  }

  const divider = (axis: Axis, label: string) => {
    const horizontal = axis === 'timeline'
    const direction = axis === 'library' ? 1 : -1
    const position = (e:React.PointerEvent) => horizontal ? e.clientY : e.clientX
    return <div className={horizontal ? 'vc-divider vc-row' : 'vc-divider'} role="separator"
      aria-label={label} tabIndex={0} aria-orientation={horizontal ? 'horizontal' : 'vertical'}
      aria-valuemin={axis === 'timeline' ? 215 : axis === 'library' ? 310 : 278}
      aria-valuemax={Math.round(axis === 'timeline' ? bottomMax : axis === 'library' ? leftMax : rightMax)}
      aria-valuenow={Math.round(sizes[axis])} title={'拖动调整'+label+'，双击恢复默认'}
      onDoubleClick={()=>set(axis)}
      onKeyDown={e=>{
        const sign = e.key === (horizontal ? 'ArrowUp' : 'ArrowLeft') ? -1 :
          e.key === (horizontal ? 'ArrowDown' : 'ArrowRight') ? 1 : 0
        if (!sign && e.key !== 'Home') return
        e.stopPropagation()
        e.preventDefault()
        set(axis,sign ? sizes[axis]+sign*direction*12 : undefined)
      }}
      onPointerDown={e=>{
        if (e.button !== 0) return
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = {axis, start:position(e), initial:sizes[axis]}
      }}
      onPointerMove={e=>{
        if (drag.current?.axis !== axis || !e.currentTarget.hasPointerCapture(e.pointerId)) return
        set(axis, drag.current.initial+(position(e)-drag.current.start)*direction)
      }}
      onLostPointerCapture={()=>{drag.current=null}}/>
  }
  return <div className="vc-edit">
    <main className="vc-upper">
      <div className="vc-library" style={{width:sizes.library}}><LeftPanel importButton={importButton}/></div>
      {divider('library','素材栏宽度')}
      <PreviewPlayer onImport={()=>{
        useEditorStore.getState().setLeftTab('media')
        importButton.current?.click()
      }}/>
      {divider('settings','属性栏宽度')}
      <div className="vc-settings" style={{width:sizes.settings}}><InspectorPanel/></div>
    </main>
    {divider('timeline','时间线高度')}
    <div className="vc-timeline" style={{height:sizes.timeline}}><Timeline/></div>
  </div>
}
