import React, { useEffect, useRef, useState } from 'react'
import { Download, FolderOpen, Image as ImageIcon, Save, X } from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import { isTauriDesktop, revealInExplorer } from '../utils/nativeBridge'

function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const rawLines = text.split(/\r?\n/)
  const lines: string[] = []
  for (const raw of rawLines) {
    let cur = ''
    for (const ch of Array.from(raw)) {
      const next = cur + ch
      if (ctx.measureText(next).width > maxWidth && cur.length > 0) {
        lines.push(cur)
        cur = ch
      } else {
        cur = next
      }
    }
    if (cur) lines.push(cur)
  }
  return lines.length ? lines : ['']
}

export const CoverMakerModal: React.FC = () => {
  const project = useEditorStore((s) => s.project)
  const coverModalOpen = useEditorStore((s) => s.coverModalOpen)
  const coverFrameDataUrl = useEditorStore((s) => s.coverFrameDataUrl)
  const closeCoverMaker = useEditorStore((s) => s.closeCoverMaker)
  const showToast = useEditorStore((s) => s.showToast)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  const [title, setTitle] = useState('')
  const [subtitle, setSubtitle] = useState('')
  const [badge, setBadge] = useState('VLOG')
  const [titleColor, setTitleColor] = useState('#FFE047')
  const [fontSize, setFontSize] = useState(74)
  const [posY, setPosY] = useState(0.76)
  const [saving, setSaving] = useState(false)
  const [savedPath, setSavedPath] = useState<string | null>(null)

  useEffect(() => {
    if (coverModalOpen && project) {
      setTitle(project.name || '我的日常 Vlog')
      setSubtitle('VlogCut Studio · 本地制作')
      setSavedPath(null)
    }
  }, [coverModalOpen, project?.id])

  useEffect(() => {
    if (!coverModalOpen || !coverFrameDataUrl || !canvasRef.current) return
    const canvas = canvasRef.current
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const img = new Image()
    img.onload = () => {
      const ar = project?.aspect_ratio || '16:9'
      const targetW = ar === '9:16' ? 1080 : ar === '4:3' ? 1440 : 1920
      const targetH = ar === '9:16' ? 1920 : 1080
      canvas.width = targetW
      canvas.height = targetH

      ctx.fillStyle = '#090B0E'
      ctx.fillRect(0, 0, targetW, targetH)

      const scale = Math.max(targetW / img.width, targetH / img.height)
      const dw = img.width * scale
      const dh = img.height * scale
      ctx.drawImage(img, (targetW - dw) / 2, (targetH - dh) / 2, dw, dh)

      // Subtle bottom gradient scrim for legible Vlog cover typography
      const grad = ctx.createLinearGradient(0, targetH * 0.42, 0, targetH)
      grad.addColorStop(0, 'rgba(0,0,0,0)')
      grad.addColorStop(1, 'rgba(0,0,0,0.74)')
      ctx.fillStyle = grad
      ctx.fillRect(0, targetH * 0.42, targetW, targetH * 0.58)

      // Top-left corner badge
      if (badge.trim()) {
        ctx.save()
        ctx.font = 'bold 34px "Microsoft YaHei", sans-serif'
        const bw = ctx.measureText(badge.trim()).width + 44
        ctx.fillStyle = '#00D4DA'
        ctx.beginPath()
        ctx.roundRect(54, 52, bw, 56, 12)
        ctx.fill()
        ctx.fillStyle = '#090B0E'
        ctx.textBaseline = 'middle'
        ctx.fillText(badge.trim(), 76, 80)
        ctx.restore()
      }

      // Main Cover Title with automatic multi-line wrapping
      if (title.trim()) {
        ctx.save()
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.font = `900 ${fontSize}px "Microsoft YaHei", sans-serif`
        ctx.lineWidth = Math.max(8, fontSize * 0.14)
        ctx.strokeStyle = 'rgba(0,0,0,0.88)'
        ctx.lineJoin = 'round'

        const maxTextW = targetW * 0.88
        const lines = wrapCanvasText(ctx, title.trim(), maxTextW)
        const lineH = fontSize * 1.18
        const baseY = targetH * posY - ((lines.length - 1) * lineH) / 2

        lines.forEach((ln, idx) => {
          const ly = baseY + idx * lineH
          ctx.strokeText(ln, targetW / 2, ly)
          ctx.fillStyle = titleColor
          ctx.fillText(ln, targetW / 2, ly)
        })

        if (subtitle.trim()) {
          const subSize = Math.round(fontSize * 0.42)
          ctx.font = `600 ${subSize}px "Microsoft YaHei", sans-serif`
          ctx.lineWidth = 5
          const subY = baseY + (lines.length - 1) * lineH + fontSize * 0.78
          ctx.strokeText(subtitle.trim(), targetW / 2, subY)
          ctx.fillStyle = '#FFFFFF'
          ctx.fillText(subtitle.trim(), targetW / 2, subY)
        }
        ctx.restore()
      }
    }
    img.src = coverFrameDataUrl
  }, [coverModalOpen, coverFrameDataUrl, title, subtitle, badge, titleColor, fontSize, posY, project?.aspect_ratio])

  if (!coverModalOpen || !project) return null

  const handleSave = async () => {
    if (!canvasRef.current) return
    setSaving(true)
    try {
      const dataUrl = canvasRef.current.toDataURL('image/png')
      const res = await api.saveCoverImage(project.id, dataUrl)
      setSavedPath(res.cover_path)
      showToast('高清封面图已保存到工程 exports 目录！', 'success')
    } catch (e) {
      showToast(`保存封面失败: ${String(e)}`, 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleBrowserDownload = () => {
    if (!canvasRef.current) return
    const a = document.createElement('a')
    a.href = canvasRef.current.toDataURL('image/png')
    a.download = `${(project.name || 'Vlog_Cover').replace(/[\\/:*?"<>|]+/g, '_')}_Cover.png`
    a.click()
  }

  return (
    <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="w-full max-w-3xl bg-[#181A1F] border border-[#2D313B] rounded-xl shadow-2xl overflow-hidden flex flex-col">
        <div className="px-4 py-3 border-b border-[#262930] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ImageIcon className="w-4 h-4 text-[#00D4DA]" />
            <span className="font-semibold text-sm text-white">
              Vlog 封面制作器（{project.aspect_ratio} 全画面合成帧）
            </span>
          </div>
          <button onClick={closeCoverMaker} className="p-1 rounded hover:bg-[#262A33] text-zinc-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 grid grid-cols-12 gap-4">
          <div className="col-span-7 bg-[#0D0E12] rounded-lg border border-[#262932] p-2 flex items-center justify-center">
            <canvas ref={canvasRef} className="max-w-full max-h-[340px] object-contain rounded" />
          </div>

          <div className="col-span-5 space-y-3 text-xs">
            <div>
              <label className="block text-[11px] text-zinc-400 mb-1">封面主标题（过长自动换行）</label>
              <textarea
                rows={2}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full bg-[#121316] border border-[#2D313B] focus:border-[#00D4DA] rounded px-2.5 py-1.5 text-zinc-100 outline-none resize-none"
              />
            </div>
            <div>
              <label className="block text-[11px] text-zinc-400 mb-1">副标题 / 补充说明</label>
              <input
                value={subtitle}
                onChange={(e) => setSubtitle(e.target.value)}
                className="w-full bg-[#121316] border border-[#2D313B] focus:border-[#00D4DA] rounded px-2.5 py-1.5 text-zinc-100 outline-none"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">左上角标</label>
                <input
                  value={badge}
                  onChange={(e) => setBadge(e.target.value)}
                  className="w-full bg-[#121316] border border-[#2D313B] rounded px-2 py-1 text-zinc-100 outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">主标题颜色</label>
                <div className="flex items-center gap-1.5 pt-0.5">
                  {['#FFE047', '#FFFFFF', '#00D4DA', '#FF6B6B'].map((c) => (
                    <button
                      key={c}
                      onClick={() => setTitleColor(c)}
                      style={{ backgroundColor: c }}
                      className={`w-5 h-5 rounded border ${titleColor === c ? 'border-white scale-110' : 'border-zinc-600'}`}
                    />
                  ))}
                </div>
              </div>
            </div>

            <div>
              <div className="flex justify-between text-[11px] text-zinc-400">
                <span>标题字号</span>
                <span className="font-mono text-zinc-200">{fontSize}px</span>
              </div>
              <input type="range" min={42} max={130} value={fontSize} onChange={(e) => setFontSize(parseInt(e.target.value, 10))} className="w-full" />
            </div>

            <div>
              <div className="flex justify-between text-[11px] text-zinc-400">
                <span>垂直位置</span>
                <span className="font-mono text-zinc-200">{Math.round(posY * 100)}%</span>
              </div>
              <input type="range" min={0.22} max={0.86} step={0.02} value={posY} onChange={(e) => setPosY(parseFloat(e.target.value))} className="w-full" />
            </div>

            {savedPath && (
              <div className="p-2 rounded bg-emerald-500/10 border border-emerald-500/35 text-[10px] text-emerald-300 space-y-1">
                <div className="font-mono break-all">已保存：{savedPath}</div>
                {isTauriDesktop() && (
                  <button
                    onClick={() => revealInExplorer(savedPath)}
                    className="px-2 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-100 flex items-center gap-1"
                  >
                    <FolderOpen className="w-3 h-3" />
                    <span>打开目录查看</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="px-4 py-3 border-t border-[#262930] bg-[#141519] flex justify-end gap-2">
          <button onClick={closeCoverMaker} className="px-3 py-1.5 rounded text-xs text-zinc-400 hover:text-white">
            关闭
          </button>
          <button
            onClick={handleBrowserDownload}
            className="px-3 py-1.5 rounded bg-[#232630] hover:bg-[#2E3240] text-zinc-200 text-xs flex items-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5" />
            <span>另存为 PNG</span>
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="px-4 py-1.5 rounded bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] font-semibold text-xs flex items-center gap-1.5"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{saving ? '保存中...' : '保存到工程导出目录'}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
