import { aspectNumber } from '../../utils/canvasAspect'
import { useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Film, Play, RotateCcw, Square, X } from 'lucide-react'
import { useEditorStore } from '../../store/editorStore'
import { useInspectionStore } from '../../store/inspectionStore'
import type { EditPlan, ProjectState, SceneSegment } from '../../types'
import { resolveApiUrl } from '../../utils/nativeBridge'
import { movePlanIndex, planThumbnail } from '../../utils/roughCutPlan'
import { ROLE_LABELS } from '../MediaInspection/inspectionHelpers'
import { playProxyRange } from './proxyPlayback'

const audio = { keep_original: '保留原声', vocals_focus: '人声优先', ambient_bed: '保留环境声', mute_broll: '静音空镜' }
const transitions = { none: '硬切', fade: '淡入', dissolve: '叠化', fadeblack: '淡黑' }
function time(seconds: number) {
  const ticks = Math.round(seconds * 100)
  return Math.floor(ticks / 6000) + ':' + ((ticks % 6000) / 100).toFixed(2).padStart(5, '0')
}

interface Props {
  project: ProjectState
  original: EditPlan
  plan: EditPlan
  segments: SceneSegment[]
  order: number[]
  disabled: boolean
  auditioning: boolean
  stopAudition: () => void
}

