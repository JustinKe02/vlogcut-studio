import { useMemo, useState } from 'react'
import { useEditorStore } from '../store/editorStore'
import { audioDuration, getTimelineDuration } from '../utils/timeline'
import { beatGrid, beatSourceTime, timelineBeats, toggleBeat } from '../utils/musicTiming'
import { sliceAudio } from '../utils/timelineEdits'
import type { BgmClip } from '../types'

const button='rounded bg-[#232830] hover:bg-[#2b343c] text-zinc-200 border border-[#373d48] py-1 disabled:opacity-40'

export function BeatTools({item}:{item:BgmClip}) {
  const project=useEditorStore(s=>s.project)
  const locked=useEditorStore(s=>s.trackLocks['A'+((item.track_index ?? 0)+1)])
  const playhead=useEditorStore(s=>s.playhead)
  const [bpm,setBpm]=useState('120')
  const end=useMemo(()=>project ? getTimelineDuration(project.clips,project) : 0,[project])
  const videoEnd=useMemo(()=>project ? getTimelineDuration(project.clips) : 0,[project])
  const source=beatSourceTime(item,playhead,end)
  const hasBeat=source!==null && item.beat_markers?.some(t=>Math.abs(t-source)<=.06*(item.speed||1))
  const duration=audioDuration(item)
  if (!project) return null
  const edit=(patch:Partial<BgmClip>,message?:string)=>{
    const state=useEditorStore.getState()
    if (state.project !== project || locked || item.disabled) return
    state.updateBgm(item.id,patch)
    if (message && useEditorStore.getState().project !== project) state.showToast(message+'，可撤销','success')
  }
  function markers(points:number[]|null) {
    if (!points) return useEditorStore.getState().showToast('请输入 30 至 300 的 BPM，最多生成 30000 个节拍','info')
    edit({beat_markers:points})
  }
  const fit=videoEnd-item.timeline_start
  return <fieldset disabled={!!locked || !!item.disabled} className="text-[11px] space-y-1.5">
    <div className="flex gap-1 items-center justify-between">
      <strong className="text-zinc-300">节拍与长度</strong>
      <button disabled={fit<.1 || duration<=0} className={button+' px-2'}
        title="长于画面时裁到最后一帧，短于画面时循环至片尾。保留配乐起点。"
        onClick={()=>{
          if (fit < duration-1e-6)
            edit({...sliceAudio(item,0,fit),loop:false},'配乐已裁至最后一帧')
          else edit({loop:fit>duration+1e-6},fit>duration+1e-6 ? '配乐已循环至片尾' : '配乐已对齐画面')
        }}>适配画面时长</button>
    </div>
    <div className="grid grid-cols-2 gap-1.5">
      <button disabled={source===null} className={button} title="在当前播放头添加节拍，附近 60 毫秒已有节拍时移除该点"
        onClick={()=>markers(toggleBeat(item,playhead,end))}>{hasBeat ? '移除此处节拍' : '在此打点'}</button>
      <button className={button} disabled={!item.beat_markers?.length} onClick={()=>edit({beat_markers:[]},'已清空此段节拍')}>清空节拍</button>
    </div>
    <div className="flex gap-1.5 items-center">
      <label className="text-zinc-400">BPM <input type="number" min={30} max={300} step={.1} value={bpm}
        onChange={e=>setBpm(e.target.value)} aria-label="节拍速度 BPM"
        className="w-[58px] p-1 bg-black/40 border border-zinc-700 rounded text-zinc-200"/></label>
      <button className={button+' flex-1'} title="按变速后的听感设置 BPM，覆盖片段内原有打点"
        onClick={()=>markers(beatGrid(item,Number(bpm),playhead,end))}>按 BPM 排列</button>
    </div>
    <p className="text-zinc-400 leading-relaxed">以{source===null?'配乐起点':'播放头'}为基准，覆盖片段内节拍。{item.loop && '每轮同步更新。'}</p>
  </fieldset>
}

export function LoopTrail({item,end,scale}:{item:BgmClip;end:number;scale:number}) {
  const period=audioDuration(item)
  const from=item.timeline_start+period
  const width=(end-from)*scale
  const bars=useMemo(()=>{
    if (!item.loop || item.disabled || width < 2) return ''
    const points=timelineBeats(item,end)
    const commands:string[]=[]
    let prev=-10
    for (const t of points) {
      const x=Math.round((t-from)*scale)
      if (x>=0 && x-prev>=4) {
        commands.push('M'+x+' 0v4')
        prev=x
      }
    }
    return commands.join('')
  },[item,end,width,from,scale])
  if (!item.loop || item.disabled || period<=0 || width<2) return null
  return <div data-loop-trail={item.id} aria-hidden className="absolute top-1 bottom-1 pointer-events-none overflow-hidden rounded-r text-amber-200/75 text-[10px] pl-2 border-y border-r border-amber-200/20"
    style={{left:from*scale,width,background:'repeating-linear-gradient(120deg,#fbbf2412 0px 6px,transparent 6px 12px)'}}>
    {width>46 && <span>↻ 循环</span>}
    <svg className="absolute left-0 bottom-0.5" width="100%" height={4}>
      <path d={bars} stroke="#edba72" opacity={.7} strokeWidth={2}/>
    </svg>
  </div>
}
