import React, { useEffect, useRef, useState } from 'react'
import { Plus, RotateCcw, Trash2 } from 'lucide-react'
import type { SpeedCurvePoint, SpeedCurvePreset, TimelineClip } from '../types'
import { clipDuration, SPEED_CURVE_PRESETS } from '../utils/timeline'

interface SpeedCurveEditorProps {
  clip: TimelineClip
  playhead: number
  onChange: (preset: SpeedCurvePreset, points: SpeedCurvePoint[], skipHistory?: boolean) => void
  onCommitSnapshot: () => void
}

const MIN_Y = 0.2
const MAX_Y = 5.0
const SVG_W = 248
const SVG_H = 114
const PAD_X = 12
const PAD_Y = 12

function speedToY(spd: number): number {
  const norm = (Math.max(MIN_Y, Math.min(MAX_Y, spd)) - MIN_Y) / (MAX_Y - MIN_Y)
  return SVG_H - PAD_Y - norm * (SVG_H - PAD_Y * 2)
}

function yToSpeed(py: number): number {
  const norm = (SVG_H - PAD_Y - py) / (SVG_H - PAD_Y * 2)
  const raw = MIN_Y + Math.max(0, Math.min(1, norm)) * (MAX_Y - MIN_Y)
  return Math.round(raw * 20) / 20
}

function xToPx(x: number): number {
  return PAD_X + Math.max(0, Math.min(1, x)) * (SVG_W - PAD_X * 2)
}

function pxToX(px: number): number {
  return Math.max(0, Math.min(1, (px - PAD_X) / (SVG_W - PAD_X * 2)))
}

function buildMiniPath(points: SpeedCurvePoint[]): string {
  if (!points.length) return 'M 2 14 L 38 14'
  return points
    .map((p, i) => {
      const x = 2 + p.x * 36
      const y = 18 - ((Math.min(4.2, Math.max(0.2, p.y)) - 0.2) / 4.0) * 15
      return `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`
    })
    .join(' ')
}

