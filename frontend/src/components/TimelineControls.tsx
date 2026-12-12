import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, Ellipsis, Pin, PinOff, RotateCcw, Rows3, X } from 'lucide-react'
import { removalBlocked } from '../utils/timelineView'
import { useEditorStore } from '../store/editorStore'

const preferenceKey = 'vlogcut.timeline.view.v1'
const extraTools = ['splitAll', 'freeze', 'flip', 'rotate', 'crop', 'adjust', 'marker', 'silence'] as const
type Tool = typeof extraTools[number]
type RowHeight = 'compact' | 'auto' | 'large'
type Preferences = { pinned: Tool[]; height: RowHeight }
const defaults: Preferences = { pinned: ['crop', 'marker', 'adjust'], height: 'auto' }
const maxPinned = 4

function readPreferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(preferenceKey) || 'null')
    if (Array.isArray(saved?.pinned)) return {
      pinned: extraTools.filter(id => saved.pinned.includes(id)).slice(0, maxPinned),
      height: saved.height === 'compact' || saved.height === 'large' ? saved.height : 'auto',
    }
  } catch { /* optional preference */ }
  return defaults
}

export function useTimelinePreferences() {
  const [preferences, update] = useState(readPreferences)
  function save(next: Preferences) {
    update(next)
    try {
      localStorage.setItem(preferenceKey, JSON.stringify(next))
    } catch {
      useEditorStore.getState().showToast('无法将时间线偏好保存到本机，本次设置仍生效', 'info')
    }
  }
  return { preferences, save }
}

type Action = {
  icon: ReactNode; label: string; run: () => void; title?: string; shortcut?: string
  pressed?: boolean; disabled?: boolean
}

function Popup({ title, children, close }: {
  title: string; children: ReactNode; close: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} className="tl-options" aria-label={title} onCancel={close}
    onClick={e => { if (e.target === e.currentTarget) close() }}>
    <div>
      <header><h2>{title}</h2><button type="button" className="vc-btn" onClick={close} aria-label="关闭"><X size={16} /></button></header>
      {children}
    </div>
  </dialog>
}

export function TimelineTools({ actions, preferences, save }: {
  actions: Record<Tool, Action>
} & ReturnType<typeof useTimelinePreferences>) {
  const [open, setOpen] = useState(false)
  const { pinned, height } = preferences
  function action(id: Tool, inPanel: boolean) {
    const item = actions[id]
    return <button key={id} aria-label={item.label} aria-pressed={item.pressed} disabled={item.disabled}
      title={item.title || (item.shortcut ? item.label + ' (' + item.shortcut + ')' : item.label)}
      onClick={() => {
        if (inPanel) setOpen(false)
        item.run()
      }}>
      {item.icon}
      <span className={inPanel ? undefined : 'tl-label'}>{item.label}</span>
      {inPanel && item.shortcut && <kbd>{item.shortcut}</kbd>}
    </button>
  }
  return <>
    {extraTools.filter(id => pinned.includes(id)).map(id => action(id, false))}
    <button aria-label="时间线显示和工具设置" aria-expanded={open} aria-haspopup="dialog"
      title="更多剪辑工具、固定常用按钮与轨道高度" onClick={() => setOpen(true)}>
      <span>更多</span><ChevronDown size={14} />
    </button>
    {open && <Popup title="时间线显示和工具设置" close={() => setOpen(false)}>
      <div className="tl-row-options" role="group" aria-label="轨道高度">
        <Rows3 size={16} />轨道高度
        {(['compact', 'auto', 'large'] as const).map((value, i) => <button key={value}
          aria-pressed={value === height} onClick={() => save({ ...preferences, height: value })}>
          {['紧凑', '自动', '加高'][i]}
        </button>)}
      </div>
      <p>点击工具直接使用，点击图钉固定到工具栏。已固定 {pinned.length} / {maxPinned} 项</p>
      <div className="tl-tool-list">
        {extraTools.map(id => {
          const on = pinned.includes(id)
          const label = (on ? '取消固定' : '固定') + actions[id].label
          const full = !on && pinned.length >= maxPinned
          return <div key={id}>
            {action(id, true)}
            <button className="tl-pin" aria-label={label} aria-pressed={on} disabled={full}
              title={full ? '先取消固定一个工具' : label}
              onClick={() => save({ height, pinned: on ? pinned.filter(x => x !== id) : [...pinned, id] })}>
              {on ? <Pin size={15} /> : <PinOff size={15} />}
            </button>
          </div>
        })}
      </div>
      <footer>
        <button className="vc-btn" onClick={() => save(defaults)}><RotateCcw size={14} />恢复默认</button>
        <button className="vc-primary" onClick={() => setOpen(false)}>完成</button>
      </footer>
    </Popup>}
  </>
}

export function TrackOptions({ track, count, remove }: {
  track: string; count: number; remove: () => void
}) {
  const [open, setOpen] = useState(false)
  const locks = useEditorStore(s => s.trackLocks)
  const reason = removalBlocked(track, locks)
  const title = track + ' 轨道选项'
  return <>
    <button className="tl-track-menu" aria-label={title} title={reason || title} aria-haspopup="dialog"
      disabled={!!reason} onClick={() => setOpen(true)}><Ellipsis size={15} /></button>
    {open && <Popup title={title} close={() => setOpen(false)}>
      <p>{count ? '将从时间线移除 ' + track + ' 和轨内 ' + count + ' 个片段。原始素材会保留。'
        : track + ' 是空轨道。移除后其余轨道将依次编号。'}可用 Ctrl+Z 撤销。</p>
      {reason && <p role="alert">{reason}</p>}
      <footer>
        <button className="vc-btn" onClick={() => setOpen(false)}>取消</button>
        <button className="vc-btn tl-remove" disabled={!!reason} onClick={() => { setOpen(false); remove() }}>
          移除 {track}{count > 0 && ' 及 ' + count + ' 个片段'}
        </button>
      </footer>
    </Popup>}
  </>
}
