import {useEffect, useRef, useState} from 'react'
import {ChevronDown, Columns3, LayoutPanelLeft, Monitor, Palette, PanelLeft, PanelRight, RotateCcw, Subtitles} from 'lucide-react'
import {layouts, useWorkspace, type Layout} from '../store/workspaceStore'
import {useEditorStore} from '../store/editorStore'
import {clipDuration, mapSubtitlesToTimeline} from '../utils/timeline'

const icons = { edit: Columns3, preview: Monitor, color: Palette, subtitles: Subtitles }

/** Change the tool context only on a deliberate layout change, never on resize. */
export function focusWorkspace(layout: Layout) {
  const s = useEditorStore.getState()
  if (!s.project) return
  if (layout === 'subtitles') {
    s.setLeftTab('subtitle')
    const active = mapSubtitlesToTimeline(s.project).find(sub => sub.start <= s.playhead && s.playhead < sub.end)
    if (active) s.selectSubtitle(active.id)
    else { s.clearAllSelections(); s.setInspectorTab('subtitle') }
  } else if (layout === 'color') {
    const active = s.project.clips.find(c => c.id === s.selectedClipId)
      ?? s.project.clips.find(c => c.track==='V1' && !c.disabled && c.timeline_start <= s.playhead && s.playhead < c.timeline_start+clipDuration(c))
    if (active) s.selectClip(active.id)
    else s.clearAllSelections()
    s.setInspectorTab('color')
  } else if (layout === 'edit') s.setLeftTab('media')
}

export function WorkspaceMenu({inspecting}: { inspecting: boolean }) {
  const {layout, density, panels, setPanels, setDensity, switchLayout, resetLayout} = useWorkspace()
  const current = panels[layout]
  const [open,setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(()=>{
    if (!open) return
    function away(e:Event) {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    function escape(e:KeyboardEvent) {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
        trigger.current?.focus()
      }
    }
    document.addEventListener('pointerdown',away)
    document.addEventListener('focusin',away)
    document.addEventListener('keydown',escape,true)
    return ()=>{
      document.removeEventListener('pointerdown',away)
      document.removeEventListener('focusin',away)
      document.removeEventListener('keydown',escape,true)
    }
  },[open])
  return <div className="vc-layout" ref={root}>
    <button type="button" ref={trigger} className="vc-btn" aria-label="工作区布局与显示" aria-expanded={open}
      title="工作区布局与显示" onClick={()=>setOpen(!open)}>
      <LayoutPanelLeft size={16}/><span>{inspecting || layout==='edit' ? '布局' : layouts[layout]}</span><ChevronDown size={12}/>
    </button>
    {open && <div className="vc-layout-pop" role="group" aria-label="显示设置">
      {!inspecting && <>
        <h3>工作区布局 <small>各布局自动保存</small></h3>
        <div className="vc-layout-grid">
          {(Object.keys(layouts) as Layout[]).map(id=>{
            const Icon = icons[id]
            return <button key={id} aria-pressed={layout===id} onClick={()=>{
              switchLayout(id)
              focusWorkspace(id)
              setOpen(false)
              trigger.current?.focus()
            }}><Icon size={15}/>{id==='edit' ? '标准剪辑' : layouts[id]}</button>
          })}
        </div>
        <h3>显示面板</h3>
        <div className="vc-layout-grid">
          <button aria-pressed={!current.hideLibrary} onClick={()=>setPanels({hideLibrary:!current.hideLibrary})}><PanelLeft size={16}/>素材栏</button>
          <button aria-pressed={!current.hideSettings} onClick={()=>setPanels({hideSettings:!current.hideSettings})}><PanelRight size={16}/>属性栏</button>
        </div>
      </>}
      <h3>界面密度</h3>
      <div className="vc-layout-grid">
        <button aria-pressed={density==='comfortable'} onClick={()=>setDensity('comfortable')}>舒适</button>
        <button aria-pressed={density==='compact'} onClick={()=>setDensity('compact')}>紧凑</button>
      </div>
      {!inspecting && <button className="vc-layout-reset" onClick={resetLayout}><RotateCcw size={14}/>恢复当前布局默认尺寸与面板</button>}
    </div>}
  </div>
}
