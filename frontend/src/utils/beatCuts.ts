import type { ProjectState, TimelineClip } from '../types'
import { clipDuration, computeTransitionOverlap, frameTime, getTimelineDuration, recomputeV1, timelineOffsetToSourceInfo } from './timeline'
import { sliceVideo, matchingGroups } from './timelineEdits'
import { timelineBeats } from './musicTiming'

export function beatCuts(project:ProjectState, musicId:string, step:1|2|4, selected?:string[]) {
  const music = project.bgm_clips.find(b=>b.id===musicId)
  if (!music || music.disabled || !music.beat_markers?.length) throw new Error('请先在有效配乐上添加节拍')
  const times = timelineBeats(music,getTimelineDuration(project.clips,project))
  const beats:number[] = []
  for (let i=0;i<times.length;i+=step) {
    const at = frameTime(times[i],project.fps)
    if (!beats.length || at-beats[beats.length-1]>=.35-1e-6) beats.push(at)
  }
  if (beats.length < 1) throw new Error('当前配乐区间没有可用的鼓点')
  const main = project.clips.filter(c=>c.track==='V1' && !c.disabled).sort((a,b)=>a.timeline_start-b.timeline_start)
  const targets = selected ? main.filter(c=>selected.includes(c.id)) : main
  if (!targets.length) throw new Error('请先选择要卡点的主轨片段')
  if (matchingGroups(project,targets.map(c=>({kind:'clip',id:c.id}))).length)
    throw new Error('卡点会改变片段时长，请先解除目标片段的编组')
  if (targets.some(c=>c.is_compound || c.sync_master_id)) throw new Error('复合或多机位片段需先解散再卡点')
  const finish = (clips:TimelineClip[], message:string) => ({
    clips:recomputeV1(clips,project.magnet_enabled), message,
  })
  if (targets.length === 1) {
    const c=targets[0]
    const idx=main.indexOf(c)
    const duration=clipDuration(c)
    // Preserve the available overlap at both ends, including very long transitions.
    const head=Math.max(.35,computeTransitionOverlap(main[idx-1],c)/.45)
    const tail=Math.max(.35,computeTransitionOverlap(c,main[idx+1])/.45)
    const cuts=beats.map(t=>t-c.timeline_start).filter(t=>t>=head && t<=duration-tail)
    if (!cuts.length) throw new Error('片段内没有合适的鼓点，请检查入出点和转场长度')
    if (cuts.length>1000) throw new Error('单次切点超过 1000 个，请先选一段或增加节拍间隔')
    const ends=[...cuts,duration]
    const pieces=ends.map((end,i)=>{
      const piece=sliceVideo(c,i===0 ? 0 : ends[i-1],end)
      if (i) {
        piece.id='clip_'+Math.random().toString(36).slice(2)
        piece.transition_in=undefined
        piece.audio={...piece.audio,fade_in:0,audio_lead_in:0}
        if (piece.animation) piece.animation={...piece.animation,in_type:'none'}
      }
      if (i<cuts.length) {
        piece.audio={...piece.audio,fade_out:0,audio_trail_out:0}
        if (piece.animation) piece.animation={...piece.animation,out_type:'none'}
      }
      return piece
    })
    return finish(project.clips.flatMap(item=>item.id===c.id ? pieces : [item]),'已按每 '+step+' 拍切成 '+pieces.length+' 段，可撤销')
  }

  const assets=new Map(project.assets.map(a=>[a.id,a]))
  const ids=new Set(targets.map(c=>c.id))
  const changed=new Map<string,TimelineClip>()
  let beat=0
  let cursor=0
  let prev:TimelineClip|undefined
  for (const original of main) {
    let c=original
    const overlap=computeTransitionOverlap(prev,c)
    const start=project.magnet_enabled ? Math.max(0,cursor-overlap) : Math.max(c.timeline_start,cursor-overlap)
    if (ids.has(c.id)) {
      const minLength=Math.max(.35,overlap/.45)
      while(beat<beats.length && beats[beat] < start+minLength-1e-6) beat++
      if (beat<beats.length) {
        const wanted=beats[beat]-start
        const asset=assets.get(c.asset_id)
        const current=clipDuration(c)
        const speed=timelineOffsetToSourceInfo(c,current).instantSpeed
        const extra=Math.max(0,(asset?.duration || c.source_end)-c.source_end)/Math.max(.05,speed)
        // If the source is too short for this beat, keep this shot intact.
        if ((asset?.media_type==='image' && wanted<=60) || wanted<=current+extra+1e-6) {
          if (Math.abs(current-wanted)>.0001) {
            c=sliceVideo(c,0,wanted)
            changed.set(c.id,c)
          }
          beat++
        }
      }
    }
    cursor=start+clipDuration(c)
    prev=c
  }
  if (!changed.size) throw new Error('没有需要调整的镜头，请检查配乐和素材余量')
  return finish(project.clips.map(c=>changed.get(c.id) || c),'已按每 '+step+' 拍调整 '+changed.size+' 个镜头，可撤销')
}
