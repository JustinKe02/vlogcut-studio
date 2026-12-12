import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { Check, Hand, Minus, Plus, Ruler, ZoomIn } from 'lucide-react'
import { useEditorStore } from '../store/editorStore'
import { boundPan, levels, type Axis, type Guide } from '../utils/monitorView'
import './MonitorView.css'

export function ViewMenu() {
  const view = useEditorStore(s => s.monitorView)
  const update = useEditorStore(s => s.updateMonitorView)
  const zoom = useEditorStore(s => s.zoomMonitor)
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    function outside(e: PointerEvent) {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape') { e.preventDefault(); setOpen(false) }
    }
    window.addEventListener('pointerdown', outside)
    window.addEventListener('keydown', escape, true)
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', escape, true) }
  }, [open])

  const toggle = (field: 'rulers'|'guides'|'lockGuides'|'safeArea'|'grid', label: string, key = '') =>
    <button role="menuitemcheckbox" aria-checked={view[field]} onClick={() => update({ [field]: !view[field] })}>
      {view[field] ? <Check/> : <span/>}<span>{label}</span>{key && <kbd>{key}</kbd>}
    </button>
  return <div className="vc-view-menu" ref={ref}>
    <button title="预览缩放、标尺与参考线" aria-label="预览缩放、标尺与参考线" aria-expanded={open}
      aria-pressed={open || view.scale !== 1 || view.guides || view.rulers || view.grid || view.safeArea}
      onClick={() => setOpen(!open)}>
      {view.rulers ? <Ruler/> : <ZoomIn/>}
      <span>{view.scale === 1 ? '适应' : Math.round(view.scale*100)+'%'}</span>
    </button>
    {open && <div role="menu" className="vc-view-card" aria-label="预览辅助">
      <div className="vc-view-zoom">
        <button aria-label="缩小预览" disabled={view.scale === levels[0]} onClick={() => zoom(-1)}><Minus/></button>
        <output>{Math.round(view.scale*100)}%</output>
        <button aria-label="放大预览" disabled={view.scale === levels[levels.length - 1]} onClick={() => zoom(1)}><Plus/></button>
        <button onClick={() => zoom(0)} title="Alt+Shift+Z">适应窗口</button>
        <button title="平移画面，也可按住中键拖动" aria-label="平移画面" disabled={view.scale<=1}
          aria-pressed={view.hand} onClick={() => update({hand:!view.hand})}><Hand/></button>
      </div>
      {toggle('rulers','显示标尺','Ctrl+Alt+R')}
      {toggle('guides','显示参考线','Ctrl+;')}
      {toggle('lockGuides','锁定参考线')}
      {toggle('grid','三分网格')}
      {toggle('safeArea','画面和标题安全区')}
      <div className="vc-view-actions">
        <button disabled={view.lockGuides} onClick={() => update({ guides:true, lines:[{axis:'x',position:.5},{axis:'y',position:.5}] })}>居中参考线</button>
        <button disabled={!view.lines.length || view.lockGuides} onClick={() => update({lines:[]})}>清除参考线</button>
      </div>
      <p>从标尺拖出参考线，双击线条删除。按住 Alt 拖动画面可暂时取消吸附。</p>
    </div>}
  </div>
}

type Drag = { kind:'pan'; x:number; y:number; baseX:number; baseY:number }
  | { kind:'line'; index:number; line:Guide; before:Guide[] }

