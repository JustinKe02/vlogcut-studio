import React, { useEffect, useRef, useState } from 'react'
import { useEditorStore } from '../../store/editorStore'
import { useInspectionStore } from '../../store/inspectionStore'
import type { MediaAsset, SceneSegment } from '../../types'
import { formatSec, getSegmentPlaybackUrl, getSegmentThumbUrl, STATUS_META } from '../MediaInspection/inspectionHelpers'
import { comparisonTiming, seekComparison } from './comparePlayback'

interface Props {
  members: SceneSegment[]
  assets: MediaAsset[]
  recommended: string
}
const button = 'px-2 py-1 rounded border border-[#30353f] bg-[#23272f] hover:border-[#5ce5cb] disabled:opacity-50'
const active = 'px-2 py-1 rounded border border-[#5ce5cb] bg-[#203837] text-[#5ce5cb]'

export function TakeComparison({ members, assets, recommended }: Props) {
  const projectId = useEditorStore(s => s.project?.id)
  const [left, setLeft] = useState(recommended)
  const [right, setRight] = useState('')
  const a = members.find(s => s.segment_id === left) ?? members[0]
  const b = members.find(s => s.segment_id === right && s !== a) ?? members.find(s => s !== a)
  if (!a || !b || !projectId || a.project_id !== projectId || b.project_id !== projectId) return null
  const pair = [a, b]
  return <div className="rounded-lg bg-[#0c0e12] p-3 text-[12px] text-zinc-200 space-y-3">
    <div className="grid grid-cols-2 gap-3">
      {pair.map((seg, i) => (
        <label key={i} className="flex gap-2 items-center">
          <b>{i ? 'B' : 'A'}</b>
          <select value={seg.segment_id} className="flex-1 min-w-0 px-2 py-1 bg-[#202530] rounded"
            onChange={e => {
              if (i) setRight(e.target.value)
              else { setRight(b.segment_id); setLeft(e.target.value) }
            }}>
            {members.map((s, j) => <option key={s.segment_id} value={s.segment_id} disabled={s === pair[1 - i]}>
              {j + 1} · {s.asset_name} · {formatSec(s.source_start)} {s.segment_id === recommended ? '推荐' : ''}
            </option>)}
          </select>
        </label>
      ))}
    </div>
    <ReviewPair key={JSON.stringify(pair.map(s => [s.project_id, s.segment_id, s.asset_id, s.source_start,
      s.source_end, s.trim_start, s.trim_end, getSegmentPlaybackUrl(s, assets).url]))}
      pair={pair} assets={assets} />
  </div>
}

