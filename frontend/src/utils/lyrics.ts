import type { BgmClip, ProjectState, SubtitleSegment } from '../types'
import type { MappedSubtitle } from './timeline'

export interface Lyric {
  text: string
  start: number | null
  end: number | null
  terms: string
  stamps?: {word:string; offset:number}[]
  origin: 'LRC' | '手动' | '匹配' | '待校时'
}

const round = (t: number) => Math.round(t * 1000) / 1000
const normalized = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

export function parseLyrics(text: string): Lyric[] {
  const offset = Number(text.match(/^\s*\[offset:\s*([+-]?\d+)\]\s*$/im)?.[1] || 0) / 1000
  const lines: Lyric[] = []
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r\n?|\n/)) {
    let line = raw.trim()
    if (!line || /^\[(?:ar|ti|al|by|offset|length|re|ve|au|tool|la|id):.*\]$/i.test(line)) continue
    const starts = []
    for (;;) {
      const tag = line.match(/^\[(\d{1,4}):([0-5]?\d)(?:[.:](\d{1,3}))?\]/)
      if (!tag) break
      starts.push(round(Number(tag[1]) * 60 + Number(tag[2]) + Number('0.' + (tag[3] || 0)) + offset))
      line = line.slice(tag[0].length).trim()
    }
    if (/^\[\d+:/.test(line)) throw new Error('时间标签格式有误，请检查 ' + line.slice(0, 30))
    // Store Enhanced LRC offsets relative to the first line tag. Repeated
    // chorus tags and manual shifts then preserve the same word rhythm.
    const tags = starts.length ? Array.from(line.matchAll(/<(\d{1,4}):([0-5]?\d)(?:[.:](\d{1,3}))?>/g)) : []
    const stamps: NonNullable<Lyric['stamps']> = []
    let endOffset: number | undefined
    if (tags.length) {
      const prefix = line.slice(0,tags[0].index)
      if (prefix.trim()) stamps.push({word:prefix,offset:0})
      let previous = 0
      for (let j=0;j<tags.length;j++) {
        const tag = tags[j]
        const at = round(+tag[1]*60 + +tag[2] + Number('0.'+(tag[3]||0)) + offset - starts[0])
        if (at < previous) throw new Error('逐词时间应按先后排列，请检查 ' + raw.slice(0,28))
        previous = at
        const word = line.slice(tag.index!+tag[0].length,tags[j+1]?.index)
        if (word) stamps.push({word,offset:at})
        else if (j === tags.length-1) endOffset = at
      }
      line = stamps.map(s=>s.word).join('').trim()
    }
    if (!starts.length) lines.push({ text: line, start: null, end: null, terms: '', origin: '待校时' })
    for (const start of starts) lines.push({ text:line, start, end:endOffset==null?null:round(start+endOffset),
      stamps:stamps.length ? stamps : undefined, terms:'', origin:'LRC' })
    if (lines.length > 1500) throw new Error('单次最多导入 1500 句，请分段导入。')
  }
  if (lines.every(l => l.start !== null)) lines.sort((a, b) => a.start! - b.start!)
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].text && lines[i].start != null) lines[i - 1].end = lines[i].start
  }
  const result = lines.filter(l => l.text)
  if (!result.length) throw new Error('没有找到歌词，请导入 UTF-8 编码的 LRC 或每行一句的文本。')
  return result
}

/** Align a contiguous run of normalized characters, even across ASR cue boundaries.
 * Keep repeated choruses in chronological order. Never replace manual or LRC anchors. */
export function alignLyrics(lines: Lyric[], speech: MappedSubtitle[]): Lyric[] {
  const parts: string[] = []
  const times: Array<[number, number]> = []
  for (const sub of speech) {
    const words = sub.words || []
    const units = words.length && normalized(words.map(w => w.word).join('')) === normalized(sub.text)
      ? words : [{ word: sub.text, start: sub.start, end: sub.end }]
    for (const unit of units) {
      const t = normalized(unit.word)
      if (!t || unit.end <= unit.start) continue
      parts.push(t)
      const step = (unit.end - unit.start) / t.length
      for (let i = 0; i < t.length; i++) times.push([unit.start + i * step, unit.start + (i + 1) * step])
    }
  }
  const stream = parts.join('')
  let cursor = 0
  return lines.map((line, idx) => {
    if (line.start !== null) {
      const anchor = line.end ?? line.start + 0.001
      while (cursor < times.length && times[cursor][0] < anchor) cursor++
      return line
    }
    const phrase = normalized(line.text)
    if (!phrase) return line
    const nextAnchor = lines.slice(idx + 1).find(l => l.start !== null)?.start ?? Infinity
    let hit = stream.indexOf(phrase, cursor)
    while (hit >= 0) {
      const start = times[hit][0]
      const end = times[hit + phrase.length - 1][1]
      if (start >= nextAnchor) break
      // Don't bridge unrelated utterances separated by a long silence.
      if (end <= nextAnchor && end - start >= 0.08 &&
          !times.slice(hit, hit + phrase.length - 1).some((t, i) => times[hit + i + 1][0] - t[1] > 1.5)) {
        cursor = hit + phrase.length
        return { ...line, start: round(start), end: round(end), origin: '匹配' }
      }
      hit = stream.indexOf(phrase, hit + 1)
    }
    return line
  })
}

