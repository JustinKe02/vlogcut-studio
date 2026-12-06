import React, { useEffect, useRef } from 'react'
import type { ColorSettings } from '../types'
import { getPreviewCanvas } from '../utils/webglLut'

/** Live Real-Time RGB Histogram + Luma Distribution Scope sampled from the WebGL Preview Canvas */
export const ColorScopesCanvas: React.FC = () => {
  const scopeRef = useRef<HTMLCanvasElement>(null)
  const offRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const off = document.createElement('canvas')
    off.width = 96
    off.height = 54
    offRef.current = off
    const offCtx = off.getContext('2d', { willReadFrequently: true })

    const draw = () => {
      const dst = scopeRef.current
      const src = getPreviewCanvas()
      if (!dst || !offCtx) return
      const ctx = dst.getContext('2d')
      if (!ctx) return

      const w = dst.width
      const h = dst.height
      ctx.fillStyle = '#0D0E12'
      ctx.fillRect(0, 0, w, h)

      // Subtle reference grid
      ctx.strokeStyle = 'rgba(255,255,255,0.07)'
      ctx.lineWidth = 1
      for (let i = 1; i < 4; i++) {
        const y = Math.round((h * i) / 4) + 0.5
        ctx.beginPath()
        ctx.moveTo(0, y)
        ctx.lineTo(w, y)
        ctx.stroke()
      }

      if (!src || src.width < 4 || src.height < 4) {
        ctx.fillStyle = '#52525B'
        ctx.font = '10px monospace'
        ctx.fillText('RGB 示波器待命...', 8, h / 2 + 3)
        return
      }

      try {
        offCtx.drawImage(src, 0, 0, off.width, off.height)
        const img = offCtx.getImageData(0, 0, off.width, off.height).data
        const bins = 64
        const rH = new Uint32Array(bins)
        const gH = new Uint32Array(bins)
        const bH = new Uint32Array(bins)
        const lH = new Uint32Array(bins)
        let maxC = 1

        for (let i = 0; i < img.length; i += 4) {
          const r = img[i] >> 2
          const g = img[i + 1] >> 2
          const b = img[i + 2] >> 2
          const l = Math.min(63, Math.round(0.299 * r + 0.587 * g + 0.114 * b))
          if (++rH[r] > maxC) maxC = rH[r]
          if (++gH[g] > maxC) maxC = gH[g]
          if (++bH[b] > maxC) maxC = bH[b]
          if (++lH[l] > maxC) maxC = lH[l]
        }

        const drawCurve = (arr: Uint32Array, stroke: string, fill: string) => {
          ctx.beginPath()
          ctx.moveTo(0, h)
          for (let i = 0; i < bins; i++) {
            const x = (i / (bins - 1)) * w
            const norm = Math.sqrt(arr[i] / maxC)
            const y = h - norm * (h - 6)
            ctx.lineTo(x, y)
          }
          ctx.lineTo(w, h)
          ctx.closePath()
          ctx.fillStyle = fill
          ctx.fill()
          ctx.strokeStyle = stroke
          ctx.lineWidth = 1.2
          ctx.stroke()
        }

        ctx.globalCompositeOperation = 'screen'
        drawCurve(rH, 'rgba(248,113,113,0.9)', 'rgba(239,68,68,0.22)')
        drawCurve(gH, 'rgba(74,222,128,0.9)', 'rgba(34,197,94,0.22)')
        drawCurve(bH, 'rgba(96,165,250,0.9)', 'rgba(59,130,246,0.22)')
        ctx.globalCompositeOperation = 'source-over'
        drawCurve(lH, 'rgba(255,255,255,0.55)', 'rgba(255,255,255,0.06)')
      } catch {
        // ignore cross-origin or empty canvas frame
      }
    }

    draw()
    const id = window.setInterval(draw, 220)
    return () => window.clearInterval(id)
  }, [])

  return (
    <div className="bg-[#111217] border border-[#282C38] rounded-lg p-2 space-y-1">
      <div className="flex items-center justify-between text-[10px]">
        <span className="font-semibold text-zinc-200">实时 RGB 直方图示波器</span>
        <span className="font-mono text-[9px] text-zinc-500">R · G · B · Luma</span>
      </div>
      <canvas ref={scopeRef} width={264} height={64} className="w-full h-16 rounded border border-[#1E212B] block" />
    </div>
  )
}