export function PlanPreview({ project, original, plan, segments, order, disabled, auditioning, stopAudition }: Props) {
  const [position, setPosition] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [error, setError] = useState('')
  const video = useRef<HTMLVideoElement>(null)
  const song = plan.project_settings.music
  const audioBed = useRef<HTMLAudioElement>(null)
  const [musicError, setMusicError] = useState(false)
  const list = useRef<HTMLDivElement>(null)
  const main = plan.clips.filter(c => c.track === 'V1')
  const overlays = plan.clips.filter(c => c.track !== 'V1')
  const index = Math.min(position, main.length - 1)
  const clip = main[index]
  const [cue, setCue] = useState({ index: -1, text: '' })
  const subtitles = clip ? [...(clip.generated_subtitles ?? []),
    ...(project.subtitles ?? []).filter(s => clip.subtitle_ids.includes(s.id))] : []
  const count = new Set(main.flatMap(c => c.subtitle_ids)).size
  const generated = main.reduce((n, c) => n + (c.generated_subtitles?.length ?? 0), 0)
  const asset = project.assets.find(a => a.id === clip?.asset_id)
  const thumbnails = main.map(c => {
    const seg = segments.find(s => s.segment_id === c.segment_id)
    return resolveApiUrl(planThumbnail(c, seg) || project.assets.find(a => a.id === c.asset_id)?.thumbnail_url)
  })
  const image = asset?.media_type === 'image'
  const url = image ? resolveApiUrl(asset.image_url) || thumbnails[index] : resolveApiUrl(asset?.proxy_url)
  const target = plan.project_settings.target_aspect
  const crop = !!plan.project_settings.story_mode && !!target && target !== 'auto'
  const aspect = crop ? target : project.aspect_ratio
  const ratio = aspectNumber(aspect)

  const stop = () => { video.current?.pause(); setPlaying(false) }
  useEffect(() => {
    const bed = audioBed.current
    if (!bed || !song || !clip || !playing || disabled || auditioning) return
    const element = video.current
    let active = true
    const resume = () => {
      if (!active) return
      bed.volume = song.volume
      bed.currentTime = clip.timeline_start % song.duration
      bed.play().catch(() => { if (active) setMusicError(true) })
    }
    const pause = () => bed.pause()
    if (image || (element && !element.paused)) resume()
    element?.addEventListener('playing', resume)
    element?.addEventListener('waiting', pause)
    return () => {
      active = false
      element?.removeEventListener('playing', resume)
      element?.removeEventListener('waiting', pause)
      pause()
    }
  }, [song, clip, playing, disabled, auditioning, image])
  const select = (at: number, play: boolean) => {
    if (disabled || at < 0 || at >= main.length) return
    if (play) {
      stopAudition()
      useEditorStore.getState().setIsPlaying(false)
    }
    setError('')
    setPosition(at)
    setPlaying(play)
  }
  const edit = (at: number, delta: -1 | 1 | 'remove' | 'reset') => {
    stop()
    setError('')
    const next = delta === 'reset' ? original.clips.map((_, i) => i) : movePlanIndex(order, at, delta)
    useInspectionStore.setState({ planOrder: next })
    setPosition(delta === 'reset' ? 0 : Math.min(next.length - 1, at + (delta === 'remove' ? 0 : delta)))
  }

  useEffect(() => {
    const container = list.current
    const row = container?.children[index] as HTMLElement | undefined
    if (!row || !container) return
    if (row.offsetTop < container.scrollTop || row.offsetTop + row.offsetHeight > container.scrollTop + container.clientHeight)
      container.scrollTop = row.offsetTop
  }, [index, order])
  useEffect(() => {
    setCue({ index: -1, text: '' })
    if (!playing || !clip) return
    if (disabled || auditioning) { setPlaying(false); return }
    const fail = (message: string) => { setPlaying(false); setError(message) }
    const next = () => {
      if (index + 1 < main.length) setPosition(index + 1)
      else { setPlaying(false); setPosition(0) }
    }
    if (!url) {
      fail('第 ' + (index + 1) + ' 镜缺少预览代理。可切换镜头，或等待代理生成后重试。')
      return
    }
    if (image) {
      const timer = window.setTimeout(next, (clip.source_end - clip.source_start) * 1000)
      return () => window.clearTimeout(timer)
    }
    if (video.current) return playProxyRange(video.current, clip, next, fail)
  }, [clip, url, image, index, main.length, playing, disabled, auditioning])

  return <div className="rc-result">
    {plan.warnings.length > 0 && <ul className="rc-warnings">{plan.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
    {!main.length ? <p>{plan.explanation || '没有符合条件的镜头。请调整筛选或补充素材。'}</p> : <>
      <div className="rc-preview">
        <div className="rc-monitor">
          <div className="rc-screen">
            <div className="rc-frame" data-crop={crop} style={{ aspectRatio: ratio, width: 'min(100%, ' + ratio * 100 + 'cqh)' }}>
              {playing && !image && url ?
                <video key={index} ref={video} src={url} playsInline preload="auto" aria-label="粗剪原声预览"
                  onTimeUpdate={event => {
                    const t = event.currentTarget.currentTime
                    const text = subtitles.filter(s => s.source_start <= t && t < s.source_end).map(s => s.text).join(' ')
                    if (cue.index !== index || cue.text !== text) setCue({ index, text })
                  }} /> :
                (image ? url : thumbnails[index]) ?
                  <img src={image ? url : thumbnails[index]} alt={clip.asset_name} onError={() => {
                    if (playing) { stop(); setError('无法加载该照片，请检查素材。') }
                  }} /> : <Film />}
              {playing && cue.index === index && cue.text && <span className="rc-caption">{cue.text}</span>}
            </div>
          </div>
          <div className="rc-bar">
            <button className="inspect-button" aria-label="上一镜" disabled={disabled || !index}
              onClick={() => select(index - 1, playing)}><ChevronLeft /></button>
            <button className="inspect-button" disabled={disabled}
              onClick={() => playing ? stop() : select(index, true)}>
              {playing ? <Square /> : <Play />}{playing ? '停止' : '从此顺播'}
            </button>
            <button className="inspect-button" aria-label="下一镜" disabled={disabled || index === main.length - 1}
              onClick={() => select(index + 1, playing)}><ChevronRight /></button>
            <span className="rc-tail">{index + 1} / {main.length}</span>
          </div>
          {song && <>
            <audio ref={audioBed} src={resolveApiUrl(song.audio_url)} loop preload="metadata" onError={() => setMusicError(true)} />
            <p>♫ {song.name}{song.bpm ? ' · ' + song.bpm + ' BPM' : ''}{song.duration < plan.estimated_duration_sec ? ' · 循环' : ''}</p>
            {musicError && <p role="alert">音乐试听不可用，请检查曲库。</p>}
          </>}
          {plan.project_settings.official_lut && <p>调色 · {plan.project_settings.official_lut}</p>}
          {(plan.project_settings.auto_subtitles || count > 0) &&
            <p>字幕 · 共 {count} 条，本机识别 {generated} 条。应用后可逐条校对。</p>}
          {!!subtitles.length && <p>本镜对白 · {subtitles.map(s => s.text).join(' / ')}</p>}
          <p>{aspect} {crop ? '居中裁切填满' : '完整显示'} · 代理硬切顺播。调色、转场和最终混音请在新时间轴检查。</p>
          {error && <p className="rc-error" role="alert">{error}</p>}
          <p className="rc-reason">{clip.reason}</p>
        </div>
        <div className="rc-shots">
          <div className="rc-bar">
            <b>{plan.sequence_name}</b>
            {plan !== original && <button className="inspect-button rc-tail" disabled={disabled} onClick={() => edit(0, 'reset')}>
              <RotateCcw />还原方案
            </button>}
          </div>
          <div className="rc-list" ref={list}>
            {main.map((c, i) => <div key={order[i]} className="rc-row" data-active={i === index}>
              <button className="rc-pick" aria-label={'从第 ' + (i + 1) + ' 镜顺播'} aria-pressed={i === index}
                disabled={disabled} onClick={() => select(i, true)} title={c.reason}>
                <span>{String(i + 1).padStart(2, '0')}</span>
                {thumbnails[i] ? <img loading="lazy" src={thumbnails[i]} alt="" /> : <Film />}
                <span className="rc-name">
                  <strong title={c.asset_name}>{ROLE_LABELS[c.role]?.label} · {c.asset_name}</strong>
                  <span>源 {time(c.source_start)} – {time(c.source_end)}</span>
                  <span>成片 {time(c.timeline_start)} · {audio[c.audio_policy]}{i ? ' · ' + transitions[c.transition_in] : ''}</span>
                </span>
              </button>
              {!overlays.length && <div className="rc-actions">
                <button aria-label={'上移第 ' + (i + 1) + ' 镜'} title="上移" disabled={disabled || !i}
                  onClick={() => edit(i, -1)}><ArrowUp /></button>
                <button aria-label={'下移第 ' + (i + 1) + ' 镜'} title="下移" disabled={disabled || i === main.length - 1}
                  onClick={() => edit(i, 1)}><ArrowDown /></button>
                <button aria-label={'移除第 ' + (i + 1) + ' 镜'} title="从方案移除" disabled={disabled || main.length === 1}
                  onClick={() => edit(i, 'remove')}><X /></button>
              </div>}
            </div>)}
          </div>
        </div>
      </div>
      {!!overlays.length && <details>
        <summary>另有 {overlays.length} 个叠加镜头，顺播只预览主轨。多轨顺序请应用后在时间轴调整。</summary>
        {overlays.map(c => <p key={c.order}>{c.track} · {c.asset_name} · {time(c.timeline_start)} – {time(c.timeline_end)} · {c.reason}</p>)}
      </details>}
      {plan.explanation && <details><summary>查看编排说明</summary><p>{plan.explanation}</p></details>}
    </>}
  </div>
}
