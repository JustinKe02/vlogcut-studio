import type { BgmClip, ProjectState, SubtitleSegment } from '../types'
import type { MappedSubtitle } from './timeline'

export interface Lyric {
  text: string
  start: number | null
  end: number | null
  terms: string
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
    // Enhanced LRC inline word stamps do not belong in the displayed text.
    if (starts.length) line = line.replace(/<\d{1,4}:\d{1,2}(?:[.:]\d{1,3})?>/g, '').trim()
    if (!starts.length) lines.push({ text: line, start: null, end: null, terms: '', origin: '待校时' })
    for (const start of starts) lines.push({ text: line, start, end: null, terms: '', origin: 'LRC' })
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

/** LRC time is relative to the original song. Project a single pass onto the cut. */
export function lyricsForMusic(lines: Lyric[], music: BgmClip): Lyric[] {
  const speed = music.speed || 1
  const from = music.source_start || 0
  const to = music.source_end > from ? music.source_end : music.duration
  const time = (sec: number) => round(music.timeline_start + (sec - from) / speed)
  if (lines.some(l => l.start === null)) throw new Error('按音乐校时需要每句均有时间标签。')
  const result = lines.flatMap((line, i) => {
    const s = Math.max(from, line.start!)
    const e = Math.min(to, lyricEnd(lines, i, music.duration)!)
    if (e - s < speed * 0.08) return []
    return [{ ...line, start: time(s), end: time(e) }]
  })
  if (!result.length) throw new Error('当前音乐剪辑区间没有对应的歌词。')
  return result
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
    return {
      id: id + '_' + i, asset_id: '', source_start: start, source_end: end,
      timeline_start: start, timeline_end: end, track_index: track, text: line.text.trim(),
      is_silence: false, deleted: false, words: [],
      style_override: terms.length ? { animation: 'highlight', highlight_terms: terms }
        : { animation: karaoke ? 'karaoke' : 'none' },
    }
  })
  return {
    ...project, subtitle_track_count: Math.max(project.subtitle_track_count || 1, track + 1),
    subtitles: [...project.subtitles, ...cues],
  }
}
