import React, { useEffect, useRef, useState } from 'react'
import { LeftPanel } from './LeftPanel'
import { PreviewPlayer } from './PreviewPlayer'
import { InspectorPanel } from './InspectorPanel'
import { Timeline } from './Timeline'
import { useEditorStore } from '../store/editorStore'
import { useWorkspace, type Axis } from '../store/workspaceStore'
import { focusWorkspace } from './WorkspaceMenu'
import { PanelLeftOpen, PanelRightOpen } from 'lucide-react'

type Dimensions = Record<Axis, number>
const limit = (v:number, low:number, high:number) => Math.max(low, Math.min(high,v))

export function EditingWorkspace({ importButton }: { importButton: React.RefObject<HTMLButtonElement> }) {
  const {layout, panels, setPanels} = useWorkspace()
  const saved = panels[layout]
  const [viewport, setViewport] = useState({w: window.innerWidth, h: window.innerHeight})
  const drag = useRef<{axis:Axis; start:number; initial:number} | null>(null)
  useEffect(() => {
    const resize = () => setViewport({ w: window.innerWidth, h: window.innerHeight })
    window.addEventListener('resize',resize)
    return () => window.removeEventListener('resize',resize)
  },[])
  const projectId = useEditorStore(s=>s.project?.id)
  useEffect(() => {
    const current = useWorkspace.getState().layout
    if (current !== 'edit' && projectId) focusWorkspace(current)
  }, [projectId])
  const { w,h } = viewport
  const leftMax = Math.max(314, Math.min(550, w*.32))
  const rightMax = Math.max(279, Math.min(455, w*(saved.hideLibrary ? .36 : .266)))
  const bottomMax = Math.max(215, h-418)
  const sizes:Dimensions = {
    library: limit(saved.library ?? limit(w*.26,320,428), 310, leftMax),
    settings: limit(saved.settings ?? limit(w*.222,282,364), 278, rightMax),
    timeline: limit(saved.timeline ?? limit(h*.352,270,414), 215, bottomMax),
  }
  const set = (axis:Axis, value?:number) => {
    const next = value === undefined ? undefined : Math.round(axis === 'library' ? limit(value,310,leftMax)
      : axis === 'settings' ? limit(value,278,rightMax) : limit(value,215,bottomMax))
    setPanels({[axis]:next})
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
  return <div className="vc-edit" data-layout={layout}>
    <main className="vc-upper">
      <div className="vc-library" hidden={saved.hideLibrary} style={{width:sizes.library}}><LeftPanel importButton={importButton}/></div>
      {saved.hideLibrary ? <button className="vc-unfold" title="展开素材栏" aria-label="展开素材栏"
        onClick={()=>setPanels({hideLibrary:false})}><PanelLeftOpen size={15}/></button> : divider('library','素材栏宽度')}
      <PreviewPlayer onImport={()=>{
        setPanels({hideLibrary:false})
        useEditorStore.getState().setLeftTab('media')
        importButton.current?.click()
      }}/>
      {saved.hideSettings ? <button className="vc-unfold" title="展开属性栏" aria-label="展开属性栏"
        onClick={()=>setPanels({hideSettings:false})}><PanelRightOpen size={15}/></button> : divider('settings','属性栏宽度')}
      <div className="vc-settings" hidden={saved.hideSettings} style={{width:sizes.settings}}><InspectorPanel/></div>
    </main>
    {divider('timeline','时间线高度')}
    <div className="vc-timeline" style={{height:sizes.timeline}}><Timeline/></div>
  </div>
}
