import { ensureTimelineSaved } from '../store/editorStore'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Crop, Download, FlipHorizontal2, RotateCcw, RotateCw, X } from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import type { CropSettings } from '../types'
import { resolveApiUrl } from '../utils/nativeBridge'
import { getPreviewCanvas } from '../utils/webglLut'

type RatioKey = CropSettings['ratio']

const RATIO_PRESETS: Array<{ id: RatioKey; label: string; value: number | null; hint?: string }> = [
  { id: 'free', label: '自由裁剪', value: null },
  { id: '16:9', label: '16:9 横屏', value: 16 / 9, hint: '4:3→16:9' },
  { id: '9:16', label: '9:16 竖屏', value: 9 / 16 },
  { id: '4:3', label: '4:3 相机', value: 4 / 3 },
  { id: '3:4', label: '3:4 小红书', value: 3 / 4 },
  { id: '1:1', label: '1:1 正方', value: 1 },
  { id: '4:5', label: '4:5 竖图', value: 4 / 5 },
  { id: '2.35:1', label: '2.35:1 电影', value: 2.35 },
]

function ratioNumber(r: RatioKey): number | null {
  return RATIO_PRESETS.find((p) => p.id === r)?.value ?? null
}

function clamp01(v: number, lo = 0, hi = 1): number {
  return Math.max(lo, Math.min(hi, v))
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a))
  let y = Math.abs(Math.round(b))
  while (y > 0) {
    const t = x % y
    x = y
    y = t
  }
  return x || 1
}

function formatAspectLabel(w: number, h: number): string {
  if (w <= 0 || h <= 0) return ''
  const r = w / h
  const known: Array<[number, string]> = [
    [16 / 9, '16:9'],
    [9 / 16, '9:16'],
    [4 / 3, '4:3'],
    [3 / 4, '3:4'],
    [4 / 5, '4:5'],
    [1, '1:1'],
    [2.35, '2.35:1'],
    [3 / 2, '3:2'],
    [2 / 3, '2:3'],
  ]
  for (const [val, lbl] of known) {
    if (Math.abs(r - val) < 0.025) return lbl
  }
  const g = gcd(w, h)
  const rw = Math.round(w / g)
  const rh = Math.round(h / g)
  if (rw <= 25 && rh <= 25) return `${rw}:${rh}`
  return `${r.toFixed(2)}:1`
}

type DragHandle = 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e'

