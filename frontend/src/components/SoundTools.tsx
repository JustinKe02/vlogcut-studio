import React, { useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import type { MediaAsset, ProjectState, TimelineClip } from '../types'
import { parseVoicePreset, tuningFromAudio, voicePatch, type VoiceTuning } from '../utils/voiceTuning'
import { clipDuration, clipHasSpeedCurve, formatTimecode, timelineOffsetToSourceInfo } from '../utils/timeline'
import { alignedBounds, cameraCut, cameraOverlay, cameraResults, cutBackToMaster, type CameraResult } from '../utils/cameraCuts'
import { CameraMonitor } from './CameraMonitor'
import { resolveApiUrl } from '../utils/nativeBridge'

const button = 'rounded border border-[#343944] bg-[#242830] px-2 py-1.5 text-zinc-200 hover:border-[#00D4DA] disabled:opacity-40'
const action = 'rounded bg-[#00D4DA] px-2 py-1.5 text-[#071419] font-semibold disabled:opacity-40'
const field = 'min-w-0 flex-1 w-full rounded bg-[#121419] border border-[#343944] p-1 text-zinc-100'
const key = 'vlogcut.personal-voice.v1'
const presets: (VoiceTuning & { name: string })[] = [
  { name: '室内口播', wind: 0, enhance: 60, noise: 20, deess: 30, pitch: 0 },
  { name: '户外走拍', wind: 65, enhance: 70, noise: 35, deess: 20, pitch: 0 },
  { name: '嘈杂街道', wind: 30, enhance: 85, noise: 65, deess: 15, pitch: 0 },
]

function readPreset(): VoiceTuning | null {
  try {
    return parseVoicePreset(localStorage.getItem(key))
  } catch { return null }
}

export function LoudnessReport({ data, name }: { data: unknown; name?: string }) {
  if (!data || typeof data !== 'object') return null
  const m = data as Record<string, number | null>
  const format = (v: number | null) => v == null ? '—' : v.toFixed(1)
  return <div className="text-[11px] rounded bg-[#15171D] px-2 py-1.5 text-zinc-300">
    <strong>{name || '成片'} · 实测响度</strong>
    {m.integrated_lufs == null ? <span>　静音或时长不足</span>
      : <div>综合 {format(m.integrated_lufs)} LUFS　真峰值 {format(m.peak_dbtp)} dBTP　范围 {format(m.range_lu)} LU</div>}
    {m.peak_dbtp != null && m.peak_dbtp > -1 && <div className="text-amber-300">峰值余量不足 1 dB，建议降低总输出或启用响度统一。</div>}
  </div>
}

function MatchedAudio({ sample }: { sample: Awaited<ReturnType<typeof api.compareVoice>> }) {
  const a = useRef<HTMLAudioElement>(null)
  const b = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState('')
  const playback = useRef(0)
  useEffect(() => {
    const tracks = [a.current, b.current]
    const details = a.current?.closest('details')
    const stop = () => {
      playback.current++
      tracks.forEach(t => t?.pause())
    }
    const reset = () => { stop(); setPlaying('') }
    const onToggle = () => { if (!details?.open) reset() }
    details?.addEventListener('toggle', onToggle)
    const unsubscribe = useEditorStore.subscribe((next, prev) => {
      if (next.isPlaying && !prev.isPlaying) reset()
    })
    return () => {
      unsubscribe()
      details?.removeEventListener('toggle', onToggle)
      stop()
    }
  }, [])
  const toggle = (choice: 'before' | 'after') => {
    const player = choice === 'before' ? a.current : b.current
    const other = choice === 'before' ? b.current : a.current
    if (!player || !other) return
    const token = ++playback.current
    if (!player.paused) { player.pause(); setPlaying(''); return }
    const time = !other.paused ? other.currentTime : !player.ended ? player.currentTime : 0
    other.pause()
    player.currentTime = time
    useEditorStore.getState().setIsPlaying(false)
    setPlaying(choice)
    player.play().catch(() => { if (playback.current === token) setPlaying('') })
  }
  return <div className="space-y-1">
    <audio ref={a} src={'data:audio/wav;base64,' + sample.before} onEnded={() => setPlaying('')} />
    <audio ref={b} src={'data:audio/wav;base64,' + sample.after} onEnded={() => setPlaying('')} />
    <div className="grid grid-cols-2 gap-1">
      <button className={playing === 'before' ? action : button} onClick={() => toggle('before')}>{playing === 'before' ? '暂停 A' : 'A · 处理前'}</button>
      <button className={playing === 'after' ? action : button} onClick={() => toggle('after')}>{playing === 'after' ? '暂停 B' : 'B · 处理后'}</button>
    </div>
    <p className="text-zinc-400">试听对齐到 {sample.target} LUFS，切换时保持进度。仅比较原速片段，未含总线混音。</p>
  </div>
}

function VoiceEditor({ clip, project }: { clip: TimelineClip; project: ProjectState }) {
  const [personal, setPersonal] = useState(readPreset)
  const [busy, setBusy] = useState(false)
  const [sample, setSample] = useState<{ settings: string; start: number; audio: Awaited<ReturnType<typeof api.compareVoice>> }>()
  const dragging = useRef(false)
  const audio = clip.audio
  const asset = project.assets.find(a => a.id === clip.asset_id)
  const settings = JSON.stringify([project.id, project.active_sequence_id, clip.id, clip.asset_id,
    asset?.source_path, asset?.audio_wav_path, asset?.vocals_wav_path, asset?.background_wav_path,
    asset?.separation_status, clip.source_start, clip.source_end, audio])
  const request = useRef(0)
  useEffect(() => {
    setBusy(false)
    setSample(undefined)
    return () => { request.current++ }
  }, [settings])
  const current = tuningFromAudio(audio)
  const update = (p: Partial<VoiceTuning>, skipHistory = false) => {
    if (useEditorStore.getState().project !== project) return
    useEditorStore.getState().updateClipAudio(clip.id, voicePatch(p), skipHistory)
  }
  const store = useEditorStore.getState()
  const generate = async () => {
    const live = useEditorStore.getState()
    if (live.project !== project || live.selectedClipId !== clip.id) return
    const token = ++request.current
    setBusy(true)
    setSample(undefined)
    store.setIsPlaying(false)
    try {
      const t = live.playhead - clip.timeline_start
      const source = t >= 0 && t < clipDuration(clip) ? timelineOffsetToSourceInfo(clip, t).sourceOffset : 0
      const start = Math.max(clip.source_start, Math.min(clip.source_end - 0.8, clip.source_start + source))
      const duration = Math.min(8, clip.source_end - start)
      if (duration < 0.4) throw new Error('试听至少需要 0.4 秒素材')
      const response = await api.compareVoice(project.id, { audio, start, duration, asset_id: clip.asset_id })
      if (request.current === token) setSample({ settings, start, audio: response })
    } catch (e) { if (request.current === token) store.showToast(String(e), 'error') }
    finally { if (request.current === token) setBusy(false) }
  }
  return <div className="space-y-2">
    <div className="truncate text-zinc-400">{clip.track} · {project.assets.find(a => a.id === clip.asset_id)?.name}</div>
    <div className="grid grid-cols-2 gap-1">
      {presets.map(p => <button key={p.name} className={button} onClick={() => update(p)}>{p.name}</button>)}
      <button className={button} onClick={() => store.updateClipAudio(clip.id, {
        wind_reduction: 0, voice_enhance: false, denoise_enabled: false,
        deess_strength: 0, pitch_semitones: 0, voice_fx: 'none',
      })}>关闭处理</button>
    </div>
    {([['wind', '低频风噪消减'], ['enhance', '人声增强'], ['noise', '音频降噪'],
       ['deess', '齿音抑制'], ['pitch', '音高（半音）']] as const).map(([id, label]) => (
      <label key={id} className="flex items-center gap-2">
        <span className="w-20">{label}</span>
        <input type="range" min={id === 'pitch' ? -12 : 0} max={id === 'pitch' ? 12 : 100}
          aria-label={label} className="flex-1 w-0 accent-[#00D4DA]" value={current[id]}
          onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); dragging.current = false }}
          onLostPointerCapture={() => { dragging.current = false }}
          onChange={e => {
            update({ [id]: e.currentTarget.valueAsNumber }, dragging.current)
            dragging.current = e.currentTarget.matches(':active')
          }}
          onBlur={() => { dragging.current = false }} />
        <span className="w-9 text-right">{id === 'pitch' ? (current.pitch > 0 ? '+' : '') + current.pitch : current[id] + '%'}</span>
      </label>
    ))}
    <p className="text-zinc-400">调音高保持片长，可叠加变声。时间轴为近似试听，建议生成下方 A/B 样本核对。</p>
    <div className="grid grid-cols-2 gap-1">
      <button className={button} onClick={() => {
        try {
          const p = { ...current, name: '我的声音' }
          localStorage.setItem(key, JSON.stringify(p))
          setPersonal(p)
          store.showToast('已在本机保存五项声音参数', 'success')
        } catch { store.showToast('保存失败，请检查本地存储', 'error') }
      }}>{personal ? '更新我的参数' : '保存我的参数'}</button>
      <button className={button} onClick={() => personal && update(personal)} disabled={!personal}>套用我的参数</button>
    </div>
    <button className={action + ' w-full'} onClick={generate} disabled={busy}>
      {busy ? '正在匹配响度…' : '从播放头生成同响度试听 · 最长 8 秒'}
    </button>
    {sample?.settings === settings && <>
      <p className="text-zinc-400">原片起点 {formatTimecode(sample.start)}</p>
      <MatchedAudio sample={sample.audio} />
    </>}
  </div>
}

