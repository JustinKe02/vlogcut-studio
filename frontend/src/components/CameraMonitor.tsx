import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Grid2X2, Pause, Play, Redo2, StepBack, StepForward, Undo2, X } from 'lucide-react'
import { saveCurrentProject, useEditorStore } from '../store/editorStore'
import type { MediaAsset, ProjectState, TimelineClip } from '../types'
import { alignedBounds, cameraOverlay, cameraSample, type CameraAlignment, type CameraResult } from '../utils/cameraCuts'
import { resolveApiUrl } from '../utils/nativeBridge'
import { stepFrame, syncMediaTime } from '../utils/previewTiming'
import { clipDuration, formatFrameTime } from '../utils/timeline'
import './CameraMonitor.css'

type Camera = { asset: MediaAsset, sync: CameraAlignment | null, error?: string }

// There is just one transport (PreviewPlayer) and one timeline mix. Never
// advance the timeline from a secondary decoder, even when a proxy stalls.
function ProxyView({ asset, master, sync, time, playing, onState }: Camera & {
  master: TimelineClip, time: number | null, playing: boolean, onState: (status: string) => void
}) {
  const video = useRef<HTMLVideoElement>(null)
  const src = resolveApiUrl(asset.proxy_url)
  const running = playing && time !== null
  const speed = master.speed * (sync?.rate ?? 1)
  const stalled = useRef(false)

  useEffect(() => {
    const el = video.current!
    el.muted = true
    el.src = src
    return () => {
      el.pause()
      el.removeAttribute('src')
      el.load()
    }
  }, [src])
  useEffect(() => {
    if (time !== null) syncMediaTime(video.current, time, !playing || stalled.current)
  }, [time, playing])
  useEffect(() => {
    const el = video.current!
    stalled.current = false
    if (!running) {
      el.pause()
      return
    }
    let cancelled = false
    el.playbackRate = Math.max(0.25, Math.min(8, speed))
    el.play().catch(() => { if (!cancelled) stalled.current = true })
    return () => { cancelled = true }
  }, [running, speed, src])

  return <video ref={video} muted playsInline disablePictureInPicture preload="auto"
    style={{ visibility: time === null ? 'hidden' : 'visible' }}
    onLoadedMetadata={e => { if (time !== null) syncMediaTime(e.currentTarget, time, true) }}
    onLoadedData={() => onState('ready')}
    onError={() => onState('error')} />
}

