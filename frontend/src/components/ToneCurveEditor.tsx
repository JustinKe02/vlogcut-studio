import React, { useEffect, useRef, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import type { ColorSettings, ToneCurvePoint } from '../types'

type CurveChannel = 'master' | 'r' | 'g' | 'b'

interface ToneCurveEditorProps {
  points?: ToneCurvePoint[]
  color?: ColorSettings
  onChange: (points: ToneCurvePoint[], skipHistory?: boolean) => void
  onChangeChannel?: (channel: CurveChannel, points: ToneCurvePoint[], skipHistory?: boolean) => void
  onCommitSnapshot: () => void
}

const DEFAULT_PTS: ToneCurvePoint[] = [
  { x: 0, y: 0 },
  { x: 0.33, y: 0.33 },
  { x: 0.67, y: 0.67 },
  { x: 1, y: 1 },
]

const PRESETS: Array<{ label: string; pts: ToneCurvePoint[] }> = [
  { label: '线性', pts: DEFAULT_PTS },
  {
    label: 'S型反差',
    pts: [
      { x: 0, y: 0 },
      { x: 0.33, y: 0.25 },
      { x: 0.67, y: 0.76 },
      { x: 1, y: 1 },
    ],
  },
  {
    label: '柔和提亮',
    pts: [
      { x: 0, y: 0.04 },
      { x: 0.33, y: 0.42 },
      { x: 0.67, y: 0.76 },
      { x: 1, y: 1 },
    ],
  },
  {
    label: '胶片褪黑',
    pts: [
      { x: 0, y: 0.1 },
      { x: 0.33, y: 0.34 },
      { x: 0.67, y: 0.68 },
      { x: 1, y: 0.94 },
    ],
  },
]

const CHANNEL_META: Record<CurveChannel, { label: string; stroke: string; activeCls: string }> = {
  master: { label: 'RGB', stroke: '#00D4DA', activeCls: 'bg-[#00D4DA]/20 text-[#00D4DA] border-[#00D4DA]/50' },
  r: { label: '红 R', stroke: '#F87171', activeCls: 'bg-red-500/20 text-red-300 border-red-400/50' },
  g: { label: '绿 G', stroke: '#4ADE80', activeCls: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/50' },
  b: { label: '蓝 B', stroke: '#60A5FA', activeCls: 'bg-blue-500/20 text-blue-300 border-blue-400/50' },
}

const W = 240
const H = 114
const PAD = 10

export const ToneCurveEditor: React.FC<ToneCurveEditorProps> = ({
  points,
  color,
  onChange,
  onChangeChannel,
  onCommitSnapshot,
}) => {
  const svgRef = useRef<SVGSVGElement>(null)
  const [channel, setChannel] = useState<CurveChannel>('master')
  const [dragIdx, setDragIdx] = useState<number | null>(null)

  const activeRawPts =
    channel === 'r'
      ? color?.tone_curve_r
      : channel === 'g'
        ? color?.tone_curve_g
        : channel === 'b'
          ? color?.tone_curve_b
          : color?.tone_curve ?? points

  const curPts: ToneCurvePoint[] =
    activeRawPts && activeRawPts.length >= 2
      ? [...activeRawPts].sort((a, b) => a.x - b.x)
      : DEFAULT_PTS

  const emitChange = (nextPts: ToneCurvePoint[], skipHistory = false) => {
    if (onChangeChannel) {
      onChangeChannel(channel, nextPts, skipHistory)
    } else if (channel === 'master') {
      onChange(nextPts, skipHistory)
    }
  }

  const toX = (x: number) => PAD + x * (W - PAD * 2)
  const toY = (y: number) => H - PAD - y * (H - PAD * 2)

  useEffect(() => {
    if (dragIdx === null) return
    const onMove = (e: MouseEvent) => {
      const svg = svgRef.current
      if (!svg) return
      const rect = svg.getBoundingClientRect()
      const px = ((e.clientX - rect.left) / rect.width) * W
      const py = ((e.clientY - rect.top) / rect.height) * H
      const ny = Math.round(Math.max(0, Math.min(1, (H - PAD - py) / (H - PAD * 2))) * 100) / 100
      const isEndpoint = dragIdx === 0 || dragIdx === curPts.length - 1
      let nx = curPts[dragIdx].x
      if (!isEndpoint) {
        const minX = curPts[dragIdx - 1].x + 0.04
        const maxX = curPts[dragIdx + 1].x - 0.04
        nx = Math.round(Math.max(minX, Math.min(maxX, (px - PAD) / (W - PAD * 2))) * 100) / 100
      }
      const next = curPts.map((p, idx) => (idx === dragIdx ? { x: nx, y: ny } : p))
      emitChange(next, true)
    }
    const onUp = () => setDragIdx(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [dragIdx, curPts, channel])

  const pathD = curPts
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${toX(p.x).toFixed(1)} ${toY(p.y).toFixed(1)}`)
    .join(' ')

  const meta = CHANNEL_META[channel]

  return (
    <div className="bg-[#1A1C22] border border-[#2B2F3A] rounded-lg p-2.5 space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-zinc-100">色调曲线 (RGB 通道)</span>
        <button
          onClick={() => emitChange([])}
          className="text-[10px] text-zinc-400 hover:text-zinc-100 flex items-center gap-0.5"
        >
          <RotateCcw className="w-2.5 h-2.5" />
          <span>重置当前</span>
        </button>
      </div>

      {/* RGB Channel Selector */}
      {onChangeChannel && (
        <div className="grid grid-cols-4 gap-1">
          {(['master', 'r', 'g', 'b'] as CurveChannel[]).map((ch) => (
            <button
              key={ch}
              onClick={() => setChannel(ch)}
              className={`py-0.5 rounded border text-[10px] font-medium transition ${
                channel === ch
                  ? CHANNEL_META[ch].activeCls
                  : 'bg-[#121318] border-[#262A34] text-zinc-400 hover:text-zinc-200'
              }`}
            >
              {CHANNEL_META[ch].label}
            </button>
          ))}
        </div>
      )}

      {channel === 'master' && (
        <div className="grid grid-cols-4 gap-1">
          {PRESETS.map((pr) => (
            <button
              key={pr.label}
              onClick={() => emitChange(pr.pts.map((p) => ({ ...p })))}
              className="py-0.5 rounded bg-[#121318] hover:bg-[#232734] border border-[#2A2E38] text-[10px] text-zinc-300"
            >
              {pr.label}
            </button>
          ))}
        </div>
      )}

      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        onDoubleClick={(e) => {
          if (curPts.length >= 7) return
          const svg = svgRef.current
          if (!svg) return
          const rect = svg.getBoundingClientRect()
          const px = ((e.clientX - rect.left) / rect.width) * W
          const py = ((e.clientY - rect.top) / rect.height) * H
          const nx = Math.round(Math.max(0.05, Math.min(0.95, (px - PAD) / (W - PAD * 2))) * 100) / 100
          const ny = Math.round(Math.max(0, Math.min(1, (H - PAD - py) / (H - PAD * 2))) * 100) / 100
          if (curPts.some((p) => Math.abs(p.x - nx) < 0.05)) return
          onCommitSnapshot()
          emitChange([...curPts, { x: nx, y: ny }].sort((a, b) => a.x - b.x), true)
        }}
        className="w-full h-[112px] rounded bg-[#0C0E12] border border-[#222631] select-none cursor-crosshair"
      >
        {/* Grid */}
        {[0.25, 0.5, 0.75].map((g) => (
          <g key={g}>
            <line x1={toX(g)} x2={toX(g)} y1={PAD} y2={H - PAD} stroke="#232732" strokeWidth={1} />
            <line x1={PAD} x2={W - PAD} y1={toY(g)} y2={toY(g)} stroke="#232732" strokeWidth={1} />
          </g>
        ))}
        {/* Diagonal linear reference */}
        <line
          x1={toX(0)}
          y1={toY(0)}
          x2={toX(1)}
          y2={toY(1)}
          stroke="#3F4656"
          strokeDasharray="3 3"
          strokeWidth={1}
        />
        <path d={pathD} fill="none" stroke={meta.stroke} strokeWidth={2} strokeLinejoin="round" />
        {curPts.map((pt, idx) => (
          <circle
            key={`${pt.x}_${idx}`}
            cx={toX(pt.x)}
            cy={toY(pt.y)}
            r={dragIdx === idx ? 5.5 : 4.5}
            fill={dragIdx === idx ? '#F59E0B' : meta.stroke}
            stroke="#090B0E"
            strokeWidth={1.5}
            className="cursor-move"
            onMouseDown={(e) => {
              if (e.button !== 0) return
              e.stopPropagation()
              onCommitSnapshot()
              setDragIdx(idx)
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              e.stopPropagation()
              if (idx === 0 || idx === curPts.length - 1 || curPts.length <= 2) return
              onCommitSnapshot()
              emitChange(curPts.filter((_, i) => i !== idx), true)
            }}
          />
        ))}
      </svg>
      <div className="text-[9px] text-zinc-500">双击空白添加控制点 · 右键中间点删除 · 导出 10-bit LUT 1:1 烘焙</div>
    </div>
  )
}
