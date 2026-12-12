import { PenEditor } from './PenMask'
import React, { useState } from 'react'
import type { MaskSettings } from '../types'
import { evaluateMaskAtLocalTime } from '../utils/maskKeyframes'

interface Props {
  stageRef: React.RefObject<HTMLDivElement | null>
  mask: MaskSettings
  localTime: number
  onStartDrag: () => void
  onChangeMask: (patch: Partial<MaskSettings>) => void
}

/**
 * Jianying Pro style interactive on-canvas mask gizmo:
 * - Drag center handle to reposition mask (center_x, center_y)
 * - Drag resize handle on perimeter to scale mask (size)
 * - Drag rotate handle to rotate mask (angle, Shift snaps to 15° increments)
 * - Drag feather handle to adjust edge softness (feather)
 */
export const OnCanvasMaskGizmo: React.FC<Props> = ({
  stageRef,
  mask,
  localTime,
  onStartDrag,
  onChangeMask,
}) => {
  const [dragInfo, setDragInfo] = useState<string | null>(null)

  const ev = evaluateMaskAtLocalTime(mask, localTime)
  if (ev.type === 'none') return null
  if (ev.type === 'pen') return <PenEditor mask={ev} start={onStartDrag} change={onChangeMask}/>

  const rect = stageRef.current?.getBoundingClientRect()
  const W = Math.max(100, rect?.width || 640)
  const H = Math.max(100, rect?.height || 360)
  const minDim = Math.min(W, H)

  const cxPx = ev.center_x * W
  const cyPx = ev.center_y * H
  const rad = (ev.angle * Math.PI) / 180
  const ca = Math.cos(rad)
  const sa = Math.sin(rad)

  // Convert mask-local isotropic units (in minDim pixels) to stage pixels.
  // Matches webglLut.ts: p = (uv - center) * aspect, r = (px*ca - py*sa, px*sa + py*ca)
  // Inverse: p = (rx*ca + ry*sa, -rx*sa + ry*ca)
  const toStage = (rxUnits: number, ryUnits: number) => ({
    x: cxPx + (rxUnits * ca + ryUnits * sa) * minDim,
    y: cyPx + (-rxUnits * sa + ryUnits * ca) * minDim,
  })

  const startMoveCenter = (e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    onStartDrag()
    const stRect = stageRef.current?.getBoundingClientRect()
    if (!stRect) return
    const onMove = (me: MouseEvent) => {
      const nx = Math.max(0.02, Math.min(0.98, (me.clientX - stRect.left) / Math.max(1, stRect.width)))
      const ny = Math.max(0.02, Math.min(0.98, (me.clientY - stRect.top) / Math.max(1, stRect.height)))
      const rx = Math.round(nx * 1000) / 1000
      const ry = Math.round(ny * 1000) / 1000
      setDragInfo(`中心 ${Math.round(rx * 100)}%, ${Math.round(ry * 100)}%`)
      onChangeMask({ center_x: rx, center_y: ry })
    }
    const onUp = () => {
      setDragInfo(null)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const startResize = (e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    onStartDrag()
    const stRect = stageRef.current?.getBoundingClientRect()
    if (!stRect) return
    const md = Math.min(stRect.width, stRect.height)
    const cpx = ev.center_x * stRect.width
    const cpy = ev.center_y * stRect.height
    const onMove = (me: MouseEvent) => {
      const px = (me.clientX - stRect.left - cpx) / Math.max(1, md)
      const py = (me.clientY - stRect.top - cpy) / Math.max(1, md)
      const ry = px * sa + py * ca
      let nextSize = ev.size
      if (ev.type === 'circle' || ev.type === 'rect' || ev.type === 'text') {
        const dist = Math.hypot(px, py)
        nextSize = Math.max(0.08, Math.min(1.0, dist * 2))
      } else if (ev.type === 'mirror') {
        nextSize = Math.max(0.08, Math.min(1.0, Math.abs(ry) / 0.45))
      } else {
        // linear: divider at ry = 0.5 - size => size = 0.5 - ry
        nextSize = Math.max(0.05, Math.min(1.0, 0.5 - ry))
      }
      const rounded = Math.round(nextSize * 1000) / 1000
      setDragInfo(`尺寸 ${Math.round(rounded * 100)}%`)
      onChangeMask({ size: rounded })
    }
    const onUp = () => {
      setDragInfo(null)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const startRotate = (e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    onStartDrag()
    const stRect = stageRef.current?.getBoundingClientRect()
    if (!stRect) return
    const cpx = ev.center_x * stRect.width
    const cpy = ev.center_y * stRect.height
    const onMove = (me: MouseEvent) => {
      const dx = me.clientX - stRect.left - cpx
      const dy = me.clientY - stRect.top - cpy
      // Handle sits along local -Y axis (upward in rotated frame: p = (-sa, -ca))
      // atan2(-dx, -dy) gives angle in radians where upward is 0°
      let deg = (Math.atan2(-dx, -dy) * 180) / Math.PI
      if (me.shiftKey) {
        deg = Math.round(deg / 15) * 15
      } else {
        for (const snap of [-180, -90, 0, 90, 180]) {
          if (Math.abs(deg - snap) < 3.5) {
            deg = snap
            break
          }
        }
      }
      const rounded = Math.round(Math.max(-180, Math.min(180, deg)) * 10) / 10
      setDragInfo(`旋转 ${rounded.toFixed(0)}°`)
      onChangeMask({ angle: rounded })
    }
    const onUp = () => {
      setDragInfo(null)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const startFeather = (e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    onStartDrag()
    const stRect = stageRef.current?.getBoundingClientRect()
    if (!stRect) return
    const md = Math.min(stRect.width, stRect.height)
    const baseY = ev.type === 'linear' ? 0.5 - ev.size : ev.type === 'mirror' ? ev.size * 0.45 : ev.size * 0.5
    const cpx = ev.center_x * stRect.width
    const cpy = ev.center_y * stRect.height
    const onMove = (me: MouseEvent) => {
      const px = (me.clientX - stRect.left - cpx) / Math.max(1, md)
      const py = (me.clientY - stRect.top - cpy) / Math.max(1, md)
      const ry = px * sa + py * ca
      const fVal = Math.max(0, Math.min(0.45, Math.abs(ry - baseY) * 1.15))
      const rounded = Math.round(fVal * 1000) / 1000
      setDragInfo(`羽化 ${Math.round(rounded * 100)}%`)
      onChangeMask({ feather: rounded })
    }
    const onUp = () => {
      setDragInfo(null)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  // Handle positions in stage pixels
  const rotDist =
    ev.type === 'circle' || ev.type === 'rect' || ev.type === 'text'
      ? Math.max(0.18, ev.size * 0.5 + 0.14)
      : ev.type === 'mirror'
        ? Math.max(0.2, ev.size * 0.45 + 0.14)
        : 0.24
  const rotHandle = toStage(0, -rotDist)

  const sizeHandle =
    ev.type === 'circle' || ev.type === 'rect' || ev.type === 'text'
      ? toStage(ev.size * 0.5, 0)
      : ev.type === 'mirror'
        ? toStage(0.18, ev.size * 0.45)
        : toStage(0, 0.5 - ev.size)

  const featherBaseY =
    ev.type === 'linear' ? 0.5 - ev.size : ev.type === 'mirror' ? ev.size * 0.45 : ev.size * 0.5
  const featherHandle = toStage(0, featherBaseY + Math.max(0.05, ev.feather * 0.8))

  const halfPx = ev.size * 0.5 * minDim
  const mirrorHalfPx = ev.size * 0.45 * minDim
  const linearOffPx = (0.5 - ev.size) * minDim

  return (
    <div className="absolute inset-0 pointer-events-none z-30 overflow-hidden select-none">
      {/* SVG Shape Outline */}
      <svg className="absolute inset-0 w-full h-full pointer-events-none">
        <g transform={`translate(${cxPx}, ${cyPx}) rotate(${-ev.angle})`}>
          {/* Rotation stem */}
          <line
            x1={0}
            y1={0}
            x2={0}
            y2={-rotDist * minDim}
            stroke="#FBBF24"
            strokeWidth={1.25}
            strokeDasharray="3 3"
            opacity={0.85}
          />
          {ev.type === 'circle' && (
            <circle
              cx={0}
              cy={0}
              r={halfPx}
              fill="none"
              stroke="#FBBF24"
              strokeWidth={1.75}
              strokeDasharray="6 4"
            />
          )}
          {ev.type === 'rect' && (
            <rect
              x={-halfPx}
              y={-halfPx}
              width={halfPx * 2}
              height={halfPx * 2}
              fill="none"
              stroke="#FBBF24"
              strokeWidth={1.75}
              strokeDasharray="6 4"
            />
          )}
          {ev.type === 'linear' && (
            <>
              <line
                x1={-W}
                y1={linearOffPx}
                x2={W}
                y2={linearOffPx}
                stroke="#FBBF24"
                strokeWidth={2}
              />
              <line
                x1={0}
                y1={linearOffPx}
                x2={0}
                y2={linearOffPx + Math.max(18, ev.feather * minDim * 0.8)}
                stroke="#38BDF8"
                strokeWidth={1.5}
                strokeDasharray="3 2"
              />
            </>
          )}
          {ev.type === 'mirror' && (
            <>
              <line
                x1={-W}
                y1={-mirrorHalfPx}
                x2={W}
                y2={-mirrorHalfPx}
                stroke="#FBBF24"
                strokeWidth={1.75}
                strokeDasharray="6 4"
              />
              <line
                x1={-W}
                y1={mirrorHalfPx}
                x2={W}
                y2={mirrorHalfPx}
                stroke="#FBBF24"
                strokeWidth={1.75}
                strokeDasharray="6 4"
              />
            </>
          )}
        </g>
      </svg>

      {/* Center Move Handle */}
      <div
        onMouseDown={startMoveCenter}
        style={{ left: cxPx, top: cyPx }}
        className="pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 w-5 h-5 rounded-full bg-amber-400/25 border-2 border-amber-400 cursor-move flex items-center justify-center shadow-[0_0_8px_rgba(251,191,36,0.75)] hover:scale-115 transition"
        title="拖动移动蒙版中心位置"
      >
        <div className="w-1.5 h-1.5 rounded-full bg-amber-300" />
      </div>

      {/* Size Handle */}
      <div
        onMouseDown={startResize}
        style={{ left: sizeHandle.x, top: sizeHandle.y }}
        className="pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-sm bg-amber-400 border-2 border-[#0B0D11] cursor-ew-resize shadow hover:scale-125 transition"
        title="拖动调整蒙版尺寸"
      />

      {/* Rotation Handle */}
      <div
        onMouseDown={startRotate}
        style={{ left: rotHandle.x, top: rotHandle.y }}
        className="pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 w-5 h-5 rounded-full bg-[#111318]/90 border-2 border-amber-400 text-amber-300 text-[10px] font-bold flex items-center justify-center cursor-grab active:cursor-grabbing shadow hover:scale-115 transition"
        title="拖动旋转蒙版角度（按住 Shift 按 15° 吸附）"
      >
        ↻
      </div>

      {/* Feather Handle */}
      <div
        onMouseDown={startFeather}
        style={{ left: featherHandle.x, top: featherHandle.y }}
        className="pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-sky-400 border-2 border-[#0B0D11] cursor-ns-resize shadow hover:scale-125 transition"
        title="拖动调整蒙版羽化柔边程度"
      />

      {/* Live Drag Readout Pill */}
      {dragInfo && (
        <div
          style={{ left: Math.max(60, Math.min(W - 60, cxPx)), top: Math.max(24, cyPx - 32) }}
          className="absolute -translate-x-1/2 px-2 py-0.5 rounded bg-black/85 border border-amber-400/70 text-amber-200 text-[10px] font-mono whitespace-nowrap shadow-lg"
        >
          {dragInfo}
        </div>
      )}
    </div>
  )
}
