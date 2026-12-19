import type { SubtitleSegment, TranscriptWord } from '../types'

export type PunctuationStyle = 'clean' | 'keep' | 'none'

const TRAILING_SOFT_RE = /[，,。、；;：:.]+$/
const ALL_PUNCT_RE = /[，,。！？!?、；;：:…]+/g

export function visualWidth(text: string): number {
  let n = 0
  for (const ch of (text || '').trim()) {
    n += (ch.codePointAt(0) ?? 0) < 128 ? 0.5 : 1
  }
  return n
}

const visible = (s: string) => (s || '').replace(/\s+/g, '')

export function isStandaloneSubtitle(sub: SubtitleSegment): boolean {
  return (sub.timeline_start != null && sub.timeline_end != null) || !sub.asset_id
}

function formatLinePunctuation(text: string, mode: PunctuationStyle): string {
  let t = text.trim()
  if (mode === 'clean') {
    t = t.replace(TRAILING_SOFT_RE, '').replace(/[，,、；;]+/g, ' ').replace(/\s+/g, ' ').trim()
  } else if (mode === 'none') {
    t = t.replace(ALL_PUNCT_RE, ' ').replace(/\s+/g, ' ').trim()
  }
  return t
}

function sliceSyncedWords(sub: SubtitleSegment, leftText: string, rightText: string): {
  mid: number | null
  leftWords: TranscriptWord[]
  rightWords: TranscriptWord[]
} {
  const words = sub.words || []
  if (!words.length || visible(words.map(w => w.word).join('')) !== visible(sub.text)) {
    return { mid: null, leftWords: [], rightWords: [] }
  }
  const targetLeft = visible(leftText).length
  if (targetLeft <= 0) return { mid: null, leftWords: [], rightWords: [] }
  let acc = 0
  for (let i = 0; i < words.length; i++) {
    const wLen = visible(words[i].word).length
    if (acc + wLen === targetLeft && i < words.length - 1) {
      const leftWords = words.slice(0, i + 1)
      const rightWords = words.slice(i + 1)
      if (visible(rightWords.map(w => w.word).join('')) === visible(rightText)) {
        const mid = Math.round(((leftWords[leftWords.length - 1].end + rightWords[0].start) / 2) * 1000) / 1000
        return { mid, leftWords, rightWords }
      }
    }
    acc += wLen
    if (acc > targetLeft) break
  }
  return { mid: null, leftWords: [], rightWords: [] }
}

export function splitSubtitlePair(
  sub: SubtitleSegment,
  cursorPos: number,
  makeId: () => string,
): [SubtitleSegment, SubtitleSegment] | null {
  const leftText = sub.text.slice(0, cursorPos).trim()
  const rightText = sub.text.slice(cursorPos).trim()
  if (!leftText || !rightText) return null

  const standalone = isStandaloneSubtitle(sub)
  const baseS = standalone ? (sub.timeline_start ?? sub.source_start) : sub.source_start
  const baseE = standalone ? (sub.timeline_end ?? sub.source_end) : sub.source_end
  const synced = sliceSyncedWords(sub, leftText, rightText)
  const ratio = Math.max(0.15, Math.min(0.85, cursorPos / Math.max(1, sub.text.length)))
  const rawMid = synced.mid !== null && synced.mid > baseS + 0.05 && synced.mid < baseE - 0.05
    ? synced.mid
    : Math.round((baseS + (baseE - baseS) * ratio) * 1000) / 1000
  const mid = Math.max(baseS + 0.05, Math.min(baseE - 0.05, rawMid))

  if (standalone) {
    return [
      { ...sub, text: leftText, source_start: baseS, source_end: mid, timeline_start: baseS, timeline_end: mid, words: synced.leftWords },
      { ...sub, id: makeId(), text: rightText, source_start: mid, source_end: baseE, timeline_start: mid, timeline_end: baseE, words: synced.rightWords },
    ]
  }
  return [
    { ...sub, text: leftText, source_end: mid, words: synced.leftWords },
    { ...sub, id: makeId(), text: rightText, source_start: mid, words: synced.rightWords },
  ]
}

export function splitLongLine(text: string, maxWidth: number): string[] {
  const txt = text.trim()
  if (!txt || visualWidth(txt) <= maxWidth) return txt ? [txt] : []

  const parts = txt
    .split(/(?<=[，,。！？!?、；;：:])/)
    .map(x => x.trim())
    .filter(Boolean)
  const chunks: string[] = []
  let buf = ''
  for (const pt of parts) {
    if (buf && visualWidth(buf + pt) > maxWidth) {
      chunks.push(buf)
      buf = pt
    } else {
      buf += pt
    }
  }
  if (buf) chunks.push(buf)

  const balanced: string[] = []
  for (const ch of chunks) {
    let rem = ch
    while (visualWidth(rem) > maxWidth) {
      const total = visualWidth(rem)
      const target = total <= maxWidth * 1.75 ? total / 2 : maxWidth * 0.85
      let acc = 0
      let cut = rem.length
      const chars = Array.from(rem)
      for (let i = 0; i < chars.length; i++) {
        acc += (chars[i].codePointAt(0) ?? 0) < 128 ? 0.5 : 1
        if (acc >= target) {
          cut = i + 1
          break
        }
      }
      cut = Math.max(1, Math.min(chars.length - 1, cut))
      balanced.push(chars.slice(0, cut).join('').trim())
      rem = chars.slice(cut).join('').trim()
    }
    if (rem) balanced.push(rem)
  }
  return balanced.filter(Boolean)
}

export function resegmentSubtitlesList(
  subtitles: SubtitleSegment[],
  maxChars: number,
  punctuationMode: PunctuationStyle | null,
  trackLocks: Record<string, boolean>,
  makeId: () => string,
): { subtitles: SubtitleSegment[]; changed: number } {
  let changed = 0
  const out: SubtitleSegment[] = []
  for (const s of subtitles) {
    const trackKey = 'T' + ((s.track_index ?? 0) + 1)
    if (s.is_silence || s.deleted || trackLocks[trackKey]) {
      out.push(s)
      continue
    }
    const rawPieces = splitLongLine(s.text, maxChars)
    const finalChunks = rawPieces
      .map(c => (punctuationMode ? formatLinePunctuation(c, punctuationMode) : c))
      .filter(Boolean)

    if (finalChunks.length === 0) {
      out.push(s)
      continue
    }
    if (finalChunks.length === 1) {
      if (finalChunks[0] !== s.text) {
        changed++
        out.push({ ...s, text: finalChunks[0], words: [] })
      } else {
        out.push(s)
      }
      continue
    }

    changed++
    const standalone = isStandaloneSubtitle(s)
    const baseS = standalone ? (s.timeline_start ?? s.source_start) : s.source_start
    const baseE = standalone ? (s.timeline_end ?? s.source_end) : s.source_end
    const span = Math.max(0.2, baseE - baseS)
    const weights = finalChunks.map(c => Math.max(1, visualWidth(c)))
    const totalW = weights.reduce((a, b) => a + b, 0)
    let cur = baseS

    finalChunks.forEach((ch, ci) => {
      const dt = (weights[ci] / totalW) * span
      const nxt = ci === finalChunks.length - 1 ? baseE : Math.round((cur + dt) * 1000) / 1000
      const start = Math.round(cur * 1000) / 1000
      out.push({
        ...s,
        id: ci === 0 ? s.id : makeId(),
        text: ch,
        source_start: start,
        source_end: nxt,
        ...(standalone ? { timeline_start: start, timeline_end: nxt } : {}),
        words: [],
      })
      cur = nxt
    })
  }
  return { subtitles: out, changed }
}