export function keywordList(raw: string): string[] {
  return [...new Set(raw.split(/[,，、;；\n]/).map(s => s.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
}

export function splitEmphasis(text: string, terms?: string[]) {
  const pattern = terms?.length
    ? new RegExp('(' + terms.map(t => t.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')).join('|') + ')', 'g')
    : /(\d+(?:\.\d+)?%?|[A-Za-z0-9\-]+|非常|最美|必去|推荐|日落|好吃|震撼|重要|第一)/g
  return text.split(pattern)
}

export function emptyLyricTrack(project: ProjectState) {
  const occupied = new Set(project.subtitles.map(s => s.track_index ?? 0))
  // Keep T1 free for future speech recognition whenever possible.
  return [1, 2, 3, 4, 5, 0].find(i => {
    const key = 'T' + (i + 1)
    return !occupied.has(i) && !project.track_locks?.[key] && !project.track_hidden?.[key] && !project.track_muted?.[key]
  })
}

export function lyricEnd(lines: Lyric[], i: number, duration: number) {
  const line = lines[i]
  if (line.end !== null || line.start === null) return line.end
  const next = lines[i + 1]?.start
  const end = next ?? line.start + 3
  return round(duration > line.start ? Math.min(end, duration) : end)
}

/** LRC time is relative to the source. Trim, retime and repeat only the audible section. */
export function lyricsForMusic(lines: Lyric[], music: BgmClip, timelineEnd = 0): Lyric[] {
  const speed = music.speed || 1
  const from = music.source_start || 0
  const to = music.source_end > from ? music.source_end : music.duration
  const time = (sec: number) => round(music.timeline_start + (sec - from) / speed)
  if (lines.some(l => l.start === null)) throw new Error('按音乐校时需要每句均有时间标签。')
  const result = lines.flatMap((line, i) => {
    const s = Math.max(from, line.start!)
    const e = Math.min(to, lyricEnd(lines, i, music.duration)!)
    if (e - s < speed * 0.08) return []
    const stamps = line.stamps?.map(stamp => ({...stamp,
      offset: Math.max(0,round((Math.min(line.start!+stamp.offset,e)-s)/speed))}))
    return [{ ...line, start: time(s), end: time(e), stamps }]
  })
  if (!result.length) throw new Error('当前音乐剪辑区间没有对应的歌词。')
  const period=(to-from)/speed
  if (!music.loop || period<=0 || timelineEnd <= music.timeline_start+period) return result
  const all = [...result]
  for (let pass=1;music.timeline_start+pass*period < timelineEnd-.079;pass++) {
    for (const row of result) {
      const start = round(row.start+pass*period)
      const end = Math.min(round(timelineEnd), round(row.end+pass*period))
      if (end-start < .08-1e-6) continue
      if (all.length >= 1500) throw new Error('循环后的歌词超过 1500 句，请分段校时。')
      all.push({...row,start,end,stamps:row.stamps?.map(stamp=>({...stamp,offset:Math.min(stamp.offset,round(end-start))}))})
    }
  }
  return all
}

export function lyricError(lines: Lyric[], duration: number) {
  let prev = 0
  for (let i = 0; i < lines.length; i++) {
    const { start, text } = lines[i]
    const end = lyricEnd(lines, i, duration)
    const label = '第 ' + (i + 1) + ' 句'
    if (!text.trim()) return label + ' 没有文字'
    if (keywordList(lines[i].terms).some(t => !text.includes(t))) return label + ' 的重点词与歌词不匹配'
    if (start === null || end === null) return label + ' 尚未打点'
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > 86400) return label + ' 的时间应在 0 至 86400 秒内'
    if (end - start < 0.08 - 1e-6) return label + ' 至少需要 0.08 秒，请检查先后顺序'
    if (start < prev) return label + ' 与上一句重叠'
    prev = end
  }
  return ''
}

export function addLyrics(project: ProjectState, lines: Lyric[], duration: number, karaoke: boolean): ProjectState {
  const track = emptyLyricTrack(project)
  if (track === undefined || !lines.length) throw new Error('需要空闲字幕轨和有效歌词')
  const issue = lyricError(lines, duration)
  if (issue) throw new Error(issue)
  const id = 'lyric_' + Math.random().toString(36).slice(2)
  const cues: SubtitleSegment[] = lines.map((line, i) => {
    const start = line.start!
    const end = lyricEnd(lines, i, duration)!
    const terms = keywordList(line.terms)
    const stamps = line.stamps ?? []
    const aligned = stamps.map(stamp => stamp.word).join('').trim() === line.text.trim()
    const words = aligned ? stamps.map((stamp,j) => ({
      word:stamp.word, start:Math.min(end,round(start+stamp.offset)),
      end:stamps[j+1] ? Math.min(end,round(start+stamps[j+1].offset)) : end, deleted:false,
    })) : []
    return {
      id: id + '_' + i, asset_id: '', source_start: start, source_end: end,
      timeline_start: start, timeline_end: end, track_index: track, text: line.text.trim(),
      is_silence: false, deleted: false, words,
      style_override: terms.length ? { animation: 'highlight', highlight_terms: terms }
        : { animation: karaoke ? 'karaoke' : 'none' },
    }
  })
  return {
    ...project, subtitle_track_count: Math.max(project.subtitle_track_count || 1, track + 1),
    subtitles: [...project.subtitles, ...cues],
  }
}