function ReviewPair({ pair, assets }: { pair: SceneSegment[]; assets: MediaAsset[] }) {
  const videos = useRef<(HTMLVideoElement | null)[]>([])
  const sources = pair.map(s => getSegmentPlaybackUrl(s, assets))
  const { videoIndexes, starts, duration } = comparisonTiming(pair)
  const hasAudio = pair.map(s => s.media_type === 'video' && !!assets.find(a => a.id === s.asset_id)?.has_audio)
  const [listening, setListening] = useState(() => hasAudio.indexOf(true))
  const [ready, setReady] = useState<boolean[]>([])
  const [playing, setPlaying] = useState(false)
  const [zoom, setZoom] = useState(false)
  const [time, setTime] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const setStatus = useInspectionStore(s => s.setSegmentStatus)
  const playback = useRef(0)
  const seek = (t: number) => {
    setTime(t)
    seekComparison(videos.current, starts, t)
  }
  const pause = () => {
    playback.current++
    videos.current.forEach(v => v?.pause())
    setPlaying(false)
  }
  const play = async () => {
    if (playing) { pause(); return }
    setError('')
    const token = ++playback.current
    if (time >= duration - 0.03) seek(0)
    useEditorStore.getState().setIsPlaying(false)
    try {
      setPlaying(true)
      await Promise.all(videoIndexes.map(i => videos.current[i]!.play()))
    } catch {
      if (token === playback.current) {
        pause()
        setError('未能播放，请检查预览代理。')
      }
    }
  }
  useEffect(() => {
    const players = videos.current.slice()
    return () => { playback.current++; players.forEach(v => v?.pause()) }
  }, [])
  const leader = videoIndexes[0]
  const [startA, startB] = starts
  useEffect(() => {
    if (!playing) return
    let request: number
    const tick = () => {
      const v = videos.current[leader]
      if (!v) return
      const elapsed = Math.max(0, v.currentTime - (leader ? startB : startA))
      if (elapsed >= duration || v.ended) {
        pause()
        setTime(duration)
        return
      }
      setTime(elapsed)
      seekComparison(videos.current, [startA, startB], elapsed, 0.075)
      request = requestAnimationFrame(tick)
    }
    request = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(request)
  }, [playing, leader, duration, startA, startB])

  return <>
    <div className="grid grid-cols-2 gap-3">
      {pair.map((seg, i) => {
        const { url, mediaType } = sources[i]
        const style = 'w-full h-full object-contain ' + (zoom ? 'scale-[2]' : '')
        const listen = hasAudio[i]
        return <div key={seg.segment_id} className="min-w-0 space-y-2">
          <div className="relative aspect-video bg-black overflow-hidden">
            {mediaType === 'image' ? <img src={url} className={style} alt={seg.asset_name} />
              : url ? <video ref={v => { videos.current[i] = v }} src={url} muted={listening !== i}
                className={style} preload="auto" playsInline poster={getSegmentThumbUrl(seg, assets)}
                onLoadedMetadata={e => { e.currentTarget.currentTime = starts[i] }}
                onCanPlay={() => setReady(prev => {
                  if (prev[i]) return prev
                  const next = [...prev]
                  next[i] = true
                  return next
                })}
                onEnded={() => { pause(); setTime(duration) }}
                onError={() => { pause(); setReady(prev => prev.map((v, j) => i === j ? false : v)); setError('视频代理加载失败，请在媒体页重建代理。') }} />
              : <div className="h-full flex items-center justify-center text-zinc-400">等待生成视频代理</div>}
          </div>
          <div className="flex flex-wrap gap-2 text-[11px] text-zinc-400">
            <span>清晰 {Math.round(seg.quality?.blur_score ?? 0)}</span>
            <span>稳定 {Math.round(seg.quality?.stability_score ?? 0)}</span>
            {seg.ambient_protected && <span className="text-amber-200">保留环境声</span>}
            <span className="ml-auto font-mono">{formatSec(starts[i] + (mediaType === 'image' ? 0 : time))}</span>
          </div>
          <div className="flex gap-1.5 flex-wrap">
            <button disabled={!listen} onClick={() => setListening(listening === i ? -1 : i)}
              className={listening === i ? active : button}>{listen ? '试听 ' + (i ? 'B' : 'A') : '无声音'}</button>
            {(['KEEP', 'MAYBE', 'REJECT'] as const).map(status => <button key={status}
              disabled={saving} className={seg.review_status === status ? 'px-2 py-1 border rounded ' + STATUS_META[status].activeBtnCls : button}
              onClick={async () => {
                if (seg.project_id !== useEditorStore.getState().project?.id) return
                setSaving(true)
                try { await setStatus(seg.project_id, seg.segment_id, status) }
                finally { setSaving(false) }
              }}>{STATUS_META[status].label}</button>)}
          </div>
        </div>
      })}
    </div>
    <div className="flex gap-2 items-center flex-wrap">
      {!!videoIndexes.length && <>
        <button className={button} disabled={!duration || !videoIndexes.every(i => ready[i])}
          onClick={play}>{playing ? '同步暂停' : '同步播放'}</button>
        <button className={button} onClick={() => { pause(); seek(0) }}>回到入点</button>
        <input type="range" className="flex-1 min-w-0 accent-[#00D4DA]" aria-label="对比播放进度"
          min={0} max={duration} step={0.01} value={time} onChange={e => seek(Number(e.target.value))} />
        <span className="font-mono">{formatSec(time)} / {formatSec(duration)}</span>
      </>}
      <button className={zoom ? active : button} onClick={() => setZoom(!zoom)}>{zoom ? '还原画面' : '中心放大 2×'}</button>
    </div>
    {error && <p className="text-amber-300">{error}</p>}
    <p className="text-zinc-400 text-[11px]">从各自入点同步，播至较短镜头的出点。每次只听一侧，标记排除不会删除原片。</p>
  </>
}
