/** Display millisecond precision while keeping whole seconds short. The export request
 * always uses its original unrounded times. */
function clock(seconds: number) {
  const ms = Math.round(Math.max(0, seconds) * 1000)
  const parts = [Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
  if (ms >= 3600000) parts.unshift(Math.floor(ms / 3600000))
  const fraction = ms % 1000 ? '.' + String(ms % 1000).padStart(3, '0') : ''
  return parts.map(n => String(n).padStart(2, '0')).join(':') + fraction
}

export function durationLabel(value: number) {
  const seconds = Math.round(Math.max(0, value) * 1000) / 1000
  if (seconds < 60) return seconds + ' 秒'
  return clock(seconds)
}

interface Props {
  duration: number
  selection: { start: number; end: number } | null
  selected: boolean
  fromClips: boolean
  description: string
  onChange: (selected: boolean) => void
}

export function ExportRange({ duration, selection, selected, fromClips, description, onChange }: Props) {
  const partial = selected && selection
  const start = partial ? selection.start : 0
  const end = partial ? selection.end : duration
  const position = (t: number) => duration > 0 ? Math.min(100, Math.max(0, t / duration * 100)) : 0
  const rangeName = fromClips ? '仅导出所选片段范围' : '仅导出 I/O 选区'
  const ticks = duration >= 3600 ? 2 : 4

  return <section className="vc-export-range">
    <div className="vc-range-heading">
      <strong>导出范围</strong>
      <span>{description}</span>
    </div>
    <div className="vc-range-choices" role="radiogroup" aria-label="导出范围">
      <label>
        <input type="radio" name="vc-export-range" value="full" checked={!partial}
          aria-label="整条时间线" onChange={() => onChange(false)} />
        <span>整条时间线<small>{clock(0)} – {clock(duration)}</small></span>
        <strong>{durationLabel(duration)}</strong>
      </label>
      <label>
        <input type="radio" name="vc-export-range" value="selection" disabled={!selection}
          checked={Boolean(partial)} aria-label={rangeName} onChange={() => onChange(true)} />
        <span>{fromClips ? '仅导出所选片段' : '仅导出选区'}
          <small>{selection ? clock(selection.start) + ' – ' + clock(selection.end) : '在时间线上按 I、O 设置入出点'}</small>
        </span>
        {selection && <strong>{durationLabel(selection.end - selection.start)}</strong>}
      </label>
    </div>
    {duration > 0 && <div className="vc-range-ruler" role="img" aria-label={`导出范围 ${clock(start)} 至 ${clock(end)}`}>
      <div className="vc-range-bar">
        <div style={{ left:position(start) + '%', width:Math.max(0, position(end) - position(start)) + '%' }} />
      </div>
      <div className="vc-range-ticks" aria-hidden="true">
        {Array.from({length:ticks+1}, (_,i) =>
          <span key={i} style={{left:(100*i/ticks) + '%'}}>{clock(duration*i/ticks)}</span>)}
      </div>
    </div>}
  </section>
}
