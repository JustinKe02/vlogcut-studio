import React, { useEffect, useRef, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import type { ToneCurvePoint } from '../types'

interface ToneCurveEditorProps {
  points?: ToneCurvePoint[]
  onChange: (points: ToneCurvePoint[], skipHistory?: boolean) => void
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

const W = 240
const H = 110
const PAD = 10

export const ToneCurveEditor: React.FC<ToneCurveEditorProps> = ({
  points,
  onChange,
  onCommitSnapshot,
}) => {
  const svgRef = useRef<SVGSVGElement>(null)
  const [dragIdx, setDragIdx] = useState<number | null>(null)

  const curPts: ToneCurvePoint[] =
    points && points.length === 4 ? [...points].sort((a, b) => a.x - b.x) : DEFAULT_PTS

  const toX = (x: number) => PAD + x * (W - PAD * 2)
  const toY = (y: number) => H - PAD - y * (H - PAD * 2)

  useEffect(() => {
    if (dragIdx === null) return
    const onMove = (e: MouseEvent) => {
      const svg = svgRef.current
      if (!svg) return
      const rect = svg.getBoundingClientRect()
      const py = ((e.clientY - rect.top) / rect.height) * H
      const ny = Math.round(Math.max(0, Math.min(1, (H - PAD - py) / (H - PAD * 2))) * 100) / 100
      const next = curPts.map((p, idx) => (idx === dragIdx ? { x: p.x, y: ny } : p))
      onChange(next, true)
    }
    const onUp = () => setDragIdx(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [dragIdx, curPts, onChange])

  const pathD = curPts
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${toX(p.x).toFixed(1)} ${toY(p.y).toFixed(1)}`)
    .join(' ')

  return (
    <div className="bg-[#1A1C22] border border-[#2B2F3A] rounded-lg p-2.5 space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-zinc-100">明暗色调曲线 (Tone Curve)</span>
        <button
          onClick={() => onChange([])}
          className="text-[10px] text-zinc-400 hover:text-zinc-100 flex items-center gap-0.5"
        >
          <RotateCcw className="w-2.5 h-2.5" />
          <span>重置</span>
        </button>
      </div>

      <div className="grid grid-cols-4 gap-1">
        {PRESETS.map((pr) => (
          <button
            key={pr.label}
            onClick={() => onChange(pr.pts.map((p) => ({ ...p })))}
            className="py-0.5 rounded bg-[#121318] hover:bg-[#232734] border border-[#2A2E38] text-[10px] text-zinc-300"
          >
            {pr.label}
          </button>
        ))}
      </div>

      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-[108px] rounded bg-[#0C0E12] border border-[#222631] select-none"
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
        <path d={pathD} fill="none" stroke="#00D4DA" strokeWidth={2} strokeLinejoin="round" />
        {curPts.map((pt, idx) => (
          <circle
            key={idx}
            cx={toX(pt.x)}
            cy={toY(pt.y)}
            r={dragIdx === idx ? 5.5 : 4.5}
            fill={dragIdx === idx ? '#F59E0B' : '#00D4DA'}
            stroke="#090B0E"
            strokeWidth={1.5}
            className="cursor-ns-resize"
            onMouseDown={(e) => {
              e.stopPropagation()
              onCommitSnapshot()
              setDragIdx(idx)
            }}
          />
        ))}
      </svg>
    </div>
  )
}