const angleNames = 'BCDEFGHI'

// Remember the last set of local IDs only. Revalidate sources with the engine
// before reusing an alignment, even when the selection is unchanged.
function cameraKey(project: ProjectState, master?: TimelineClip) {
  return 'vlogcut.angles.' + JSON.stringify([project.id, project.active_sequence_id, master?.id])
}

function previousAngles(key: string, available: { id: string }[]) {
  try {
    const ids = JSON.parse(localStorage.getItem(key) || 'null')
    if (Array.isArray(ids)) return [...new Set<string>(ids.filter(id => available.some(a => a.id === id)))].slice(0, 8)
  } catch { /* Browser storage is optional. */ }
  return available.slice(0, 1).map(a => a.id)
}

function remember(key: string, ids: string[]) {
  try { localStorage.setItem(key, JSON.stringify(ids)) } catch { /* optional */ }
}

function CameraEditor({ project }: { project: ProjectState }) {
  const recordings = project.assets.filter(a => a.has_audio && a.media_type !== 'image' && !a.source_missing && !a.alpha_packed)
  const masters = project.clips.filter(c => c.track === 'V1' && !c.is_compound && !c.disabled &&
    !clipHasSpeedCurve(c) && recordings.some(a => a.id === c.asset_id))
  const [masterId, setMasterId] = useState(() => previousAngles(cameraKey(project), masters)[0] || '')
  const master = masters.find(c => c.id === masterId) ?? masters[0]
  if (!master) return (
    <p className="text-zinc-400">导入两段以上有共同声音的录像，把主机位放在 V1。请选择普通片段，暂不支持曲线变速和复合片段。</p>
  )
  const source = recordings.find(a => a.id === master.asset_id)!
  const candidates = recordings.filter(a => a.id !== master.asset_id)
  return <div className="space-y-2">
    <p className="text-zinc-400">A 保留主轨声音，B–I 只切画面。请用有共同声音的录像，起点差在 120 秒内，每段 2 秒至 60 分钟。</p>
    <label className="flex gap-2 items-center">主机位 A
      <select value={master.id} className={field} onChange={e => {
        setMasterId(e.target.value)
        remember(cameraKey(project), [e.target.value])
      }}>
        {masters.map(c => <option key={c.id} value={c.id}>{formatTimecode(c.timeline_start)} · {recordings.find(a => a.id === c.asset_id)?.name}</option>)}
      </select>
    </label>
    <CameraSelection key={JSON.stringify([project.id, project.active_sequence_id, master.id,
      source.id, source.source_path, source.duration])} project={project} master={master} candidates={candidates} />
  </div>
}

