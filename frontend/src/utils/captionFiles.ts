import type { SubtitleSegment } from '../types'

export type CaptionFormat = 'srt' | 'vtt' | 'txt' | 'lrc'
export type CaptionLanguage = 'display' | 'primary' | 'secondary' | 'both'
export interface CaptionOptions {
  formats: CaptionFormat[]
  language: CaptionLanguage
  include_hidden: boolean
  split_tracks: boolean
  track_index: number | null
  range_start: number | null
  range_end: number | null
}
export interface CaptionFiles {
  count: number
  missing_translations: number
  files: {path:string; url:string; name:string; format:CaptionFormat; track_index:number|null; count:number}[]
}

export async function readCaptionFile(file: File) {
  if (file.size > 8*1024*1024) throw new Error('字幕文件超过 8 MB，请分段导入')
  const data = new Uint8Array(await file.arrayBuffer())
  if (data[0]===255 && data[1]===254) return new TextDecoder('utf-16le').decode(data)
  if (data[0]===254 && data[1]===255) return new TextDecoder('utf-16be').decode(data)
  try { return new TextDecoder('utf-8',{fatal:true}).decode(data) }
  catch { return new TextDecoder('gb18030',{fatal:true}).decode(data) }
}

function seconds(token:string) {
  const match = token.match(/^(?:(\d{1,3}):)?([0-5]?\d):([0-5]\d)[.,](\d{1,3})$/)
  return match ? Number(match[1] ?? 0)*3600 + Number(match[2])*60 + Number(match[3]) + Number('0.'+match[4]) : NaN
}

const entities:Record<string,string> = {amp:'&',lt:'<',gt:'>',nbsp:' ',quot:'"',apos:"'",lrm:'\u200e',rlm:'\u200f'}
function plain(text:string) {
  return text.replace(/<\/?(?:b|u|i|ruby|rt|c|v|lang|font)(?:[.\s][^<>]*)?>/gi,'')
    .replace(/<(?:\d+:)?\d{2}:\d{2}\.\d{3}>/g,'').replace(/&([a-z]+);/gi,(s,k) => entities[k] ?? s).trim()
}

export function parseCaptions(text:string, track:number, translation=true) {
  const content=text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n').trim()
  const format=/^WEBVTT(?:\s|$)/.test(content) ? 'WebVTT' : 'SRT'
  const cues:SubtitleSegment[]=[]
  const id='sub_file_'+Math.random().toString(36).slice(2)
  let invalid=0
  for (const block of content.split(/\n[\t ]*\n+/)) {
    const lines=block.trim().split('\n')
    if (format==='WebVTT' && /^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0])) continue
    const index=lines.findIndex(line => line.includes('-->'))
    if (index < 0) continue
    const range=lines[index].trim().match(/^(\S+)\s*-->\s*(\S+)/)
    const start=seconds(range?.[1]||''), end=seconds(range?.[2]||'')
    const body=lines.slice(index+1).map(plain).filter(Boolean)
    if (!body.length || !Number.isFinite(start) || !Number.isFinite(end) || end-start < .06-1e-6) {
      invalid++
      continue
    }
    cues.push({id:id+'_'+cues.length,asset_id:'',track_index:track,
      source_start:start,source_end:end,timeline_start:start,timeline_end:end,
      text:translation ? body[0] : body.join('\n'),secondary_text:translation ? body.slice(1).join('\n') : '',
      words:[],is_silence:false,deleted:false})
  }
  cues.sort((a,b)=>a.source_start-b.source_start)
  return {format,cues,invalid}
}