export function CameraMonitor({ project, master, angles, results, onCut, onExit }: {
  project: ProjectState, master: TimelineClip, angles: MediaAsset[], results: Map<string, CameraResult>
  onCut: (asset?: MediaAsset) => string | null, onExit: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [notice, setNotice] = useState('')
  const [loaded, setLoaded] = useState<Record<string, string>>({})
  const playhead = useEditorStore(s => s.playhead)
  const playing = useEditorStore(s => s.isPlaying)
  const canUndo = useEditorStore(s => s.past.length > 0)
  const canRedo = useEditorStore(s => s.future.length > 0)
  const save = useEditorStore(s => s.saveStatus)
  const start = master.timeline_start
  const end = start + clipDuration(master)
  const fps = project.fps || 30
  const lastFrame = Math.max(start, stepFrame(end, -1, fps, end))
  const store = useEditorStore.getState()
  const active = cameraOverlay(project, master, playhead)
  const cameras: Camera[] = [{ asset: project.assets.find(a => a.id === master.asset_id)!, sync: null }]
  for (const asset of angles) {
    const result = results.get(asset.id)
    cameras.push(result && 'sync' in result ? { asset, sync: result.sync }
      : { asset, sync: null, error: result?.error || '未完成同步' })
  }

  const seek = (time: number) => {
    store.setIsPlaying(false)
    store.setSkimmerTime(null)
    store.setPlayhead(Math.min(lastFrame, Math.max(start, time)))
    setNotice('')
  }
  const step = (direction: -1 | 1) => seek(stepFrame(playhead, direction, fps, end))
  const toggle = () => {
    if (!playing && (playhead >= lastFrame || playhead < start)) seek(start)
    store.setIsPlaying(!playing)
  }
  const history = (redo: boolean) => {
    store.setIsPlaying(false)
    if (redo) store.redo()
    else store.undo()
    setNotice('')
  }
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => {
      el.close()
      useEditorStore.getState().setIsPlaying(false)
    }
  }, [])
  useEffect(() => {
    if (playhead < start || playhead >= end) seek(playhead)
  }, [playhead, start, end])

  const locked = project.track_hidden?.V1 ? '请先显示 V1 主轨'
    : project.track_hidden?.V2 || project.track_locks?.V2 ? '请先解锁并显示 V2 轨道' : ''
  const currentId = active?.asset_id ?? master.asset_id
  const currentIndex = cameras.findIndex(c => c.asset.id === currentId)
  const tiles = cameras.map(({ asset, sync, error }, index) => {
    const id = asset.id
    const time = error ? null : cameraSample(master, sync, playhead, asset.duration)
    const range = sync && alignedBounds(master, sync)
    const key = id + '/' + asset.proxy_url
    const unavailable = error || (!asset.proxy_url ? '缺少代理，请在素材库重建'
      : loaded[key] === 'error' ? '代理读取失败，请重建代理' : '')
    const status = unavailable || (time === null ? (range && range.end - range.start < 0.1
      ? '与主机位没有重合' : range && playhead < range.start ? '尚未进入重合区间' : '已离开重合区间')
      : loaded[key] !== 'ready' ? '正在载入代理…' : '')
    const current = currentId === id
    const disabled = locked || status || (current ? '当前画面' : range && range.end - playhead < 0.1 ? '距离收尾不足 0.1 秒' : '')
    const name = String.fromCharCode(65 + index)
    return { asset, id, name, key, sync, time, current, status, disabled, range, unavailable }
  })
  const select = (index: number) => {
    const tile = tiles[index]
    if (!tile) return
    if (tile.disabled) {
      setNotice(tile.current ? '' : tile.disabled)
      return
    }
    const error = onCut(index === 0 ? undefined : tile.asset)
    setNotice(error ?? '')
  }
  const handleKey = (e: KeyboardEvent) => {
    // Choosing a tile disables it immediately and WebView2 can return focus
    // to body. Keep keystrokes in this dialog, except during a close prompt.
    if (!dialog.current?.open || document.querySelector('.vc-close-dialog[open]')) return
    e.stopPropagation()
    if (e.isComposing || e.altKey) return
    const ctrl = e.ctrlKey || e.metaKey
    const key = e.key.toLowerCase()
    if (ctrl) {
      if (!['z', 'y', 's'].includes(key)) return
      e.preventDefault()
      if (e.repeat) return
      if (key === 's') void saveCurrentProject()
      else history(key === 'y' || e.shiftKey)
    } else if (key === 'arrowleft' || key === 'arrowright') {
      e.preventDefault()
      step(key === 'arrowleft' ? -1 : 1)
    } else if (key === ' ' || /^[1-9]$/.test(key)) {
      e.preventDefault()
      if (e.repeat) return
      if (key === ' ') toggle()
      else select(Number(key) - 1)
    }
  }
  const keyboard = useRef(handleKey)
  useLayoutEffect(() => { keyboard.current = handleKey })
  useEffect(() => {
    const listen = (event: KeyboardEvent) => keyboard.current(event)
    window.addEventListener('keydown', listen, true)
    return () => window.removeEventListener('keydown', listen, true)
  }, [])

  const columns = tiles.length <= 4 ? 2 : 3
  return <dialog ref={dialog} className="vc-cameras" aria-label="多机位监看"
    onCancel={e => { e.preventDefault(); onExit() }}>
    <header>
      <Grid2X2 size={18} color="var(--vc-mint)"/><strong>多机位监看</strong>
      <span>{tiles.length} 路 · 代理画面</span>
      <span className="vc-camera-current" aria-live="polite">当前机位 {currentIndex < 0 ? '其他' : tiles[currentIndex].name}</span>
      <span className={save === 'error' ? 'text-red-300' : ''}>
        {{ saved: '已保存', dirty: '待保存', saving: '正在保存', error: '保存失败，按 Ctrl+S 重试' }[save]}
      </span>
      <button className="vc-btn" onClick={onExit}><X size={16}/>返回剪辑</button>
    </header>
    <div className="vc-camera-grid" style={{ gridTemplateColumns: 'repeat(' + columns + ',minmax(0,1fr))',
      gridTemplateRows: 'repeat(' + Math.ceil(tiles.length / columns) + ',minmax(0,1fr))' }}>
      {tiles.map((tile, index) => <div className="vc-camera-tile" key={tile.key} data-current={tile.current}>
        {!tile.unavailable && <ProxyView asset={tile.asset} sync={tile.sync} time={tile.time}
          master={master} playing={playing} onState={state => setLoaded(prev => ({ ...prev, [tile.key]: state }))}/>}
        <button className="vc-camera-pick" onClick={() => select(index)} disabled={!!tile.disabled}
          aria-label={'切到机位 ' + tile.name} aria-pressed={tile.current}
          title={tile.disabled || '切到 ' + tile.name + ' · ' + tile.asset.name}>
          <span className="vc-camera-label"><kbd>{index + 1}</kbd><b>{tile.name}</b>
            <span className="truncate">{tile.asset.name}</span>
          </span>
          {tile.current && <span className="vc-camera-live">当前</span>}
        </button>
        {tile.status && <div className="vc-camera-gap">
          <span>{tile.status}</span>
          {!tile.unavailable && tile.time === null && tile.range && tile.range.end - tile.range.start >= 0.1 &&
            <button className="vc-btn" onClick={() => seek(tile.range!.start)}>
              定位至 {formatFrameTime(tile.range.start, fps)}
            </button>}
        </div>}
      </div>)}
    </div>
    <footer>
      <div className="vc-camera-transport">
        <button aria-label="上一帧" onClick={() => step(-1)}><StepBack size={16}/></button>
        <button aria-label={playing ? '暂停' : '播放'} className="vc-camera-play" onClick={toggle}>
          {playing ? <Pause size={16} fill="currentColor"/> : <Play size={16} fill="currentColor"/>}
        </button>
        <button aria-label="下一帧" onClick={() => step(1)}><StepForward size={16}/></button>
        <time>{formatFrameTime(playhead, fps)}</time>
        <div className="vc-camera-seek">
          {project.clips.filter(c => c.track === 'V2' && c.sync_master_id === master.id && !c.disabled)
            .map(c => <i key={c.id} style={{
              left: ((c.timeline_start - start) / (end - start) * 100) + '%',
              width: (clipDuration(c) / (end - start) * 100) + '%',
            }}/>)}
          <input type="range" aria-label="监看播放头" min={start} max={lastFrame} step="any"
            value={playhead} onChange={e => seek(e.currentTarget.valueAsNumber)}/>
        </div>
        <time>{formatFrameTime(end, fps)}</time>
        <button aria-label="撤销" disabled={!canUndo} onClick={() => history(false)}><Undo2 size={17}/></button>
        <button aria-label="重做" disabled={!canRedo} onClick={() => history(true)}><Redo2 size={17}/></button>
      </div>
      <div className="vc-camera-help">
        <span>点击画面或按 1–{tiles.length} 切镜　空格播放　← → 逐帧　Esc 返回</span>
        {locked || notice ? <span role="alert" className="text-amber-300">{locked || notice}</span>
          : <span>监听时间线混音，副机静音 · 切镜写入 V2</span>}
      </div>
    </footer>
  </dialog>
}
