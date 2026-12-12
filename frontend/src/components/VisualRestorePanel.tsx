import React, { useEffect, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { useEditorStore } from '../store/editorStore'
import type { MediaAsset, TaskInfo, TimelineClip } from '../types'
import { resolveApiUrl } from '../utils/nativeBridge'

type Mode = 'night' | 'x2' | 'erase' | 'deflicker' | 'rife'
type Box = [number, number, number, number]
type Props = { projectId: string; clip: TimelineClip; asset: MediaAsset; erase?: boolean }

// Duplicated sequences share clip IDs. Keep the originating sequence and input
// file with each job, even while the inspector is unmounted. Old unscoped tasks
// cannot safely be auto-matched to an editable clip.
const jobScopes = new Map<string, string>()

async function runTask(url: string, args: unknown, scope?: string) {
  const res = await fetch(resolveApiUrl(url), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : '请检查选区和参数')
  if (scope) {
    jobScopes.set(data.id, scope)
    if (jobScopes.size > 120) jobScopes.delete(jobScopes.keys().next().value!)
  }
  const store = useEditorStore.getState()
  if (store.project?.id !== data.project_id) return
  // The websocket may already have delivered a newer snapshot.
  const current = store.tasks.find(t => t.id === data.id)
  store.pushTaskUpdate(current && current.updated_at >= data.updated_at ? current : data as TaskInfo)
}

// Draw directly on the original first frame. The stage can be cropped, transformed or letterboxed.
function FirstFrame({ url, box, onChange }: { url: string; box: Box | null; onChange: (b: Box | null) => void }) {
  const origin = useRef<number[] | null>(null)
  const point = (evt: React.PointerEvent<HTMLDivElement>) => {
    const r = evt.currentTarget.getBoundingClientRect()
    return [Math.min(1, Math.max(0, (evt.clientX-r.left)/r.width)), Math.min(1, Math.max(0, (evt.clientY-r.top)/r.height))]
  }
  return <div className="flex justify-center">
    <div className="relative cursor-crosshair touch-none select-none"
      onPointerDown={e => {
        origin.current = point(e)
        e.currentTarget.setPointerCapture(e.pointerId)
        onChange(null)
      }}
      onPointerMove={e => {
        if (!origin.current) return
        const [x, y] = origin.current
        const [x1, y1] = point(e)
        onChange([Math.min(x,x1), Math.min(y,y1), Math.abs(x1-x), Math.abs(y1-y)])
      }}
      onLostPointerCapture={() => { origin.current = null }}>
      <img src={resolveApiUrl(url)} alt="在片段原始首帧拖出待修复矩形" draggable={false}
        className="block pointer-events-none max-w-full max-h-56" />
      {box && <div className="absolute pointer-events-none border-2 border-[#5ce5cb] bg-[#5ce5cb]/20"
        style={{left: box[0]*100+'%', top: box[1]*100+'%', width: box[2]*100+'%', height: box[3]*100+'%'}} />}
    </div>
  </div>
}

export function VisualRestorePanel(props: Props) {
  const sequenceId = useEditorStore(s => s.project?.active_sequence_id || 'seq_main')
  const { projectId, clip, asset } = props
  const scope = JSON.stringify([projectId, sequenceId, clip.id, asset.id, asset.source_path, clip.source_start, clip.source_end])
  return <RestoreControls key={scope} {...props} sequenceId={sequenceId} scope={scope} />
}

function RestoreControls({ projectId, clip, asset, erase, sequenceId, scope }: Props & {sequenceId: string; scope: string}) {
  const tasks = useEditorStore(s => s.tasks)
  const [mode, setMode] = useState<Mode>(erase ? 'erase' : 'night')
  const [box, setBox] = useState<Box | null>(null)
  const [follow, setFollow] = useState(true)
  const [level, setLevel] = useState(55)
  const [strength, setStrength] = useState(85)
  const [bands, setBands] = useState(true)
  const previewRef = useRef<HTMLVideoElement>(null)
  const [sample, setSample] = useState(true)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<{ x2: boolean; erase: boolean; rife: boolean; opencv: boolean }>()
  const image = asset.media_type === 'image'
  const long = !image && clip.source_end - clip.source_start > 10
  const pending = tasks.find(t => t.project_id === projectId && ['visual_restore','ai_model'].includes(t.kind)
    && ['running','queued'].includes(t.status))
  const modelTask = tasks.find(t => t.kind === 'ai_model' && t.project_id === projectId)
  const last = tasks.filter(t => jobScopes.get(t.id) === scope && t.project_id === projectId
    && t.kind === 'visual_restore' && t.status === 'done'
    && t.result?.source_id === asset.id && t.result?.clip_id === clip.id && t.result?.mode === mode
    && t.result?.source_start === clip.source_start && t.result?.source_end === clip.source_end)
    .sort((a, b) => b.created_at - a.created_at)[0]
  const result = last?.result
  const copy = result?.asset as MediaAsset | undefined
  const needModel = !!status && (mode === 'erase' || mode === 'x2' || mode === 'rife') && !status[mode]
  const problem = !status ? '等待本机引擎响应…'
    : !status.opencv ? '环境缺少 OpenCV，请安装项目依赖'
    : mode === 'rife' && (asset.width*asset.height > 4096*2160/4 || asset.fps > 60.01)
      ? 'CPU 补帧支持 1080p、60 fps 及以下输入'
    : needModel ? ''
    : mode === 'erase' && (!box || box[2]*asset.width < 4 || box[3]*asset.height < 4 || box[2]*box[3] > .65)
      ? '在上方首帧框选目标，选区请小于画面的 65%'
    : mode === 'x2' && asset.width*asset.height > 4096*2160/4 ? '2× 超分适合 1080p 及以下输入'
    : ''

  useEffect(() => {
    const signal = new AbortController()
    fetch(resolveApiUrl('/api/visual-restore/status'), { signal: signal.signal })
      .then(r => r.json()).then(setStatus).catch(() => {})
    return () => signal.abort()
  }, [modelTask?.id, modelTask?.status])

  function stillCurrent() {
    const { project, selectedClipId } = useEditorStore.getState()
    return project?.id === projectId && (project.active_sequence_id || 'seq_main') === sequenceId
      && selectedClipId === clip.id
      && project.assets.some(a => a.id === asset.id && a.source_path === asset.source_path)
      && project.clips.some(c => c.id === clip.id && c.asset_id === asset.id
        && c.source_start === clip.source_start && c.source_end === clip.source_end)
  }

  async function start() {
    if (!stillCurrent()) return
    const store = useEditorStore.getState()
    setBusy(true)
    try {
      const url = '/api/projects/' + projectId + '/visual-restore'
      if (needModel) {
        await runTask(url + '/model/' + mode, {})
        return
      }
      await store.flushPendingSave()
      const current = useEditorStore.getState()
      if (current.saveStatus !== 'saved' || current.project !== store.project || !stillCurrent()) throw new Error('请等待工程保存完成')
      await runTask(url, { mode, clip_id: clip.id, box, follow: !image && follow, denoise: level/100,
        deflicker_strength: strength/100, correct_bands: bands, sample: long && sample }, scope)
    } catch (e) {
      store.showToast(String(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  function apply(replace: boolean) {
    const store = useEditorStore.getState()
    if (!copy || store.project?.id !== projectId || busy || pending || !stillCurrent()
      || jobScopes.get(last.id) !== scope || (replace && result?.sample)) return
    if (!replace && store.project.assets.some(a => a.id === copy.id)) {
      store.showToast('该副本已在媒体库中', 'info')
      return
    }
    store.mutateProject(p => {
      if (!p.assets.some(a => a.id === copy.id)) p.assets.push(copy)
      if (!replace) return p
      // Preserve the old asset and its text for other occurrences in the sequence.
      const a = clip.source_start
      const b = clip.source_end
      const subCopies = p.subtitles.filter(s => s.asset_id === asset.id && s.timeline_start == null
        && s.source_start < b && s.source_end > a && !p.subtitles.some(t => t.id === copy.id + '_' + s.id))
        .map(s => ({ ...s, id: copy.id + '_' + s.id, asset_id: copy.id,
          source_start: Math.max(0, s.source_start-a), source_end: Math.min(b,s.source_end)-a,
          words: (s.words || []).filter(w => w.start < b && w.end > a)
            .map(w => ({...w, start: Math.max(0, w.start-a), end: Math.min(b,w.end)-a})),
        }))
      p.subtitles.push(...subCopies)
      p.clips = p.clips.map(c => c.id !== clip.id ? c : {
        ...c, asset_id: copy.id, source_start: 0, source_end: Math.min(b-a, copy.duration),
      })
      return p
    })
    if (copy.waveform_url) void store.loadWaveform(copy.id, copy.waveform_url)
    store.showToast(replace ? '已应用修复副本，可按 Ctrl+Z 撤销' : '已加入媒体库', 'success')
  }

  if (clip.is_compound || asset.alpha_packed) return null
  return <details className="inspector-restore" onToggle={e => {
    if (!e.currentTarget.open) previewRef.current?.pause()
  }}>
    <summary>
      <ChevronRight size={14} />
      {erase ? '物体消除' : '画质修复'}
      <span className="inspector-note">
        {result && copy ? '查看副本' : erase ? 'MI-GAN' : image ? '降噪 · 超分' : '降噪 · 去频闪 · 补帧 · 超分'}
      </span>
    </summary>
    <div className="inspector-restore-controls space-y-2">
      {erase ? <>
        <FirstFrame url={'/api/agent/assets/' + asset.id + '/frame?project_id=' + projectId + '&t=' + clip.source_start}
          box={box} onChange={setBox} />
        {!image && <label className="inspector-toggle">
          跟踪选区
          <input type="checkbox" checked={follow} onChange={e => setFollow(e.target.checked)} />
        </label>}
        {!image && follow && <p className="inspector-note">跟踪不稳时保留原画。连续跟丢或切镜后停止修补。</p>}
      </> : <>
        <select className="w-full" aria-label="画质修复方式" value={mode}
          onChange={e => {
            setMode(e.target.value as Mode)
            if (e.target.value === 'night' && !level) setLevel(55)
          }}>
          <option value="night">夜景降噪</option>
          {!image && <option value="deflicker">室内 LED 去频闪</option>}
          {!image && <option value="rife">双倍帧率补帧 · RIFE 4.9</option>}
          <option value="x2">2× 超分辨率 · FSRCNN</option>
        </select>
        {mode === 'rife' ? <p className="inspector-note" title="切镜处保持前帧。导出时请选择足够高的帧率，或用于慢动作。">
          {asset.fps.toFixed(2)} → {(asset.fps * 2).toFixed(2)} fps，时长不变。CPU 处理较慢，建议先试片。
        </p> : mode === 'deflicker' ? <>
          <label className="inspector-level">去频闪
            <input type="range" min={1} max={100} value={strength}
              onChange={e => setStrength(+e.target.value)} />
            <span className="inspector-value">{strength}%</span>
          </label>
          <label className="inspector-toggle">
            同时校正滚动横纹
            <input type="checkbox" checked={bands} onChange={e => setBands(e.target.checked)} />
          </label>
          <p className="inspector-note">快速运镜、固定条纹和过曝画面改善有限。</p>
        </> : <label className="inspector-level">降噪强度
          <input type="range" min={mode === 'night' ? 1 : 0} max={100} value={level}
            onChange={e => setLevel(+e.target.value)} />
          <span className="inspector-value">{level}%</span>
        </label>}
      </>}
      <p className="inspector-note">生成{image ? ' PNG' : ' 8-bit SDR 视频'}副本，保留原件。{!image && asset.separation_status === 'done' && '副本需重新分离人声。'}</p>
      {long && <label className="inspector-toggle">
        先试前 10 秒
        <input type="checkbox" checked={sample} onChange={e => setSample(e.target.checked)} />
      </label>}
      {problem && <div className="inspector-note" role="status">{problem}</div>}
      <button disabled={!!problem || busy || !!pending || (mode === 'night' && !level)}
        onClick={start} className="w-full inspector-primary">
        {pending ? pending.title + ' ' + Math.round(pending.progress) + '%' : needModel ?
          (erase ? '下载 MI-GAN 模型（28 MB）' : mode === 'rife' ? '下载 RIFE 4.9 模型（21.5 MB）' : '下载 FSRCNN 模型（39 KB）') : '生成修复副本'}
      </button>
      {result && copy && !busy && !pending && <>
        <div className="text-zinc-400">上次结果 · {copy.width} × {copy.height} · {result.sample ? '试片' : '完整片段'}</div>
        {image ? <img className="max-h-56 mx-auto" src={resolveApiUrl(String(result.url))} alt="修复副本" />
          : <video ref={previewRef} key={copy.id} className="max-h-56 w-full" controls preload="metadata" src={resolveApiUrl(String(result.url))} />}
        {mode === 'deflicker' && <p className="inspector-note">
          {result.corrected_frames ? '已校正 ' + String(result.corrected_frames) + ' / ' + String(result.total_frames) + ' 帧'
            : '未检测到可校正的持续频闪，建议保留原片。'}
        </p>}
        {mode === 'rife' && <p className="inspector-note">
          输出 {copy.fps.toFixed(2)} fps，生成 {String(result.interpolated_frames)} 个中间帧，保护 {String(result.protected_cuts)} 处切镜，
          跳过 {String(result.still_pairs)} 对静止画面。
        </p>}
        {!!result.uncertain_frames && <div role="status">
          {result.stop_reason ? String(result.stop_reason) + '，已停止后续修补。' : '部分帧跟踪不确定。'}
          {String(result.uncertain_frames)} 帧保留原画。
          <button className="underline ml-1" onClick={() => {
            const video = previewRef.current
            if (video) {
              video.pause()
              video.currentTime = Number(result.first_skipped_time)
            }
          }}>复核首处（{String(result.first_skipped_time)} 秒）</button>
        </div>}
        <div className="flex gap-2">
          <button className="inspector-button flex-1" onClick={() => apply(false)}>加入媒体库</button>
          {!result.sample && <button className="inspector-primary flex-1" onClick={() => apply(true)}>应用到当前片段</button>}
        </div>
      </>}
    </div>
  </details>
}
