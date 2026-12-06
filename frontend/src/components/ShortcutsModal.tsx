import React from 'react'
import { Keyboard, X } from 'lucide-react'
import { useEditorStore } from '../store/editorStore'

const SHORTCUT_GROUPS = [
  {
    title: '核心粗剪（对齐剪映 PC 习惯）',
    items: [
      ['A', '切换「选择工具」（选中、框选、排序、V1↔V2 上下跨轨拖动、悬停边缘裁剪）'],
      ['B', '切换「剃刀分割工具」（悬停预览切口，点哪切哪）'],
      ['Shift + A', '切换「向右全选（向后全选）」工具（点击选右侧全轨，按住 Shift 仅单轨）'],
      ['Alt + A', '切换「向左全选」工具（点击选左侧全轨，按住 Shift 仅单轨）'],
      ['Ctrl + A', '全选时间轴全部未锁定轨道片段（可整组拖动或 Del 批量删除）'],
      ['Ctrl + B', '在当前播放头位置精准分割片段'],
      ['Ctrl + Shift + B', '在当前播放头位置批量分割全轨道'],
      ['Q', '向左裁剪删除（一刀切掉播放头左侧并磁吸闭合）'],
      ['W', '向右裁剪删除（一刀切掉播放头右侧并磁吸闭合）'],
      ['Delete / Backspace', '删除选中片段、音轨或字幕'],
      ['T', '在播放头位置直接添加独立字幕到独立字幕轨'],
      ['V', '禁用 / 恢复选中片段（非破坏性跳过）'],
      ['Alt + G', '将当前多选的视频片段合并为复合片段'],
    ],
  },
  {
    title: '预览与穿梭播控',
    items: [
      ['Space / K', '播放 / 暂停'],
      ['L', '加速正放穿梭（连按 1x → 2x → 4x → 8x，刷长 Vlog 神器）'],
      ['J', '倒放穿梭（连按 -1x → -2x → -4x）'],
      ['← / →', '上一帧 / 下一帧（按工程帧率步进，按住 Shift 跳 1 秒）'],
      ['↑ / ↓', '跳转到上一个 / 下一个片段分割点或标记点'],
      ['Home / End', '跳转到片头 / 片尾'],
      ['I / O', '设置素材预剪入点/出点，或设置时间轴选区（Alt+X 清除）'],
      ['Enter', '素材预剪模式下：将选定前后片段一键加入 V1 主轨'],
      ['~ (波浪键)', '切换预览监视器全屏 / 还原'],
      ['Escape', '关闭当前弹窗 / 退出全屏或画面选点模式'],
    ],
  },
  {
    title: '编辑、时间轴与工程',
    items: [
      ['Ctrl + Z / Ctrl + Y / Ctrl + Shift + Z', '撤销 / 重做'],
      ['Ctrl + S', '立即保存当前工程并更新滚动备份'],
      ['Ctrl + C / Ctrl + V / Ctrl + D', '复制 / 粘贴 / 克隆选中片段'],
      ['Ctrl + Shift + S', '一键对当前片段素材启动 AI 人声/背景分离'],
      ['Enter（字幕文本框内）', '在光标处将一句字幕拆分为两条字幕（Shift+Enter 换行）'],
      ['M / Ctrl + J', '在播放头位置添加时间轴标记点（右键可删）'],
      ['P', '开启 / 关闭主轨磁吸'],
      ['N', '开启 / 关闭多轨自动吸附对齐'],
      ['Shift + Z', '一键缩放时间轴以适配全片长度'],
      ['Ctrl + + / Ctrl + - / Ctrl+滚轮', '以指针/播放头为锚点缩放时间轴（Shift + 滚轮横向滚动）'],
      ['Ctrl + R', '快速打开右侧「画面与变速」面板'],
      ['Ctrl + E', '打开导出成片 / 一键导出剪映草稿窗口'],
      ['?', '打开 / 关闭本快捷键对照表'],
    ],
  },
]

export const ShortcutsModal: React.FC = () => {
  const shortcutsModalOpen = useEditorStore((s) => s.shortcutsModalOpen)
  const setShortcutsModalOpen = useEditorStore((s) => s.setShortcutsModalOpen)
  if (!shortcutsModalOpen) return null

  return (
    <div
      onClick={() => setShortcutsModalOpen(false)}
      className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[82vh] bg-[#181A1F] border border-[#2D313B] rounded-xl shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="px-4 py-3 border-b border-[#262930] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <Keyboard className="w-4 h-4 text-[#00D4DA]" />
            <span className="font-semibold text-sm text-white">剪映专业版对齐快捷键大全</span>
          </div>
          <button
            onClick={() => setShortcutsModalOpen(false)}
            className="p-1 rounded hover:bg-[#262A33] text-zinc-400 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-5">
          {SHORTCUT_GROUPS.map((g) => (
            <div key={g.title} className="space-y-2">
              <div className="text-xs font-semibold text-[#00D4DA]">{g.title}</div>
              <div className="divide-y divide-[#242730] bg-[#121317] rounded-lg border border-[#262930]">
                {g.items.map(([key, desc]) => (
                  <div key={key} className="px-3 py-2 flex items-center justify-between gap-4 text-xs">
                    <span className="text-zinc-300">{desc}</span>
                    <kbd className="px-2 py-0.5 rounded bg-[#222630] border border-[#353A48] font-mono text-[11px] text-zinc-100 shrink-0">
                      {key}
                    </kbd>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
