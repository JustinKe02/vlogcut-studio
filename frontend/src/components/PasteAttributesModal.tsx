import React, { useEffect, useState } from 'react'
import { ClipboardPaste, Palette, Sliders, Sparkles, Volume2, Wand2, X } from 'lucide-react'
import { useEditorStore, type PasteAttributesOptions } from '../store/editorStore'

export const PasteAttributesModal: React.FC = () => {
  const open = useEditorStore((s) => s.pasteAttributesModalOpen)
  const copied = useEditorStore((s) => s.copiedAttributes)
  const selectedClipIds = useEditorStore((s) => s.selectedClipIds)
  const selectedClipId = useEditorStore((s) => s.selectedClipId)
  const setOpen = useEditorStore((s) => s.setPasteAttributesModalOpen)
  const pasteClipAttributes = useEditorStore((s) => s.pasteClipAttributes)

  const [opts, setOpts] = useState<PasteAttributesOptions>({
    color: true,
    transform: false,
    maskAndChroma: false,
    audio: false,
    animAndTransition: false,
  })

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        pasteClipAttributes(opts)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, opts, pasteClipAttributes])

  if (!open || !copied) return null

  const targetCount = selectedClipIds.length > 0 ? selectedClipIds.length : selectedClipId ? 1 : 0

  const items: Array<{
    key: keyof PasteAttributesOptions
    label: string
    desc: string
    icon: React.ReactNode
  }> = [
    {
      key: 'color',
      label: '调色、LUT 与美颜补光',
      desc: '3D LUT / 曲线 / HSL / 三色轮 / 风格滤镜 / 肤色美颜 / 智能补光',
      icon: <Palette className="w-3.5 h-3.5 text-cyan-400" />,
    },
    {
      key: 'transform',
      label: '画面变换与裁剪',
      desc: '缩放 / 位置 / 旋转 / 镜像 / 适配模式 / 混合模式 / 画面裁剪',
      icon: <Sliders className="w-3.5 h-3.5 text-violet-400" />,
    },
    {
      key: 'maskAndChroma',
      label: '蒙版与绿幕色度抠图',
      desc: '蒙版类型 / 形状位置 / 蒙版关键帧 / 绿幕容差与边缘平滑',
      icon: <Sparkles className="w-3.5 h-3.5 text-amber-400" />,
    },
    {
      key: 'audio',
      label: '音频与人声变声设置',
      desc: '分离模式 / 人声背景音量 / 降噪增强 / 变声特效 / 淡入淡出 / J·L-Cut',
      icon: <Volume2 className="w-3.5 h-3.5 text-emerald-400" />,
    },
    {
      key: 'animAndTransition',
      label: '入出场动画与转场',
      desc: '入场动画 / 出场动画 / 入场转场类型与时长',
      icon: <Wand2 className="w-3.5 h-3.5 text-pink-400" />,
    },
  ]

  const allOn = Object.values(opts).every(Boolean)
  const anyOn = Object.values(opts).some(Boolean)

  return (
    <div
      onClick={() => setOpen(false)}
      className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-[#181A1F] border border-[#2D313B] rounded-xl shadow-2xl overflow-hidden"
      >
        <div className="px-4 py-3 border-b border-[#262930] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ClipboardPaste className="w-4 h-4 text-[#00D4DA]" />
            <span className="font-semibold text-sm text-white">选择性粘贴属性</span>
          </div>
          <button
            onClick={() => setOpen(false)}
            className="p-1 rounded hover:bg-[#262A33] text-zinc-400 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3">
          <div className="bg-[#121318] border border-[#262A34] rounded-lg px-3 py-2 text-[11px] flex items-center justify-between gap-2">
            <span className="text-zinc-400 truncate">
              来源：<span className="text-zinc-100 font-medium">{copied.sourceClipName}</span>
            </span>
            <span className="text-[#00D4DA] font-mono shrink-0">
              目标 {targetCount} 个片段
            </span>
          </div>

          <div className="flex items-center justify-between text-[11px]">
            <span className="text-zinc-400">勾选要批量应用的属性分类：</span>
            <div className="flex items-center gap-2">
              <button
                onClick={() =>
                  setOpts({
                    color: true,
                    transform: false,
                    maskAndChroma: false,
                    audio: false,
                    animAndTransition: false,
                  })
                }
                className="text-[#00D4DA] hover:underline"
              >
                仅调色
              </button>
              <button
                onClick={() =>
                  setOpts({
                    color: !allOn,
                    transform: !allOn,
                    maskAndChroma: !allOn,
                    audio: !allOn,
                    animAndTransition: !allOn,
                  })
                }
                className="text-zinc-300 hover:text-white hover:underline"
              >
                {allOn ? '全不选' : '全选'}
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            {items.map((it) => (
              <label
                key={it.key}
                className={`flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer transition ${
                  opts[it.key]
                    ? 'bg-[#00D4DA]/10 border-[#00D4DA]/55'
                    : 'bg-[#121318] border-[#262A34] hover:border-zinc-600'
                }`}
              >
                <input
                  type="checkbox"
                  checked={opts[it.key]}
                  onChange={(e) => setOpts((prev) => ({ ...prev, [it.key]: e.target.checked }))}
                  className="mt-0.5 accent-[#00D4DA]"
                />
                <div className="min-w-0">
                  <div className="text-xs font-medium text-zinc-100 flex items-center gap-1.5">
                    {it.icon}
                    <span>{it.label}</span>
                  </div>
                  <div className="text-[10px] text-zinc-400 mt-0.5">{it.desc}</div>
                </div>
              </label>
            ))}
          </div>
        </div>

        <div className="px-4 py-3 border-t border-[#262930] bg-[#14161A] flex items-center justify-between gap-2">
          <span className="text-[10px] text-zinc-500">支持配合 Shift+A / Alt+A 多选批量粘贴 · 可 Ctrl+Z 撤销</span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => setOpen(false)}
              className="px-3 py-1.5 rounded bg-[#232630] hover:bg-[#2E323F] text-xs text-zinc-300"
            >
              取消
            </button>
            <button
              onClick={() => pasteClipAttributes(opts)}
              disabled={!anyOn || targetCount === 0}
              className="px-4 py-1.5 rounded bg-[#00D4DA] hover:bg-[#22E5EA] disabled:opacity-40 text-[#090B0E] font-semibold text-xs transition"
            >
              粘贴到 {targetCount} 个片段
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