function CameraSelection({ project, master, candidates }: {
  project: ProjectState; master: TimelineClip; candidates: MediaAsset[]
}) {
  const [chosen, setSelected] = useState(() => previousAngles(cameraKey(project, master), candidates))
  const setChosen = (ids: string[]) => {
    setSelected(ids)
    remember(cameraKey(project, master), ids)
  }
  const angles = chosen.map(id => candidates.find(a => a.id === id)).filter((a): a is MediaAsset => !!a)
  const selected = angles.map(a => a.id)
  return <>
    {candidates.length ? <div>
      <div className="flex items-center justify-between mb-1">
        <span>副机位 {angles.length}/8</span>
        <button className="text-[#00D4DA]" onClick={() => setChosen(candidates.slice(0, 8).map(a => a.id))}>
          {candidates.length > 8 ? '选前 8 路' : '全选'}
        </button>
        <button className="text-zinc-300" onClick={() => setChosen([])}>清空选择</button>
      </div>
      <div className="max-h-32 overflow-y-auto rounded bg-[#121419] p-1">
        {candidates.map(a => {
          const index = selected.indexOf(a.id)
          return <label key={a.id} className="flex gap-1.5 items-center cursor-pointer p-1 hover:bg-[#242830]" title={a.name}>
            <input type="checkbox" className="accent-[#00D4DA]" checked={index >= 0} disabled={index < 0 && selected.length >= 8}
              onChange={e => setChosen(e.target.checked ? [...selected, a.id] : selected.filter(id => id !== a.id))} />
            <span className="text-[#00D4DA] w-3">{angleNames[index]}</span>
            <span className="truncate flex-1">{a.name}</span>
            <span className="text-zinc-400">{formatTimecode(a.duration)}</span>
          </label>
        })}
      </div>
    </div> : <p className="text-zinc-400">请再导入至少一段有声录像作为副机位。</p>}
    <CameraSwitches key={JSON.stringify(angles.map(a => [a.id, a.source_path, a.duration]))}
      project={project} master={master} angles={angles} />
  </>
}