export function MonitorViewport({ picture, children }: {
  picture: RefObject<HTMLDivElement | null>; children: ReactNode
}) {
  const view = useEditorStore(s => s.monitorView)
  const update = useEditorStore(s => s.updateMonitorView)
  const zoom = useEditorStore(s => s.zoomMonitor)
  const selecting = useEditorStore(s => !!(s.trackPointPickMode || s.removalBoxPickMode))
  const crop = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<Drag>()
  const [size, setSize] = useState({w:0,h:0,vw:0,vh:0})
  const editable = view.rulers && !view.lockGuides && !selecting && !view.hand
  useEffect(() => {
    const frame = picture.current
    const container = crop.current
    if (!frame || !container) return
    const observer = new ResizeObserver(() => {
      const w=frame.offsetWidth, h=frame.offsetHeight, vw=container.offsetWidth, vh=container.offsetHeight
      setSize(s => w === s.w && h === s.h && vw === s.vw && vh === s.vh ? s : {w,h,vw,vh})
    })
    observer.observe(frame)
    observer.observe(container)
    const wheel = (e:WheelEvent) => {
      if ((!e.ctrlKey && !e.metaKey) || !e.deltaY) return
      e.preventDefault()
      const rect = frame.getBoundingClientRect()
      if (rect.width && rect.height) zoom(e.deltaY < 0 ? 1 : -1, {
        x:(e.clientX-rect.left)/rect.width, y:(e.clientY-rect.top)/rect.height,
      })
    }
    container.addEventListener('wheel',wheel,{passive:false})
    return () => { observer.disconnect(); container.removeEventListener('wheel',wheel) }
  }, [picture, zoom])

  const position = (axis:Axis, at:number) => {
    const horizontal = axis === 'x'
    const n = horizontal ? size.w : size.h
    const length = horizontal ? size.vw : size.vh
    return length/2 + ((horizontal ? view.panX : view.panY) + view.scale*(at-.5))*n
  }

  function startLine(e:React.PointerEvent, axis:Axis, index = -1) {
    if (e.button !== 0 || view.lockGuides || selecting) return
    e.stopPropagation()
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    setDrag({kind:'line', index, line:{axis,position:-1}, before:view.lines})
  }
  function move(e: React.PointerEvent) {
    if (!drag || !picture.current) return
    const rect = picture.current.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    if (drag.kind === 'pan') {
      update({
        panX:boundPan(drag.baseX + (e.clientX-drag.x)*view.scale/rect.width, view.scale),
        panY:boundPan(drag.baseY + (e.clientY-drag.y)*view.scale/rect.height, view.scale),
      })
    } else {
      const axis = drag.line.axis
      const value = axis === 'x' ? (e.clientX-rect.left)/rect.width : (e.clientY-rect.top)/rect.height
      let next = Math.round(value*1000)/1000
      if (!e.altKey) for (const tick of [1/3,.5,2/3]) {
        if (Math.abs(value-tick)*(axis === 'x' ? rect.width : rect.height) < 5) next = tick
      }
      setDrag({...drag, line:{axis,position:next}})
    }
  }
  function end() {
    if (drag?.kind === 'line' && drag.line.position !== -1) {
      const lines = drag.before.filter((_,i) => i !== drag.index)
      if (drag.line.position > 0 && drag.line.position < 1 &&
        !lines.some(g => g.axis === drag.line.axis && Math.abs(g.position-drag.line.position)<.001)) lines.push(drag.line)
      update({lines, guides:true})
    }
    setDrag(undefined)
  }

  function ruler(axis: Axis) {
    const step = (axis === 'x' ? size.w : size.h)*view.scale < 360 ? 20 : 10
    return <div className={'vc-ruler vc-ruler-'+axis} data-axis={axis}
      title={view.lockGuides ? '参考线已锁定' : axis === 'x' ? '向下拖出水平参考线' : '向右拖出垂直参考线'}
      onPointerDown={e => startLine(e,axis==='x' ? 'y' : 'x')}>
      {Array.from({length:51},(_,i) => {
        const at = position(axis,i/50)
        return <i key={i} style={axis==='x'?{left:at}:{top:at}}>{(2*i)%step===0 ? (i*2 + '%') : ''}</i>
      })}
    </div>
  }

  const lengthX = size.w*view.scale, lengthY = size.h*view.scale
  const dragLine = drag?.kind === 'line' ? drag : undefined
  const pan = view.hand && !selecting
  return <div className="vc-view" data-rulers={view.rulers} data-drag={drag?.kind}
    onPointerMove={move} onPointerUp={end} onPointerCancel={() => setDrag(undefined)}
    style={{ '--vc-zoom':view.scale, '--vc-pan-x':view.panX * 100+'%', '--vc-pan-y':view.panY * 100+'%' } as CSSProperties}>
    <div ref={crop} className="vc-view-crop" data-pan={pan}
      onPointerDownCapture={e => {
        if (view.scale <= 1 || (e.button !== 1 && !(e.button === 0 && pan))) return
        e.stopPropagation()
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        setDrag({kind:'pan', x:e.clientX, y:e.clientY, baseX:view.panX, baseY:view.panY})
      }}
      onDoubleClickCapture={e => { if (pan) { e.stopPropagation(); zoom(0) } }}>
      {children}
      <div aria-hidden className="vc-view-overlay" style={{
        left:position('x',0), top:position('y',0), width:lengthX, height:lengthY,
      }}>
        {view.safeArea && <><i className="vc-safe-picture"/><i className="vc-safe-title"/></>}
        {view.grid && <i className="vc-thirds"/>}
        {view.guides && view.lines.map(({axis,position},i) =>
          <div key={i} data-guide-axis={axis} className={'vc-guide vc-guide-'+axis} data-edit={editable}
            style={{[axis==='x'?'left':'top']:position*100+'%', opacity:dragLine?.index === i ? 0 : 1}}
            onPointerDown={e => startLine(e,axis,i)}
            onDoubleClick={e => { e.stopPropagation(); if (editable) update({lines:view.lines.filter((_,j) => i!==j)}) }}
            title={Math.round(position*1000)/10+'% · 拖动调整，双击删除'}/>)}
        {dragLine && <div className={'vc-guide vc-guide-'+dragLine.line.axis}
          style={{[dragLine.line.axis==='x'?'left':'top']:dragLine.line.position*100+'%'}}>
          <span>{(100*dragLine.line.position).toFixed(1)}%</span>
        </div>}
      </div>
    </div>
    {view.rulers && <>{ruler('x')}{ruler('y')}</>}
  </div>
}