export const CropModal: React.FC = () => {
  const {
    project,
    cropModalClipId,
    closeCropModal,
    updateClipCrop,
    updateClipTransform,
    setProjectFromServer,
    showToast,
  } = useEditorStore()

  const clip = useMemo(
    () => (project && cropModalClipId ? project.clips.find((c) => c.id === cropModalClipId) ?? null : null),
    [project, cropModalClipId],
  )
  const asset = useMemo(
    () => (project && clip ? project.assets.find((a) => a.id === clip.asset_id) ?? null : null),
    [project, clip],
  )

  const imgBoxRef = useRef<HTMLDivElement>(null)
  const [previewUrl, setPreviewUrl] = useState<string>('')
  const [natSize, setNatSize] = useState<{ w: number; h: number }>({ w: 1920, h: 1080 })

  const [left, setLeft] = useState(0)
  const [top, setTop] = useState(0)
  const [right, setRight] = useState(0)
  const [bottom, setBottom] = useState(0)
  const [ratio, setRatio] = useState<RatioKey>('free')
  const [rotation, setRotation] = useState(0)
  const [flipH, setFlipH] = useState(false)
  const [savingImage, setSavingImage] = useState(false)

  const [drag, setDrag] = useState<{
    handle: DragHandle
    startX: number
    startY: number
    origL: number
    origT: number
    origR: number
    origB: number
  } | null>(null)

  // Initialize state whenever modal opens for a clip
  useEffect(() => {
    if (!project || !clip || !asset) return
    const existing = clip.transform.crop
    setLeft(existing?.left ?? 0)
    setTop(existing?.top ?? 0)
    setRight(existing?.right ?? 0)
    setBottom(existing?.bottom ?? 0)
    setRatio((existing?.ratio as RatioKey) || 'free')
    setRotation(clip.transform.rotation || 0)
    setFlipH(Boolean(clip.transform.flip_horizontal))
    setNatSize({ w: asset.width || 1920, h: asset.height || 1080 })

    if (asset.media_type === 'image') {
      const url = resolveApiUrl(
        asset.image_url || `/api/projects/${project.id}/assets/${asset.id}/image` || asset.thumbnail_url,
      )
      setPreviewUrl(url)
    } else {
      let snap = ''
      try {
        const c = getPreviewCanvas()
        if (c && c.width > 0 && c.height > 0) {
          snap = c.toDataURL('image/png')
        }
      } catch {
        // fallback to thumbnail
      }
      setPreviewUrl(snap || resolveApiUrl(asset.thumbnail_url))
    }
  }, [project?.id, clip?.id, asset?.id])

  const srcW = Math.max(1, natSize.w)
  const srcH = Math.max(1, natSize.h)
  const srcAspect = srcW / srcH

  // Apply centered aspect ratio preset cleanly
  const applyPreset = (targetKey: RatioKey) => {
    setRatio(targetKey)
    const targetVal = ratioNumber(targetKey)
    if (!targetVal) {
      setLeft(0)
      setTop(0)
      setRight(0)
      setBottom(0)
      return
    }
    if (srcAspect > targetVal) {
      const keepW = clamp01(targetVal / srcAspect, 0.1, 1)
      const side = round4((1 - keepW) / 2)
      setLeft(side)
      setRight(side)
      setTop(0)
      setBottom(0)
    } else {
      const keepH = clamp01(srcAspect / targetVal, 0.1, 1)
      const tb = round4((1 - keepH) / 2)
      setLeft(0)
      setRight(0)
      setTop(tb)
      setBottom(tb)
    }
  }

  // Interactive drag for moving and resizing crop box
  useEffect(() => {
    if (!drag) return
    const onMove = (e: MouseEvent) => {
      const box = imgBoxRef.current?.getBoundingClientRect()
      if (!box || box.width < 10 || box.height < 10) return
      const dx = (e.clientX - drag.startX) / box.width
      const dy = (e.clientY - drag.startY) / box.height

      const minSpan = 0.08
      const lockedRatio = ratioNumber(ratio)

      if (drag.handle === 'move') {
        const w = 1 - drag.origL - drag.origR
        const h = 1 - drag.origT - drag.origB
        const nl = clamp01(drag.origL + dx, 0, Math.max(0, 1 - w))
        const nt = clamp01(drag.origT + dy, 0, Math.max(0, 1 - h))
        setLeft(round4(nl))
        setRight(round4(Math.max(0, 1 - nl - w)))
        setTop(round4(nt))
        setBottom(round4(Math.max(0, 1 - nt - h)))
        return
      }

      // Compute raw candidate box [x0, y0, x1, y1]
      let x0 = drag.origL
      let y0 = drag.origT
      let x1 = 1 - drag.origR
      let y1 = 1 - drag.origB

      if (drag.handle.includes('w')) x0 = clamp01(drag.origL + dx, 0, x1 - minSpan)
      if (drag.handle.includes('e')) x1 = clamp01(1 - drag.origR + dx, x0 + minSpan, 1)
      if (drag.handle.includes('n')) y0 = clamp01(drag.origT + dy, 0, y1 - minSpan)
      if (drag.handle.includes('s')) y1 = clamp01(1 - drag.origB + dy, y0 + minSpan, 1)

      if (lockedRatio) {
        // Maintain exact pixel aspect ratio: (nw * srcW) / (nh * srcH) = lockedRatio => nw / nh = lockedRatio / srcAspect
        const normAspect = lockedRatio / srcAspect
        const isVerticalEdge = drag.handle === 'n' || drag.handle === 's'
        const isHorizontalEdge = drag.handle === 'w' || drag.handle === 'e'

        if (isVerticalEdge) {
          let nh = Math.max(minSpan, y1 - y0)
          let nw = nh * normAspect
          const cx = (x0 + x1) / 2
          if (nw > 1) {
            nw = 1
            nh = nw / normAspect
          }
          x0 = clamp01(cx - nw / 2, 0, 1 - nw)
          x1 = x0 + nw
          if (drag.handle === 'n') y0 = Math.max(0, y1 - nh)
          else y1 = Math.min(1, y0 + nh)
        } else if (isHorizontalEdge) {
          let nw = Math.max(minSpan, x1 - x0)
          let nh = nw / normAspect
          const cy = (y0 + y1) / 2
          if (nh > 1) {
            nh = 1
            nw = nh * normAspect
          }
          y0 = clamp01(cy - nh / 2, 0, 1 - nh)
          y1 = y0 + nh
          if (drag.handle === 'w') x0 = Math.max(0, x1 - nw)
          else x1 = Math.min(1, x0 + nw)
        } else {
          // Corner handle: keep opposite corner anchored
          const anchorRight = drag.handle.includes('w')
          const anchorBottom = drag.handle.includes('n')
          const maxW = anchorRight ? x1 : 1 - x0
          const maxH = anchorBottom ? y1 : 1 - y0
          let nw = Math.max(minSpan, x1 - x0)
          let nh = nw / normAspect
          if (nh > maxH) {
            nh = maxH
            nw = nh * normAspect
          }
          if (nw > maxW) {
            nw = maxW
            nh = nw / normAspect
          }
          if (anchorRight) x0 = x1 - nw
          else x1 = x0 + nw
          if (anchorBottom) y0 = y1 - nh
          else y1 = y0 + nh
        }
      }

      setLeft(round4(clamp01(x0, 0, 0.92)))
      setTop(round4(clamp01(y0, 0, 0.92)))
      setRight(round4(clamp01(1 - x1, 0, 0.92)))
      setBottom(round4(clamp01(1 - y1, 0, 0.92)))
    }
    const onUp = () => setDrag(null)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [drag, ratio, srcAspect])

  if (!project || !clip || !asset) return null

  const boxW = Math.max(0.05, 1 - left - right)
  const boxH = Math.max(0.05, 1 - top - bottom)
  const outW = Math.max(1, Math.round(srcW * boxW))
  const outH = Math.max(1, Math.round(srcH * boxH))
  const outAspectLabel = formatAspectLabel(outW, outH)
  const srcAspectLabel = formatAspectLabel(srcW, srcH)
  const isImage = asset.media_type === 'image'

  const startDrag = (handle: DragHandle, e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    setDrag({
      handle,
      startX: e.clientX,
      startY: e.clientY,
      origL: left,
      origT: top,
      origR: right,
      origB: bottom,
    })
  }

  const handleApplyNonDestructive = () => {
    updateClipCrop(clip.id, {
      left: round4(left),
      top: round4(top),
      right: round4(right),
      bottom: round4(bottom),
      ratio,
    })
    updateClipTransform(
      clip.id,
      {
        rotation: Math.round(rotation * 10) / 10,
        flip_horizontal: flipH,
      },
      true,
    )
    showToast(`已应用实时裁剪 (${outW}×${outH} · ${outAspectLabel})，支持随时重调或 Ctrl+Z 撤销`, 'success')
    closeCropModal()
  }

  const handleSavePermanentCroppedImage = async () => {
    if (!isImage) return
    setSavingImage(true)
    try {
      await ensureTimelineSaved(project)
      const res = await api.cropSaveImage(project.id, asset.id, {
        top: round4(top),
        bottom: round4(bottom),
        left: round4(left),
        right: round4(right),
        rotation: Math.round(rotation * 10) / 10,
        flip_horizontal: flipH,
        ratio,
        replace_clip_id: clip.id,
      })
      setProjectFromServer(res.project)
      showToast(
        `已另存裁剪图片「${res.asset.name}」(${res.asset.width}×${res.asset.height}) 并已替换到当前片段`,
        'success',
      )
      closeCropModal()
    } catch (e) {
      showToast(`另存裁剪图片失败: ${String(e)}`, 'error')
    } finally {
      setSavingImage(false)
    }
  }

  const handleReset = () => {
    setLeft(0)
    setTop(0)
    setRight(0)
    setBottom(0)
    setRatio('free')
    setRotation(0)
    setFlipH(false)
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 select-none"
      onClick={closeCropModal}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[920px] max-h-[92vh] bg-[#14161B] border border-[#2C313E] rounded-xl shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="h-12 px-4 border-b border-[#242834] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-[#00D4DA]/15 border border-[#00D4DA]/40 flex items-center justify-center text-[#00D4DA]">
              <Crop className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <span>画面裁剪与构图工作室</span>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#222633] text-zinc-300 font-normal truncate max-w-[200px]">
                  {asset.name}
                </span>
              </div>
              <div className="text-[10px] text-zinc-400 font-mono">
                原图 {srcW}×{srcH} ({srcAspectLabel}) → 裁剪后{' '}
                <span className="text-[#00D4DA] font-semibold">
                  {outW}×{outH} ({outAspectLabel})
                </span>
              </div>
            </div>
          </div>

          <button
            onClick={closeCropModal}
            className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-[#222633] transition"
            title="关闭 (Esc)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Interactive Visual Crop Stage */}
        <div className="flex-1 min-h-[320px] bg-[#0B0C0F] p-5 flex items-center justify-center overflow-hidden relative">
          <div
            ref={imgBoxRef}
            className="relative inline-flex items-center justify-center max-w-full max-h-[54vh] shadow-2xl ring-1 ring-white/15 bg-black"
            style={{ aspectRatio: `${srcW} / ${srcH}` }}
          >
            {previewUrl ? (
              <img
                src={previewUrl}
                alt={asset.name}
                draggable={false}
                crossOrigin="anonymous"
                onLoad={(e) => {
                  const im = e.currentTarget
                  if (im.naturalWidth > 0 && im.naturalHeight > 0 && asset.width <= 0) {
                    setNatSize({ w: im.naturalWidth, h: im.naturalHeight })
                  }
                }}
                style={{
                  transform: `scaleX(${flipH ? -1 : 1}) rotate(${rotation}deg)`,
                }}
                className="w-full h-full object-contain block pointer-events-none select-none max-h-[54vh]"
              />
            ) : (
              <div className="w-[520px] h-[300px] flex items-center justify-center text-xs text-zinc-500">
                正在加载画面...
              </div>
            )}

            {/* 4 Dark Exterior Mask Strips */}
            <div
              className="absolute top-0 left-0 right-0 bg-black/68 pointer-events-none"
              style={{ height: `${top * 100}%` }}
            />
            <div
              className="absolute bottom-0 left-0 right-0 bg-black/68 pointer-events-none"
              style={{ height: `${bottom * 100}%` }}
            />
            <div
              className="absolute bg-black/68 pointer-events-none"
              style={{
                top: `${top * 100}%`,
                bottom: `${bottom * 100}%`,
                left: 0,
                width: `${left * 100}%`,
              }}
            />
            <div
              className="absolute bg-black/68 pointer-events-none"
              style={{
                top: `${top * 100}%`,
                bottom: `${bottom * 100}%`,
                right: 0,
                width: `${right * 100}%`,
              }}
            />

            {/* Interactive Crop Frame (Draggable Pan + 8 Resize Handles + Rule of Thirds Grid) */}
            <div
              onMouseDown={(e) => startDrag('move', e)}
              style={{
                left: `${left * 100}%`,
                top: `${top * 100}%`,
                right: `${right * 100}%`,
                bottom: `${bottom * 100}%`,
              }}
              className="absolute border-2 border-[#00D4DA] shadow-[0_0_0_1px_rgba(0,0,0,0.6)] cursor-move"
            >
              {/* Rule of Thirds Grid */}
              <div className="absolute inset-0 pointer-events-none">
                <div className="absolute top-1/3 left-0 right-0 h-px bg-white/30" />
                <div className="absolute top-2/3 left-0 right-0 h-px bg-white/30" />
                <div className="absolute left-1/3 top-0 bottom-0 w-px bg-white/30" />
                <div className="absolute left-2/3 top-0 bottom-0 w-px bg-white/30" />
              </div>

              {/* Floating Size Badge */}
              <div className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/75 border border-[#00D4DA]/50 text-[10px] font-mono text-[#00D4DA] pointer-events-none">
                {outW}×{outH} · {outAspectLabel}
              </div>

              {/* 4 Corner Handles */}
              <div
                onMouseDown={(e) => startDrag('nw', e)}
                className="absolute -top-2 -left-2 w-4 h-4 rounded-sm bg-[#00D4DA] border-2 border-[#090B0E] cursor-nwse-resize shadow"
              />
              <div
                onMouseDown={(e) => startDrag('ne', e)}
                className="absolute -top-2 -right-2 w-4 h-4 rounded-sm bg-[#00D4DA] border-2 border-[#090B0E] cursor-nesw-resize shadow"
              />
              <div
                onMouseDown={(e) => startDrag('sw', e)}
                className="absolute -bottom-2 -left-2 w-4 h-4 rounded-sm bg-[#00D4DA] border-2 border-[#090B0E] cursor-nesw-resize shadow"
              />
              <div
                onMouseDown={(e) => startDrag('se', e)}
                className="absolute -bottom-2 -right-2 w-4 h-4 rounded-sm bg-[#00D4DA] border-2 border-[#090B0E] cursor-nwse-resize shadow"
              />

              {/* 4 Edge Midpoint Handles */}
              <div
                onMouseDown={(e) => startDrag('n', e)}
                className="absolute -top-1.5 left-1/2 -translate-x-1/2 w-8 h-2.5 rounded-full bg-white border border-[#090B0E] cursor-ns-resize shadow"
              />
              <div
                onMouseDown={(e) => startDrag('s', e)}
                className="absolute -bottom-1.5 left-1/2 -translate-x-1/2 w-8 h-2.5 rounded-full bg-white border border-[#090B0E] cursor-ns-resize shadow"
              />
              <div
                onMouseDown={(e) => startDrag('w', e)}
                className="absolute top-1/2 -left-1.5 -translate-y-1/2 w-2.5 h-8 rounded-full bg-white border border-[#090B0E] cursor-ew-resize shadow"
              />
              <div
                onMouseDown={(e) => startDrag('e', e)}
                className="absolute top-1/2 -right-1.5 -translate-y-1/2 w-2.5 h-8 rounded-full bg-white border border-[#090B0E] cursor-ew-resize shadow"
              />
            </div>
          </div>

          <div className="absolute bottom-2 left-4 text-[10px] text-zinc-500">
            提示：拖动高亮框内部可上下/左右重新构图；拖动四角或四边可等比缩放裁剪区域
          </div>
        </div>

        {/* Bottom Controls Bar */}
        <div className="px-4 py-3 border-t border-[#242834] bg-[#16181F] space-y-3 shrink-0">
          {/* Aspect Ratio Presets */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-zinc-400 mr-1">裁剪比例:</span>
            {RATIO_PRESETS.map((p) => {
              const active = ratio === p.id
              return (
                <button
                  key={p.id}
                  onClick={() => applyPreset(p.id)}
                  className={`px-2.5 py-1 rounded-md text-[11px] border transition flex items-center gap-1 ${
                    active
                      ? 'bg-[#00D4DA]/20 border-[#00D4DA] text-[#00D4DA] font-semibold'
                      : 'bg-[#1D2029] border-[#2D3240] text-zinc-300 hover:border-zinc-500'
                  }`}
                >
                  <span>{p.label}</span>
                  {p.hint && Math.abs(srcAspect - 4 / 3) < 0.08 && (
                    <span className="text-[9px] px-1 py-0.2 rounded bg-amber-500/20 text-amber-300">
                      推荐
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          {/* Straighten Rotation, Flip & Actions */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#242834]">
            <div className="flex items-center gap-2.5">
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-zinc-400">水平拉直</span>
                <input
                  type="range"
                  min={-45}
                  max={45}
                  step={0.5}
                  value={Math.max(-45, Math.min(45, rotation))}
                  onChange={(e) => setRotation(parseFloat(e.target.value))}
                  className="w-24"
                />
                <span className="font-mono text-[11px] text-zinc-200 w-10 text-right">
                  {rotation.toFixed(1)}°
                </span>
              </div>

              <button
                onClick={() => setRotation((r) => (r + 90) % 360)}
                className="px-2 py-1 rounded bg-[#1E212B] hover:bg-[#282C3A] border border-[#2E3342] text-[11px] text-zinc-200 flex items-center gap-1"
                title="顺时针旋转 90°"
              >
                <RotateCw className="w-3 h-3" />
                <span>+90°</span>
              </button>

              <button
                onClick={() => setFlipH((v) => !v)}
                className={`px-2 py-1 rounded border text-[11px] flex items-center gap-1 transition ${
                  flipH
                    ? 'bg-[#00D4DA]/20 border-[#00D4DA] text-[#00D4DA]'
                    : 'bg-[#1E212B] hover:bg-[#282C3A] border-[#2E3342] text-zinc-200'
                }`}
                title="水平镜像翻转"
              >
                <FlipHorizontal2 className="w-3 h-3" />
                <span>镜像</span>
              </button>

              <button
                onClick={handleReset}
                className="px-2 py-1 rounded bg-[#1E212B] hover:bg-[#282C3A] border border-[#2E3342] text-[11px] text-zinc-400 hover:text-zinc-200 flex items-center gap-1"
              >
                <RotateCcw className="w-3 h-3" />
                <span>重置</span>
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                onClick={closeCropModal}
                className="px-3 py-1.5 rounded-md bg-[#20232D] hover:bg-[#2A2E3B] text-xs text-zinc-300 transition"
              >
                取消
              </button>

              {isImage && (
                <button
                  onClick={handleSavePermanentCroppedImage}
                  disabled={savingImage}
                  className="px-3 py-1.5 rounded-md bg-violet-500/20 hover:bg-violet-500/30 border border-violet-400/50 text-violet-200 text-xs font-medium flex items-center gap-1.5 transition disabled:opacity-50"
                  title="将裁剪后的高分辨率照片另存为独立素材文件并替换到当前片段"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{savingImage ? '正在另存...' : '另存为裁剪新图'}</span>
                </button>
              )}

              <button
                onClick={handleApplyNonDestructive}
                className="px-4 py-1.5 rounded-md bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] text-xs font-bold flex items-center gap-1.5 shadow transition"
              >
                <Check className="w-3.5 h-3.5" />
                <span>应用裁剪 (实时无损)</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