function CameraSwitches({ project, master, angles }: {
  project: ProjectState; master: TimelineClip; angles: MediaAsset[]
}) {
  const [results, setResults] = useState<Map<string, CameraResult>>(() => new Map())
  const [monitor, setMonitor] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  const playhead = useEditorStore(s => s.playhead)
  const active = cameraOverlay(project, master, playhead)
  const aligned = [...results.values()].filter(result => 'sync' in result)
  // Keyed by project, sequence, master and chosen media. Moving the playhead
  // or adding a cut keeps valid fits, changing recordings discards them.
  useEffect(() => () => request.current?.abort(), [])
  const analyze = async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const ids = angles.map(a => a.id)
    setResults(new Map())
    setError('')
    setBusy(true)
    try {
      const response = await fetch(resolveApiUrl('/api/projects/' + encodeURIComponent(project.id) + '/sound/sync-group'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ master_id: master.asset_id, secondary_ids: ids, reuse: !results.size }),
      })
      if (!response.ok || !response.body) {
        const detail = (await response.json().catch(() => null))?.detail
        throw new Error(typeof detail === 'string' ? detail : '多机位分析失败，请检查本地服务和素材')
      }
      for await (const row of cameraResults(response.body, ids)) {
        if (controller.signal.aborted || request.current !== controller) return
        setResults(previous => new Map(previous).set(row.id, row))
      }
    } catch (e) {
      if (!controller.signal.aborted && request.current === controller) {
        setError(e instanceof Error ? e.message : String(e))
      }
    } finally {
      if (request.current === controller) {
        request.current = null
        if (!controller.signal.aborted) setBusy(false)
      }
    }
  }
  const cut = (angle?: MediaAsset): string | null => {
    const live = useEditorStore.getState()
    if (live.project !== project) return '工程已变化，请重试'
    const result = angle && results.get(angle.id)
    try {
      const clips = angle && result && 'sync' in result
        ? cameraCut(project, master, angle, result.sync, live.playhead)
        : !angle ? cutBackToMaster(project, master, live.playhead) : null
      if (!clips) return '该机位尚未同步'
      live.mutateProject(p => ({ ...p, clips, video_track_count: Math.max(2, p.video_track_count || 2) }))
      if (useEditorStore.getState().project === project) return '切镜未写入，请检查轨道锁定状态'
      if (live.previewMode !== 'timeline') live.setPreviewMode('timeline')
      return null
    } catch (e) { return e instanceof Error ? e.message : String(e) }
  }
  const cutHere = (angle?: MediaAsset) => {
    const error = cut(angle)
    useEditorStore.getState().showToast(error || (angle
      ? '画面已切到 ' + angle.name + '，保留主机声音' : '已切回主机位画面'), error ? 'error' : 'success')
  }
  const locate = (start: number) => {
    const live = useEditorStore.getState()
    if (live.project !== project) return
    live.setIsPlaying(false)
    live.setSkimmerTime(null)
    live.setPreviewMode('timeline')
    live.setPlayhead(start)
  }
  return <>
    {busy ? <button className={button + ' w-full'} onClick={() => {
      request.current?.abort()
      request.current = null
      setBusy(false)
      setError('已停止分析，已完成的机位仍可切换。')
    }}>正在分析 {results.size}/{angles.length} · 停止</button>
      : <button className={action + ' w-full'} disabled={!angles.length} onClick={analyze}>
        {results.size ? '重新分析' : '分析'}共同波形与时钟漂移
      </button>}
    {error && <div role="alert" className="text-amber-300">{error}</div>}
    {!busy && aligned.length > 0 && <>
      <button className="vc-primary w-full" onClick={() => {
        const start = master.timeline_start
        locate(playhead >= start && playhead < start + clipDuration(master) ? playhead : start)
        setMonitor(true)
      }}>打开多机位监看 · {aligned.length + 1} 路已同步</button>
      {monitor && <CameraMonitor project={project} master={master} angles={angles} results={results}
        onCut={cut} onExit={() => setMonitor(false)} />}
    </>}
    {(active || results.size > 0) && <>
      <div className="flex gap-1 items-center">
        <button className={button} disabled={!active} onClick={() => cutHere()}>切回主机 A</button>
        <span className="truncate flex-1 text-[#00D4DA]">{active
          ? '副机 · ' + (project.assets.find(a => a.id === active.asset_id)?.name ?? '已保存切镜')
          : '播放头 ' + formatTimecode(playhead)}</span>
      </div>
      <div className="grid grid-cols-4 gap-1">
        {angles.map((a, i) => {
          const result = results.get(a.id)
          const range = result && 'sync' in result ? alignedBounds(master, result.sync) : null
          const current = active?.asset_id === a.id
          return <button key={a.id} className={current ? action : button} title={a.name}
            disabled={current || !range || playhead < range.start || playhead >= range.end - 0.1}
            onClick={() => cutHere(a)}>{current ? '当前 ' : '切到 '}{angleNames[i]}</button>
        })}
      </div>
      <p className="text-zinc-400">点时间范围定位，在重合区间切换画面。切镜会停在下一个 V2 片段、原切点或重合区间末尾。可撤销。</p>
    </>}
    {angles.map((a, i) => {
      const result = results.get(a.id)
      if (!result) return null
      const sync = 'sync' in result ? result.sync : null
      const range = sync && alignedBounds(master, sync)
      return <div key={a.id} className="pt-1.5 border-t border-[#30343E]">
        <div className="truncate" title={a.name}>{angleNames[i]} · {a.name}</div>
        {'error' in result && <div className="text-amber-300">{result.error}</div>}
        {sync && range && (range.end - range.start < 0.1
          ? <div className="text-amber-300">与当前主片段没有足够的重合部分。</div>
          : <>
            <button className="text-[#00D4DA] text-left" onClick={() => locate(range.start)}>
              定位 {formatTimecode(range.start)} – {formatTimecode(range.end)}
            </button>
            <div className="text-zinc-400">偏移 {sync.offset.toFixed(3)} 秒 · 补偿 {sync.rate.toFixed(6)}×</div>
            <div className="text-zinc-400">{sync.anchors} 个匹配点 · 最大残差 {sync.residual_ms} ms
              {'cached' in result && result.cached ? ' · 已复用' : ''}</div>
          </>)}
      </div>
    })}
  </>
}

export function SoundTools({ project }: { project: ProjectState }) {
  const selectedId = useEditorStore(s => s.selectedClipId)
  const clip = project.clips.find(c => c.id === selectedId && !c.is_compound && !c.disabled && !c.sync_master_id &&
    project.assets.some(a => a.id === c.asset_id && a.has_audio))
  return <div className="p-2.5 space-y-2 text-[11px] text-zinc-200">
    <details className="rounded-md border border-[#30343E] p-2">
      <summary className="cursor-pointer font-semibold text-xs">人声精修 · 齿音、音高与同响度试听</summary>
      <div className="pt-2">{clip ? <VoiceEditor key={clip.id} project={project} clip={clip} />
        : <p className="text-zinc-400">请先选中时间线上带声音的视频片段。</p>}</div>
    </details>
    <details className="rounded-md border border-[#30343E] p-2">
      <summary className="cursor-pointer font-semibold text-xs">多机位 · 2–9 路波形同步与切镜</summary>
      <div className="pt-2"><CameraEditor project={project} /></div>
    </details>
  </div>
}