export const SpeedCurveEditor: React.FC<SpeedCurveEditorProps> = ({
  clip,
  playhead,
  onChange,
  onCommitSnapshot,
}) => {
  const svgRef = useRef<SVGSVGElement>(null)
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null)
  const [dragIdx, setDragIdx] = useState<number | null>(null)

  const preset = clip.speed_curve_preset || 'none'
  const points: SpeedCurvePoint[] =
    clip.speed_curve && clip.speed_curve.length >= 2
      ? [...clip.speed_curve].sort((a, b) => a.x - b.x)
      : [
          { x: 0, y: 1 },
          { x: 0.5, y: 1 },
          { x: 1, y: 1 },
        ]

  const effDur = clipDuration(clip)
  const origDur = Math.max(0.05, clip.source_end - clip.source_start)
  const localProgress =
    playhead >= clip.timeline_start && playhead <= clip.timeline_start + effDur
      ? Math.max(0, Math.min(1, (playhead - clip.timeline_start) / Math.max(0.05, effDur)))
      : null

  useEffect(() => {
    if (dragIdx === null) return
    const onMove = (e: MouseEvent) => {
      const svg = svgRef.current
      if (!svg) return
      const rect = svg.getBoundingClientRect()
      const px = ((e.clientX - rect.left) / rect.width) * SVG_W
      const py = ((e.clientY - rect.top) / rect.height) * SVG_H
      const nextSpd = yToSpeed(py)
      const isEdge = dragIdx === 0 || dragIdx === points.length - 1
      let nextX = points[dragIdx].x
      if (!isEdge) {
        const minX = points[dragIdx - 1].x + 0.04
        const maxX = points[dragIdx + 1].x - 0.04
        nextX = Math.round(Math.max(minX, Math.min(maxX, pxToX(px))) * 1000) / 1000
      }
      const nextPts = points.map((p, idx) => (idx === dragIdx ? { x: nextX, y: nextSpd } : p))
      onChange('custom', nextPts, true)
    }
    const onUp = () => setDragIdx(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [dragIdx, points, onChange])

  const handleSelectPreset = (key: Exclude<SpeedCurvePreset, 'custom'>) => {
    const def = SPEED_CURVE_PRESETS[key]
    setSelectedIdx(null)
    onChange(key, def.points.map((p) => ({ ...p })))
  }

  const handleAddPoint = (e: React.MouseEvent<SVGSVGElement>) => {
    const svg = svgRef.current
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    const px = ((e.clientX - rect.left) / rect.width) * SVG_W
    const py = ((e.clientY - rect.top) / rect.height) * SVG_H
    const nx = Math.round(Math.max(0.04, Math.min(0.96, pxToX(px))) * 1000) / 1000
    const ny = yToSpeed(py)
    if (points.some((p) => Math.abs(p.x - nx) < 0.035)) return
    const nextPts = [...points, { x: nx, y: ny }].sort((a, b) => a.x - b.x)
    onChange('custom', nextPts)
  }

  const handleAddMidpointBtn = () => {
    let bestGap = 0
    let insertX = 0.5
    let insertY = 1.5
    for (let i = 0; i < points.length - 1; i++) {
      const gap = points[i + 1].x - points[i].x
      if (gap > bestGap) {
        bestGap = gap
        insertX = Math.round(((points[i].x + points[i + 1].x) / 2) * 1000) / 1000
        insertY = Math.round(((points[i].y + points[i + 1].y) / 2) * 20) / 20
      }
    }
    const nextPts = [...points, { x: insertX, y: insertY }].sort((a, b) => a.x - b.x)
    onChange('custom', nextPts)
  }

  const handleDeleteSelected = () => {
    if (selectedIdx === null || selectedIdx <= 0 || selectedIdx >= points.length - 1) return
    const nextPts = points.filter((_, i) => i !== selectedIdx)
    setSelectedIdx(null)
    onChange('custom', nextPts)
  }

  const pathD = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xToPx(p.x).toFixed(1)} ${speedToY(p.y).toFixed(1)}`)
    .join(' ')
  const areaD = `${pathD} L ${xToPx(1).toFixed(1)} ${(SVG_H - PAD_Y).toFixed(1)} L ${xToPx(0).toFixed(1)} ${(SVG_H - PAD_Y).toFixed(1)} Z`

  const presetKeys = Object.keys(SPEED_CURVE_PRESETS) as Array<Exclude<SpeedCurvePreset, 'custom'>>

  return (
    <div className="space-y-2">
      {/* Jianying Curve Preset Cards */}
      <div className="grid grid-cols-4 gap-1">
        {presetKeys.map((k) => {
          const item = SPEED_CURVE_PRESETS[k]
          const active = preset === k
          return (
            <button
              key={k}
              onClick={() => handleSelectPreset(k)}
              className={`p-1 rounded border text-center transition flex flex-col items-center ${
                active
                  ? 'border-[#00D4DA] bg-[#00D4DA]/15 text-[#00D4DA]'
                  : 'border-[#2A2D35] bg-[#16181F] text-zinc-300 hover:border-zinc-500'
              }`}
            >
              <svg viewBox="0 0 40 20" className="w-9 h-4">
                <path
                  d={buildMiniPath(item.points)}
                  fill="none"
                  stroke={active ? '#00D4DA' : '#71717A'}
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span className="text-[9px] leading-tight mt-0.5 truncate w-full">{item.label}</span>
            </button>
          )
        })}
      </div>

      {/* Interactive SVG Curve Graph */}
      <div className="bg-[#111318] border border-[#2B2F3B] rounded-lg p-2 space-y-1.5">
        <div className="flex items-center justify-between text-[10px]">
          <span className="text-zinc-400">
            拖动圆点调速 · 双击加点
          </span>
          <span className="font-mono text-[#00D4DA]">
            {origDur.toFixed(1)}s → {effDur.toFixed(1)}s
          </span>
        </div>

        <svg
          ref={svgRef}
          viewBox={`0 0 ${SVG_W} ${SVG_H}`}
          onDoubleClick={handleAddPoint}
          className="w-full h-[116px] rounded bg-[#0C0E12] border border-[#222631] cursor-crosshair select-none"
        >
          <defs>
            <linearGradient id="speedCurveFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#00D4DA" stopOpacity="0.32" />
              <stop offset="100%" stopColor="#00D4DA" stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {/* Horizontal reference lines: 5x, 3x, 1x baseline, 0.2x */}
          {[5, 3, 1, 0.2].map((spd) => {
            const y = speedToY(spd)
            const isBase = spd === 1
            return (
              <g key={spd}>
                <line
                  x1={PAD_X}
                  x2={SVG_W - PAD_X}
                  y1={y}
                  y2={y}
                  stroke={isBase ? '#00D4DA' : '#262A35'}
                  strokeOpacity={isBase ? 0.45 : 0.85}
                  strokeDasharray={isBase ? '3 3' : undefined}
                  strokeWidth={1}
                />
                <text x={3} y={y + 3} fontSize={7} fill={isBase ? '#00D4DA' : '#636A7B'}>
                  {spd}x
                </text>
              </g>
            )
          })}

          {/* Filled curve area + polyline */}
          <path d={areaD} fill="url(#speedCurveFill)" />
          <path
            d={pathD}
            fill="none"
            stroke="#00D4DA"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />

          {/* Live Playhead cursor */}
          {localProgress !== null && (
            <line
              x1={xToPx(localProgress)}
              x2={xToPx(localProgress)}
              y1={PAD_Y - 4}
              y2={SVG_H - PAD_Y + 4}
              stroke="#F59E0B"
              strokeWidth={1.3}
            />
          )}

          {/* Draggable Control Nodes */}
          {points.map((pt, idx) => {
            const cx = xToPx(pt.x)
            const cy = speedToY(pt.y)
            const isSel = selectedIdx === idx || dragIdx === idx
            return (
              <g key={idx}>
                <circle
                  cx={cx}
                  cy={cy}
                  r={isSel ? 6 : 4.6}
                  fill={isSel ? '#F59E0B' : '#00D4DA'}
                  stroke="#090B0E"
                  strokeWidth={1.6}
                  className="cursor-grab active:cursor-grabbing"
                  onMouseDown={(e) => {
                    e.stopPropagation()
                    onCommitSnapshot()
                    setSelectedIdx(idx)
                    setDragIdx(idx)
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    if (idx > 0 && idx < points.length - 1) {
                      onChange(
                        'custom',
                        points.filter((_, i) => i !== idx),
                      )
                      setSelectedIdx(null)
                    }
                  }}
                />
                {isSel && (
                  <text
                    x={Math.min(SVG_W - 28, Math.max(18, cx))}
                    y={Math.max(10, cy - 8)}
                    textAnchor="middle"
                    fontSize={8}
                    fill="#FDE68A"
                    fontFamily="monospace"
                  >
                    {pt.y.toFixed(2)}x
                  </text>
                )}
              </g>
            )
          })}
        </svg>

        {/* Bottom Node Controls */}
        <div className="flex items-center justify-between gap-1 text-[10px]">
          <button
            onClick={handleAddMidpointBtn}
            className="px-2 py-1 rounded bg-[#1E222D] hover:bg-[#2A2F3E] text-zinc-200 flex items-center gap-1"
          >
            <Plus className="w-3 h-3 text-[#00D4DA]" />
            <span>加点</span>
          </button>
          <button
            onClick={handleDeleteSelected}
            disabled={selectedIdx === null || selectedIdx <= 0 || selectedIdx >= points.length - 1}
            className="px-2 py-1 rounded bg-[#1E222D] hover:bg-red-500/20 disabled:opacity-35 text-zinc-300 hover:text-red-300 flex items-center gap-1"
          >
            <Trash2 className="w-3 h-3" />
            <span>删节点</span>
          </button>
          <button
            onClick={() => handleSelectPreset('none')}
            className="px-2 py-1 rounded bg-[#1E222D] hover:bg-[#2A2F3E] text-zinc-400 hover:text-zinc-200 flex items-center gap-1"
          >
            <RotateCcw className="w-3 h-3" />
            <span>重置</span>
          </button>
        </div>
      </div>
    </div>
  )
}
