import type { MappedSubtitle } from './timeline'

// Count approximate full-width characters, not UTF-16 code units.
function width(text: string) {
  let n = 0
  for (const ch of text.trim()) n += ch.codePointAt(0)! < 128 ? 0.5 : 1
  return n
}

export function reviewSubtitles(subs: MappedSubtitle[], lineLimit: number, checkTranslation: boolean) {
  const issues = subs.map(() => new Set<string>())
  const longest = new Map<number, number>()
  // Input follows mapSubtitlesToTimeline's start-time order. A long caption can
  // overlap multiple shorter ones even when consecutive entries don't intersect.
  subs.forEach((sub, i) => {
    const duration = sub.end - sub.start
    const notes = issues[i]
    if (!sub.text.trim()) notes.add('原文为空，导出会跳过')
    if (duration < 0.6 - 1e-6) notes.add('停留不足 0.6 秒')
    if (checkTranslation && !sub.secondary_text?.trim()) notes.add('缺少译文')
    for (const [label, text] of [['原文', sub.text], ['译文', sub.secondary_text || '']]) {
      if (!text.trim() || (label === '译文' && !checkTranslation)) continue
      const lines = text.split(/\r?\n/).map(width)
      if (lines.some(n => n > lineLimit)) notes.add(label + '单行过长')
      if (lines.reduce((a, b) => a + b, 0) > duration * 7 + 1e-6) notes.add(label + '阅读过快')
    }
    const prev = longest.get(sub.track_index)
    if (prev !== undefined && subs[prev].end - sub.start > 0.001) {
      notes.add('同轨重叠')
      issues[prev].add('同轨重叠')
    }
    if (prev === undefined || sub.end > subs[prev].end) longest.set(sub.track_index, i)
  })
  return subs.flatMap((sub, i) => issues[i].size ? [{ sub, notes: [...issues[i]] }] : [])
}
