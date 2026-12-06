import React, { useEffect, useRef, useState } from 'react'
import { useEditorStore } from '../store/editorStore'
import type { ColorSettings } from '../types'
import { getPreviewCanvas } from '../utils/webglLut'

type ScopeMode = 'histogram' | 'waveform' | 'parade' | 'vectorscope'

/**
 * Pro Video Scopes (Histogram / Luma Waveform / RGB Parade / Vectorscope with Skin-Tone Line).
 * Samples on-demand when paused (0% idle CPU/GPU) and at ~10fps during active playback.
 */
export const ColorScopesCanvas: React.FC = () => {
  const [mode, setMode] = useState<ScopeMode>('histogram')
  const scopeRef = useRef<HTMLCanvasElement>(null)
  const offRef = useRef<HTMLCanvasElement | null>(null)

  const isPlaying = useEditorStore((s) => s.isPlaying)
  const playhead = useEditorStore((s) => s.playhead)
  const project = useEditorStore((s) => s.project)
  const globalLutBypass = useEditorStore((s) => s.globalLutBypass)
  const splitCompare = useEditorStore((s) => s.splitCompare)

  const drawScope = useRef<() => void>(() => {})

  drawScope.current = () => {
    const dst = scopeRef.current
    const src = getPreviewCanvas()
    if (!dst) return
    const ctx = dst.getContext('2d')
    if (!ctx) return

    if (!offRef.current) {
      const c = document.createElement('canvas')
      c.width = 128
      c.height = 72
      offRef.current = c
    }
    const off = offRef.current
    const offCtx = off.getContext('2d', { willReadFrequently: true })
    if (!offCtx) return

    const w = dst.width
    const h = dst.height
    ctx.fillStyle = '#0B0C10'
    ctx.fillRect(0, 0, w, h)

    // Subtle IRE / reference graticule
    ctx.strokeStyle = 'rgba(255,255,255,0.08)'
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
      ctx.fillText('专业示波器待命...', 8, h / 2 + 3)
      return
    }

    try {
      offCtx.drawImage(src, 0, 0, off.width, off.height)
      const img = offCtx.getImageData(0, 0, off.width, off.height).data
      const ow = off.width
      const oh = off.height

      if (mode === 'histogram') {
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
          const l = Math.min(63, Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b))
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
      } else if (mode === 'waveform') {
        // Luma Waveform (0-100 IRE horizontal scan)
        const out = ctx.createImageData(w, h)
        const d = out.data
        for (let py = 0; py < oh; py++) {
          for (let px = 0; px < ow; px++) {
            const si = (py * ow + px) * 4
            const luma = 0.2126 * img[si] + 0.7152 * img[si + 1] + 0.0722 * img[si + 2]
            const dx = Math.min(w - 1, Math.floor((px / ow) * w))
            const dy = Math.max(0, Math.min(h - 1, h - 1 - Math.floor((luma / 255) * (h - 1))))
            const di = (dy * w + dx) * 4
            d[di] = Math.min(255, d[di] + 18)
            d[di + 1] = Math.min(255, d[di + 1] + 58)
            d[di + 2] = Math.min(255, d[di + 2] + 54)
            d[di + 3] = 255
          }
        }
        ctx.putImageData(out, 0, 0)
        // IRE labels
        ctx.fillStyle = 'rgba(255,255,255,0.35)'
        ctx.font = '8px monospace'
        ctx.fillText('100', 2, 9)
        ctx.fillText('50', 2, h / 2 + 3)
        ctx.fillText('0', 2, h - 2)
      } else if (mode === 'parade') {
        // RGB Parade (side-by-side R / G / B vertical waveforms)
        const out = ctx.createImageData(w, h)
        const d = out.data
        const segW = Math.floor(w / 3)
        for (let py = 0; py < oh; py++) {
          for (let px = 0; px < ow; px++) {
            const si = (py * ow + px) * 4
            const colOff = Math.min(segW - 1, Math.floor((px / ow) * segW))
            const rv = img[si]
            const gv = img[si + 1]
            const bv = img[si + 2]

            const ry = Math.max(0, Math.min(h - 1, h - 1 - Math.floor((rv / 255) * (h - 1))))
            const ri = (ry * w + colOff) * 4
            d[ri] = Math.min(255, d[ri] + 72)
            d[ri + 1] = Math.min(255, d[ri + 1] + 16)
            d[ri + 2] = Math.min(255, d[ri + 2] + 16)
            d[ri + 3] = 255

            const gy = Math.max(0, Math.min(h - 1, h - 1 - Math.floor((gv / 255) * (h - 1))))
            const gi = (gy * w + segW + colOff) * 4
            d[gi] = Math.min(255, d[gi] + 16)
            d[gi + 1] = Math.min(255, d[gi + 1] + 72)
            d[gi + 2] = Math.min(255, d[gi + 2] + 22)
            d[gi + 3] = 255

            const by = Math.max(0, Math.min(h - 1, h - 1 - Math.floor((bv / 255) * (h - 1))))
            const bi = (by * w + segW * 2 + colOff) * 4
            d[bi] = Math.min(255, d[bi] + 22)
            d[bi + 1] = Math.min(255, d[bi + 1] + 42)
            d[bi + 2] = Math.min(255, d[bi + 2] + 80)
            d[bi + 3] = 255
          }
        }
        ctx.putImageData(out, 0, 0)
        ctx.strokeStyle = 'rgba(255,255,255,0.12)'
        ctx.beginPath()
        ctx.moveTo(segW + 0.5, 0)
        ctx.lineTo(segW + 0.5, h)
        ctx.moveTo(segW * 2 + 0.5, 0)
        ctx.lineTo(segW * 2 + 0.5, h)
        ctx.stroke()
      } else {
        // Vectorscope (Cb/Cr UV chroma scatter + Skin-Tone I-line!)
        const cx = w / 2
        const cy = h / 2
        const rad = Math.min(w, h) * 0.44
        // Outer circle & crosshair
        ctx.strokeStyle = 'rgba(255,255,255,0.14)'
        ctx.beginPath()
        ctx.arc(cx, cy, rad, 0, Math.PI * 2)
        ctx.stroke()
        ctx.beginPath()
        ctx.moveTo(cx - rad, cy)
        ctx.lineTo(cx + rad, cy)
        ctx.moveTo(cx, cy - rad)
        ctx.lineTo(cx, cy + rad)
        ctx.stroke()
        // Skin-Tone Reference Line (~123° in Cb/Cr plane -> upper-left quadrant)
        const skinAng = (-123 * Math.PI) / 180
        ctx.strokeStyle = 'rgba(251,191,36,0.6)'
        ctx.setLineDash([2, 2])
        ctx.beginPath()
        ctx.moveTo(cx, cy)
        ctx.lineTo(cx + Math.cos(skinAng) * rad, cy + Math.sin(skinAng) * rad)
        ctx.stroke()
        ctx.setLineDash([])

        // Plot pixel chroma dots
        for (let i = 0; i < img.length; i += 8) {
          const r = img[i] / 255
          const g = img[i + 1] / 255
          const b = img[i + 2] / 255
          const cb = -0.168736 * r - 0.331264 * g + 0.5 * b
          const cr = 0.5 * r - 0.418688 * g - 0.081312 * b
          const px = cx + cb * rad * 1.9
          const py = cy - cr * rad * 1.9
          ctx.fillStyle = `rgba(${img[i]},${img[i + 1]},${img[i + 2]},0.35)`
          ctx.fillRect(px, py, 1.5, 1.5)
        }
        ctx.fillStyle = 'rgba(251,191,36,0.75)'
        ctx.font = '8px monospace'
        ctx.fillText('肤色线', 4, 10)
      }
    } catch {
      // ignore cross-origin or empty canvas frame
    }
  }

  // On-demand redraw when paused (zero idle polling!)
  useEffect(() => {
    if (isPlaying) return
    const t = window.setTimeout(() => drawScope.current(), 45)
    return () => window.clearTimeout(t)
  }, [isPlaying, playhead, project, globalLutBypass, splitCompare, mode])

  // Periodic ~10fps redraw ONLY while actively playing
  useEffect(() => {
    if (!isPlaying) return
    drawScope.current()
    const id = window.setInterval(() => drawScope.current(), 110)
    return () => window.clearInterval(id)
  }, [isPlaying, mode])

  const modes: Array<{ id: ScopeMode; label: string }> = [
    { id: 'histogram', label: '直方图' },
    { id: 'waveform', label: '波形' },
    { id: 'parade', label: '分量' },
    { id: 'vectorscope', label: '矢量' },
  ]

  return (
    <div className="bg-[#111217] border border-[#282C38] rounded-lg p-2 space-y-1.5">
      <div className="flex items-center justify-between gap-1 text-[10px]">
        <span className="font-semibold text-zinc-200">专业示波器</span>
        <div className="flex items-center gap-0.5 bg-[#0A0B0E] p-0.5 rounded border border-[#232630]">
          {modes.map((m) => (
            <button
              key={m.id}
              onClick={() => setMode(m.id)}
              className={`px-1.5 py-0.5 rounded text-[9px] transition ${
                mode === m.id ? 'bg-[#00D4DA]/20 text-[#00D4DA] font-semibold' : 'text-zinc-500 hover:text-zinc-200'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>
      <canvas ref={scopeRef} width={264} height={84} className="w-full h-[84px] rounded border border-[#1E212B] block" />
    </div>
  )
}

/** Interactive 2D Circular Color Wheel + Lift/Gamma/Gain Luminance Slider (Exact Inverse Math!) */
const SingleColorWheel: React.FC<{
  label: string
  lumaLabel: string
  r: number
  g: number
  b: number
  y: number
  onCommitSnapshot?: () => void
  onChange: (r: number, g: number, b: number, skipHistory?: boolean) => void
  onChangeY: (y: number, skipHistory?: boolean) => void
}> = ({ label, lumaLabel, r, g, b, y, onCommitSnapshot, onChange, onChangeY }) => {
  const wheelRef = useRef<HTMLDivElement>(null)
  // Exact algebraic inverse of:
  // nr = cos(ang)*str, ng = cos(ang - 2π/3)*str, nb = cos(ang + 2π/3)*str with str = mag * 0.35
  // => nr - 0.5*(ng+nb) = 1.5 * str * cos(ang) = 1.5 * 0.35 * vx
  // => ng - nb = sqrt(3) * str * sin(ang) = sqrt(3) * 0.35 * vy
  const vx = Math.max(-1, Math.min(1, (r - (g + b) * 0.5) / (1.5 * 0.35)))
  const vy = Math.max(-1, Math.min(1, (g - b) / (Math.sqrt(3) * 0.35)))

  const handleClientPoint = (clientX: number, clientY: number, skipHistory = true) => {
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
    const ang = Math.atan2(ny, nx)
    const str = Math.min(1, mag) * 0.35
    const nr = Math.round(Math.cos(ang) * str * 1000) / 1000
    const ng = Math.round(Math.cos(ang - (2 * Math.PI) / 3) * str * 1000) / 1000
    const nb = Math.round(Math.cos(ang + (2 * Math.PI) / 3) * str * 1000) / 1000
    onChange(nr, ng, nb, skipHistory)
  }

  return (
    <div className="flex flex-col items-center gap-1">
      <div
        ref={wheelRef}
        onMouseDown={(e) => {
          e.preventDefault()
          onCommitSnapshot?.()
          handleClientPoint(e.clientX, e.clientY, true)
          const onMove = (ev: MouseEvent) => handleClientPoint(ev.clientX, ev.clientY, true)
          const onUp = () => {
            window.removeEventListener('mousemove', onMove)
            window.removeEventListener('mouseup', onUp)
          }
          window.addEventListener('mousemove', onMove)
          window.addEventListener('mouseup', onUp)
        }}
        onDoubleClick={() => onChange(0, 0, 0, false)}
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
      <div className="w-full px-0.5 space-y-0.5">
        <input
          type="range"
          min={-0.35}
          max={0.35}
          step={0.01}
          value={y}
          onMouseDown={() => onCommitSnapshot?.()}
          onDoubleClick={() => onChangeY(0, false)}
          onChange={(e) => onChangeY(parseFloat(e.target.value), true)}
          className="w-full h-1 accent-[#00D4DA] cursor-pointer"
          title={`${lumaLabel} 亮度滑块（双击复位 0）`}
        />
        <div className="text-[8px] font-mono text-center text-zinc-500">
          {lumaLabel} {y >= 0 ? `+${Math.round(y * 100)}` : Math.round(y * 100)}
        </div>
      </div>
    </div>
  )
}

export const ThreeWayColorWheels: React.FC<{
  color: ColorSettings
  onCommitSnapshot?: () => void
  onChange: (patch: Partial<ColorSettings>, skipHistory?: boolean) => void
}> = ({ color, onCommitSnapshot, onChange }) => {
  const hasAny =
    Math.abs(color.wheel_shadows_r || 0) > 0.005 ||
    Math.abs(color.wheel_shadows_g || 0) > 0.005 ||
    Math.abs(color.wheel_shadows_b || 0) > 0.005 ||
    Math.abs(color.wheel_shadows_y || 0) > 0.005 ||
    Math.abs(color.wheel_mids_r || 0) > 0.005 ||
    Math.abs(color.wheel_mids_g || 0) > 0.005 ||
    Math.abs(color.wheel_mids_b || 0) > 0.005 ||
    Math.abs(color.wheel_mids_y || 0) > 0.005 ||
    Math.abs(color.wheel_highs_r || 0) > 0.005 ||
    Math.abs(color.wheel_highs_g || 0) > 0.005 ||
    Math.abs(color.wheel_highs_b || 0) > 0.005 ||
    Math.abs(color.wheel_highs_y || 0) > 0.005

  return (
    <div className="bg-[#1A1C22] border border-[#2B2F3A] rounded-lg p-2.5 space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-zinc-100">电影三向色轮 (Lift / Gamma / Gain)</span>
        {hasAny && (
          <button
            onClick={() =>
              onChange({
                wheel_shadows_r: 0,
                wheel_shadows_g: 0,
                wheel_shadows_b: 0,
                wheel_shadows_y: 0,
                wheel_mids_r: 0,
                wheel_mids_g: 0,
                wheel_mids_b: 0,
                wheel_mids_y: 0,
                wheel_highs_r: 0,
                wheel_highs_g: 0,
                wheel_highs_b: 0,
                wheel_highs_y: 0,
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
          lumaLabel="Lift"
          r={color.wheel_shadows_r || 0}
          g={color.wheel_shadows_g || 0}
          b={color.wheel_shadows_b || 0}
          y={color.wheel_shadows_y || 0}
          onCommitSnapshot={onCommitSnapshot}
          onChange={(r, g, b, skip) => onChange({ wheel_shadows_r: r, wheel_shadows_g: g, wheel_shadows_b: b }, skip)}
          onChangeY={(v, skip) => onChange({ wheel_shadows_y: v }, skip)}
        />
        <SingleColorWheel
          label="中间调"
          lumaLabel="Gamma"
          r={color.wheel_mids_r || 0}
          g={color.wheel_mids_g || 0}
          b={color.wheel_mids_b || 0}
          y={color.wheel_mids_y || 0}
          onCommitSnapshot={onCommitSnapshot}
          onChange={(r, g, b, skip) => onChange({ wheel_mids_r: r, wheel_mids_g: g, wheel_mids_b: b }, skip)}
          onChangeY={(v, skip) => onChange({ wheel_mids_y: v }, skip)}
        />
        <SingleColorWheel
          label="高光"
          lumaLabel="Gain"
          r={color.wheel_highs_r || 0}
          g={color.wheel_highs_g || 0}
          b={color.wheel_highs_b || 0}
          y={color.wheel_highs_y || 0}
          onCommitSnapshot={onCommitSnapshot}
          onChange={(r, g, b, skip) => onChange({ wheel_highs_r: r, wheel_highs_g: g, wheel_highs_b: b }, skip)}
          onChangeY={(v, skip) => onChange({ wheel_highs_y: v }, skip)}
        />
      </div>
    </div>
  )
}
