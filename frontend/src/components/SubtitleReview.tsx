import React, { useMemo, useState } from 'react'
import { formatTimecode, type MappedSubtitle } from '../utils/timeline'
import { reviewSubtitles } from '../utils/subtitleReview'

type Language = 'primary' | 'secondary' | 'both'
interface Props {
  subs: MappedSubtitle[]
  portrait: boolean
  onJump: (sub: MappedSubtitle) => void
  onExport: (language: Language, includeHidden: boolean) => Promise<void>
}

export function SubtitleReview({ subs, portrait, onJump, onExport }: Props) {
  const [checkTranslation, setCheckTranslation] = useState(() => subs.some(s => s.secondary_text?.trim()))
  const [language, setLanguage] = useState<Language>('primary')
  const [busy, setBusy] = useState(false)
  const [includeHidden, setIncludeHidden] = useState(false)
  const limit = portrait ? 14 : 20
  const issues = useMemo(() => reviewSubtitles(subs, limit, checkTranslation), [subs, limit, checkTranslation])
  return (
    <div className="flex-1 min-h-0 overflow-y-auto text-xs text-zinc-200">
      <div className="p-3 space-y-2 border-b border-[#30343c]">
        <div className="flex justify-between items-center gap-2">
          <strong>待复核 {issues.length} / {subs.length} 条</strong>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={checkTranslation} onChange={e => setCheckTranslation(e.target.checked)}
              className="accent-[#00D4DA]" />检查译文
          </label>
        </div>
        <p className="text-[11px] leading-5 text-zinc-400">
          按当前时间线检查同轨重叠、短于 0.6 秒、每行超过 {limit} 字或每秒超过 7 字。英文按半宽估算。点击条目定位，在右侧修改。
        </p>
        <div className="flex gap-2">
          <select aria-label="SRT 导出语言" value={language} onChange={e => setLanguage(e.target.value as Language)}
            className="min-w-0 flex-1 rounded border border-[#30343c] bg-[#101115] px-2">
            <option value="primary">仅原文</option>
            <option value="secondary">仅译文</option>
            <option value="both">原文与译文</option>
          </select>
          <button className="rounded bg-[#00D4DA] text-[#101115] font-semibold px-3 py-1.5 disabled:opacity-40"
            disabled={!subs.length || busy} onClick={async () => {
              setBusy(true)
              try { await onExport(language, includeHidden) } finally { setBusy(false) }
            }}>{busy ? '导出中…' : '导出 SRT'}</button>
        </div>
        <label className="flex items-center gap-1 text-[11px] text-zinc-400">
          <input type="checkbox" checked={includeHidden} onChange={e => setIncludeHidden(e.target.checked)}
            className="accent-[#00D4DA]" />独立 SRT 也包含已隐藏字幕轨
        </label>
        {language !== 'primary' && <p className="text-[11px] text-zinc-400">
          {language === 'secondary' ? '缺少译文的条目会跳过，保留其余时间码。' : '缺少译文的条目仅保留原文。'}
        </p>}
      </div>
      <div className="p-2 space-y-1.5">
        {!issues.length && <p className="text-zinc-400 text-center py-6">{subs.length ? '未发现上述问题' : '当前时间线上还没有字幕'}</p>}
        {issues.map(({ sub, notes }, i) => (
          <button key={i} onClick={() => onJump(sub)}
            className="block w-full text-left rounded-md p-2 bg-[#1C1E24] hover:bg-[#252933] focus:ring-1 focus:ring-[#00D4DA]">
            <div className="text-[11px] font-mono text-zinc-400">T{sub.track_index + 1} · {formatTimecode(sub.start)} – {formatTimecode(sub.end)}</div>
            <div className="my-1 break-words">{sub.text || '（空字幕）'}</div>
            {checkTranslation && sub.secondary_text && <div className="text-zinc-400 break-words mb-1">{sub.secondary_text}</div>}
            <div className="text-[11px] text-amber-300">{notes.join(' · ')}</div>
          </button>
        ))}
      </div>
    </div>
  )
}