/** Interactive 2D Circular Color Wheel for Shadows / Midtones / Highlights */
const SingleColorWheel: React.FC<{
  label: string
  r: number
  g: number
  b: number
  onChange: (r: number, g: number, b: number) => void
}> = ({ label, r, g, b, onChange }) => {
  const wheelRef = useRef<HTMLDivElement>(null)
  // Convert RGB offset back into 2D wheel position (x = R - (G+B)/2, y = (B - G) * 0.866)
  const vx = Math.max(-1, Math.min(1, (r - (g + b) * 0.5) / 0.35))
  const vy = Math.max(-1, Math.min(1, ((b - g) * 0.866) / 0.35))

  const handleClientPoint = (clientX: number, clientY: number) => {
    const el = wheelRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const rad = rect.width / 2
    let nx = (clientX - (rect.left + rad)) / rad
    let ny = (clientY - (rect.top + rad)) / rad
    const mag = Math.hypot(nx, ny)
    if (mag > 1) {
      nx /= mag
      ny /= mag
    }
    // Map (nx, ny) angle to balanced zero-sum RGB tint in [-0.35, 0.35]
    const ang = Math.atan2(ny, nx)
    const str = Math.min(1, mag) * 0.35
    const nr = Math.round(Math.cos(ang) * str * 1000) / 1000
    const ng = Math.round(Math.cos(ang - (2 * Math.PI) / 3) * str * 1000) / 1000
    const nb = Math.round(Math.cos(ang + (2 * Math.PI) / 3) * str * 1000) / 1000
    onChange(nr, ng, nb)
  }

  return (
    <div className="flex flex-col items-center gap-1">
      <div
        ref={wheelRef}
        onMouseDown={(e) => {
          e.preventDefault()
          handleClientPoint(e.clientX, e.clientY)
          const onMove = (ev: MouseEvent) => handleClientPoint(ev.clientX, ev.clientY)
          const onUp = () => {
            window.removeEventListener('mousemove', onMove)
            window.removeEventListener('mouseup', onUp)
          }
          window.addEventListener('mousemove', onMove)
          window.addEventListener('mouseup', onUp)
        }}
        onDoubleClick={() => onChange(0, 0, 0)}
        className="w-20 h-20 rounded-full relative cursor-crosshair border border-[#343A4B] shadow-inner"
        style={{
          background:
            'radial-gradient(circle, rgba(24,26,32,0.92) 0%, rgba(24,26,32,0.18) 65%, transparent 100%), conic-gradient(from 90deg, #ff4d4d, #ffd24d, #4dff88, #4de8ff, #5c7cff, #ff4de8, #ff4d4d)',
        }}
        title={`${label}色轮 — 拖动偏色，双击复位`}
      >
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div className="w-1 h-1 rounded-full bg-white/40" />
        </div>
        <div
          style={{
            left: `${50 + vx * 42}%`,
            top: `${50 + vy * 42}%`,
          }}
          className="absolute -ml-1.5 -mt-1.5 w-3 h-3 rounded-full bg-white border-2 border-[#090B0E] shadow pointer-events-none"
        />
      </div>
      <span className="text-[10px] text-zinc-300">{label}</span>
    </div>
  )
}

export const ThreeWayColorWheels: React.FC<{
  color: ColorSettings
  onChange: (patch: Partial<ColorSettings>) => void
}> = ({ color, onChange }) => {
  const hasAny =
    Math.abs(color.wheel_shadows_r || 0) > 0.005 ||
    Math.abs(color.wheel_shadows_g || 0) > 0.005 ||
    Math.abs(color.wheel_shadows_b || 0) > 0.005 ||
    Math.abs(color.wheel_mids_r || 0) > 0.005 ||
    Math.abs(color.wheel_mids_g || 0) > 0.005 ||
    Math.abs(color.wheel_mids_b || 0) > 0.005 ||
    Math.abs(color.wheel_highs_r || 0) > 0.005 ||
    Math.abs(color.wheel_highs_g || 0) > 0.005 ||
    Math.abs(color.wheel_highs_b || 0) > 0.005

  return (
    <div className="bg-[#1A1C22] border border-[#2B2F3A] rounded-lg p-2.5 space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-zinc-100">电影三向色轮 (影/中/高)</span>
        {hasAny && (
          <button
            onClick={() =>
              onChange({
                wheel_shadows_r: 0,
                wheel_shadows_g: 0,
                wheel_shadows_b: 0,
                wheel_mids_r: 0,
                wheel_mids_g: 0,
                wheel_mids_b: 0,
                wheel_highs_r: 0,
                wheel_highs_g: 0,
                wheel_highs_b: 0,
              })
            }
            className="text-[10px] text-zinc-400 hover:text-[#00D4DA]"
          >
            复位色轮
          </button>
        )}
      </div>
      <div className="grid grid-cols-3 gap-1 pt-0.5">
        <SingleColorWheel
          label="阴影"
          r={color.wheel_shadows_r || 0}
          g={color.wheel_shadows_g || 0}
          b={color.wheel_shadows_b || 0}
          onChange={(r, g, b) => onChange({ wheel_shadows_r: r, wheel_shadows_g: g, wheel_shadows_b: b })}
        />
        <SingleColorWheel
          label="中间调"
          r={color.wheel_mids_r || 0}
          g={color.wheel_mids_g || 0}
          b={color.wheel_mids_b || 0}
          onChange={(r, g, b) => onChange({ wheel_mids_r: r, wheel_mids_g: g, wheel_mids_b: b })}
        />
        <SingleColorWheel
          label="高光"
          r={color.wheel_highs_r || 0}
          g={color.wheel_highs_g || 0}
          b={color.wheel_highs_b || 0}
          onChange={(r, g, b) => onChange({ wheel_highs_r: r, wheel_highs_g: g, wheel_highs_b: b })}
        />
      </div>
    </div>
  )
}
