import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, X } from 'lucide-react'
import type { AspectRatio, FitMode, ProjectState, TimelineClip } from '../types'
import { aspectNumber, canvasLabels, canvasRatios, canvasSize } from '../utils/canvasAspect'
import { useEditorStore } from '../store/editorStore'
import { clipDuration } from '../utils/timeline'
import { resolveApiUrl } from '../utils/nativeBridge'

function EditDialog({ title, children, close, save, disabled = false }: {
  title: string; children: ReactNode; close: () => void; save: () => void; disabled?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  return <dialog className="tl-edit-dialog" ref={dialog} aria-label={title} onCancel={close}>
    <form onSubmit={e => { e.preventDefault(); if (!disabled) { save(); close() } }}>
      <header><h2>{title}</h2><button type="button" onClick={close} aria-label="关闭"><X size={17} /></button></header>
      {children}
      <footer>
        <button className="vc-btn" type="button" onClick={close}>取消</button>
        <button className="vc-btn tl-edit-confirm" disabled={disabled} type="submit">确定</button>
      </footer>
    </form>
  </dialog>
}

export function AspectVersions({project}:{project:ProjectState}) {
  const [open,setOpen] = useState(false)
  const [chosen,setChosen] = useState<AspectRatio[]>([])
  const [fit,setFit] = useState<FitMode|'keep'>('keep')
  const [subs,setSubs] = useState(true)
  return <>
    <button className="tl-tab-action" aria-label="另建多个画幅版本" title="另建多个画幅版本" onClick={()=>{
      setChosen([])
      setOpen(true)
    }}><ChevronDown size={14}/></button>
    {open && <EditDialog title="另建多个画幅版本" close={()=>setOpen(false)} disabled={!chosen.length}
      save={()=>useEditorStore.getState().createAspectVersions(chosen,fit,subs)}>
      <p>从「{project.active_sequence_name || '当前时间线'}」复制。原时间线保留，每个版本可单独调整。下方为 1080P 输出尺寸。</p>
      <div className="tl-aspects">
        {canvasRatios.map(r=>{
          const {width,height}=canvasSize(r)
          const ratio=aspectNumber(r)
          return <button type="button" key={r} aria-label={'另建 '+r} aria-pressed={chosen.includes(r)}
            onClick={()=>setChosen(a=>a.includes(r) ? a.filter(x=>x!==r) : [...a,r])}>
            <i style={{width:Math.min(29,20*ratio),height:Math.min(22,29/ratio)}}/>
            <span>{r} {canvasLabels[r]}<small>{width}×{height}</small></span>
          </button>
        })}
      </div>
      <label>主轨画面<select aria-label="新版本画面适配" value={fit} onChange={e=>setFit(e.target.value as typeof fit)}>
        <option value="keep">沿用片段设置</option><option value="contain">完整显示</option>
        <option value="cover">居中裁切铺满</option><option value="blur_bg">模糊背景</option>
      </select></label>
      <label>按画幅调整默认字幕高度<input type="checkbox" checked={subs} onChange={e=>setSubs(e.target.checked)}/></label>
      <p>已选 {chosen.length} 个版本。贴纸、画中画和局部特效沿用原位置，请在导出前复查。</p>
    </EditDialog>}
  </>
}

export function EditMarker({ marker, close }: {
  marker: { id: string; color: string; label: string }; close: () => void
}) {
  const [label, setLabel] = useState(marker.label)
  const [color, setColor] = useState(marker.color)
  return <EditDialog title="编辑标记" close={close}
    save={() => useEditorStore.getState().updateMarker(marker.id, label, color)}>
    <label>标记名称<input autoFocus value={label} maxLength={120} onChange={e => setLabel(e.target.value)} /></label>
    <label>标记颜色<input type="color" value={color} onChange={e => setColor(e.target.value)} /></label>
  </EditDialog>
}

export function ReplaceClip({ project, clip, close }: {
  project: ProjectState; clip: TimelineClip; close: () => void
}) {
  const available = project.assets.filter(a => !a.source_missing)
  const [id, setId] = useState(available.find(a => a.id !== clip.asset_id)?.id ?? clip.asset_id)
  const [start, setStart] = useState(0)
  const asset = available.find(a => a.id === id)
  const image = asset?.media_type === 'image'
  const length = clip.source_end - clip.source_start
  const last = (asset?.duration ?? 0) - length
  const valid = !!asset && (image || (Number.isFinite(start) && start >= 0 && start <= last + 0.00001))
  const thumb = asset?.thumbnail_url || asset?.image_url
  const save = () => {
    const st = useEditorStore.getState()
    if (!valid || st.project?.id !== project.id || st.trackLocks[clip.track]) return
    st.mutateProject(p => {
      const item = p.clips.find(c => c.id === clip.id)
      if (!item || item.is_compound) return p
      item.asset_id = id
      item.source_start = image ? 0 : start
      item.source_end = item.source_start + length
      item.is_silence = false
      item.sync_master_id = null
      if (item.audio.mode !== 'original' && !asset.vocals_url && !asset.background_url) item.audio.mode = 'original'
      return p
    })
    st.showToast('已替换片段，保留时间线位置、变速和画面效果', 'success')
  }
  return <EditDialog title="替换片段" close={close} save={save} disabled={!valid || !!project.track_locks?.[clip.track]}>
    <label>工程素材<select aria-label="替换素材" value={id} onChange={e => { setId(e.target.value); setStart(0) }}>
      {available.map(a => <option key={a.id} value={a.id}>{a.name} · {a.media_type === 'image' ? '图片' : a.duration.toFixed(2) + ' 秒'}</option>)}
    </select></label>
    {asset?.proxy_url && !image ? <video key={id} muted controls src={resolveApiUrl(asset.proxy_url)}
      onLoadedMetadata={e => { e.currentTarget.currentTime = start }}
      onSeeked={e => setStart(Math.max(0, Math.min(last, e.currentTarget.currentTime)))} />
      : thumb && <img src={resolveApiUrl(thumb)} alt={asset?.name} />}
    {!image && <label>素材入点（秒）<input type="number" step="any" min={0} max={Math.max(0, last)}
      value={Number.isFinite(start) ? start : ''} onChange={e => setStart(e.target.valueAsNumber)}
      onBlur={e => {
        const video = e.target.form?.querySelector('video')
        if (video && valid && video.readyState > 0) video.currentTime = start
      }} /></label>}
    <p>保留 {clipDuration(clip).toFixed(2)} 秒时间线时长、变速、调色、蒙版及关键帧。原素材绑定的识别字幕和分离音轨请重新检查。</p>
    {!valid && <p role="alert">{!asset ? '请先导入可用的素材。' : last < -0.00001
      ? '素材不足 ' + length.toFixed(2) + ' 秒，请选择较长的视频或图片。'
      : '入点应在 0 到 ' + Math.max(0, last).toFixed(3) + ' 秒之间。'}</p>}
  </EditDialog>
}
