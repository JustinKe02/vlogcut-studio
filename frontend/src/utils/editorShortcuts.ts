import type { useEditorStore } from '../store/editorStore'
import { sourceMonitorDuration, stepFrame } from './previewTiming'
import { findActiveV1AtTime, getTimelineDuration } from './timeline'
import { selectedRanges, selectionRefs } from './timelineEdits'
import { shortcutLabel, type ShortcutProfile } from './shortcutProfiles'

type Editor = ReturnType<typeof useEditorStore.getState>
interface Workspace {
  inspecting: boolean
  importMedia: () => void
  viewportWidth: () => number
  save: () => void
}
type Scope = 'timeline' | 'source' | 'editor' | 'global'
type Shortcut = [
  keys: string,
  description: string,
  run?: (state: Editor, workspace: Workspace, event: KeyboardEvent) => void,
  scope?: Scope,
]

function escape(st: Editor, workspace: Workspace) {
  if (st.pasteAttributesModalOpen) st.setPasteAttributesModalOpen(false)
  else if (st.shortcutsModalOpen) st.setShortcutsModalOpen(false)
  else if (st.exportModalOpen) st.setExportModalOpen(false)
  else if (st.projectModalOpen) st.setProjectModalOpen(false)
  else if (st.cropModalClipId) st.closeCropModal()
  else if (st.coverModalOpen) st.closeCoverMaker()
  else if (st.cacheModalOpen) st.setCacheModalOpen(false)
  else if (st.trackPointPickMode) st.setTrackPointPickMode(null)
  else if (st.removalBoxPickMode) st.setRemovalBoxPickMode(null)
  else if (st.audioMixerOpen) st.setAudioMixerOpen(false)
  else if (st.historyPanelOpen) st.setHistoryPanelOpen(false)
  else if (st.previewFullscreen) st.setPreviewFullscreen(false)
  else if (!workspace.inspecting) {
    if (st.previewMode === 'source') st.setPreviewMode('timeline')
    else if (st.toolMode !== 'select') st.setToolMode('select')
    else st.clearAllSelections()
  }
}

function navigate(st: Editor, _workspace: Workspace, event: KeyboardEvent) {
  const project = st.project
  if (!project) return
  const source = st.previewMode === 'source'
  // A paused skimmer would otherwise keep showing a different frame after a seek.
  if (!source && st.skimmerTime != null) st.setSkimmerTime(null)
  if (st.isPlaying) st.setIsPlaying(false)
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    st.jumpToCutPoint(event.key === 'ArrowUp' ? -1 : 1)
    return
  }
  const asset = source ? project.assets.find(a => a.id === st.sourcePreviewAssetId) : null
  const duration = source ? sourceMonitorDuration(asset) : getTimelineDuration(project.clips, project)
  const seek = source ? st.setSourcePlayhead : st.setPlayhead
  if (event.key === 'Home') return seek(source ? st.sourceIn : 0)
  if (event.key === 'End') return seek(source ? st.sourceOut : duration)
  const time = source ? st.sourcePlayhead : st.playhead
  const direction = event.key === 'ArrowLeft' ? -1 : 1
  seek(event.shiftKey ? time + direction : stepFrame(time, direction, asset?.fps || project.fps, duration))
}

function selectRange(st: Editor) {
  if (!st.project) return
  const ranges = selectedRanges(st.project, st)
  if (!ranges.length) return st.showToast('请先选择需要设置入出点的片段', 'info')
  st.setTimelineIn(Math.min(...ranges.map(range => range.start)))
  st.setTimelineOut(Math.max(...ranges.map(range => range.end)))
}

function setBoundary(st: Editor, _workspace: Workspace, event: KeyboardEvent) {
  const key = event.key.toLowerCase()
  const source = st.previewMode === 'source'
  if (event.altKey) {
    if (source) {
      const asset = st.project?.assets.find(a => a.id === st.sourcePreviewAssetId)
      if (!asset) return
      if (key !== 'o') st.setSourceIn(0)
      if (key !== 'i') st.setSourceOut(sourceMonitorDuration(asset))
    } else if (key === 'x') st.clearTimelineInOut()
    else if (key === 'i') st.setTimelineIn(null)
    else st.setTimelineOut(null)
    st.showToast('已清除' + (source ? '素材' : '时间线') + (key === 'x' ? '入出点' : key === 'i' ? '入点' : '出点'), 'info')
    return
  }
  if (source) {
    if (key === 'i') st.setSourceIn(st.sourcePlayhead)
    else st.setSourceOut(st.sourcePlayhead)
  } else {
    if (key === 'i') st.setTimelineIn(st.playhead)
    else st.setTimelineOut(st.playhead)
  }
  st.showToast('已设置' + (source ? '素材' : '时间线') + (key === 'i' ? '入点' : '出点'), 'info')
}

function extractAudio(st: Editor) {
  if (!st.project) return
  const selection = selectionRefs(st)
  const clip = selection.length
    ? st.project.clips.find(c => selection[0].kind === 'clip' && c.id === selection[0].id)
    : findActiveV1AtTime(st.project.clips, st.playhead)?.clip
  if (!clip || selection.length > 1 || clip.disabled) return st.showToast('请选择一个可用的视频片段', 'info')
  if (st.trackLocks[clip.track]) return st.showToast('请先解锁 ' + clip.track + ' 轨道', 'info')
  if (st.project.assets.find(a => a.id === clip.asset_id)?.media_type === 'image') {
    return st.showToast('图片没有音频，请选择视频片段', 'info')
  }
  void st.extractClipAudioToTrack(clip.id, 'original')
}

function compound(st: Editor, _workspace: Workspace, event: KeyboardEvent) {
  const ids = st.selectedClipIds.length ? st.selectedClipIds : st.selectedClipId ? [st.selectedClipId] : []
  if (st.project?.clips.some(c => ids.includes(c.id) && st.trackLocks[c.track])) {
    return st.showToast('请先解锁所选视频轨道', 'info')
  }
  if (!event.shiftKey) st.createCompoundClip(ids)
  else if (ids.length === 1) st.uncompoundClip(ids[0])
  else st.showToast('请选择一个复合片段', 'info')
}

// The reference panel and the dispatcher share bindings. Rows handled by a component
// (subtitle text fields and mouse gestures) intentionally have no global action.
export const SHORTCUT_GROUPS: { title: string; items: Shortcut[] }[] = [
  {
    title: '选择与剪切',
    items: [
      ['A', '选择工具，拖动红线定位，空白处左键拖动框选，Ctrl 拖动追加框选', st => st.setToolMode('select')],
      ['B', '剃刀工具，单击片段分割', st => st.setToolMode('razor')],
      ['Shift + A', '向右全选，按住 Shift 点击时仅选当前轨道', st => st.setToolMode('select_forward')],
      ['Alt + A', '向左全选，按住 Shift 点击时仅选当前轨道', st => st.setToolMode('select_backward')],
      ['Ctrl + A', '全选未锁定轨道上的片段', st => st.selectAllTimelineItems()],
      ['Ctrl + B', '分割片段，悬停预览时以预览轴为准', st => st.splitAtPlayhead()],
      ['Ctrl + Shift + B', '批量分割未锁定轨道上的片段', st => st.splitAllTracksAtPlayhead()],
      ['Q', '向左裁剪，删除剪辑点左侧的部分', st => st.trimLeftAtPlayhead()],
      ['W', '向右裁剪，删除剪辑点右侧的部分', st => st.trimRightAtPlayhead()],
      ['Delete / Backspace', '删除未锁定的选中项', st => st.deleteAllSelectedItems()],
      ['V', '禁用或恢复选中视频片段', st => { if (st.selectedClipId) st.toggleClipDisabled(st.selectedClipId) }],
      ['Ctrl + G', '创建组合，跨轨一起选择、拖动和复制', st => st.groupSelection()],
      ['Ctrl + Shift + G', '解除组合，保留各片段的位置', st => st.groupSelection(true)],
      ['Alt + G', '创建复合片段', compound],
      ['Alt + Shift + G', '解除复合片段', compound],
    ],
  },
  {
    title: '预览与播放',
    items: [
      ['Space', '播放或暂停', st => st.togglePlay(), 'editor'],
      ['K', '播放或暂停', st => st.shuttleStopToggle(), 'editor'],
      ['L', '正放，连按切换 1×、2×、4×、8×', st => st.shuttleForward(), 'editor'],
      ['J', '倒放，连按切换 1×、2×、4×', st => st.shuttleBackward(), 'editor'],
      ['← / →', '暂停并移动到上一帧或下一帧', navigate, 'editor'],
      ['Shift + ← / Shift + →', '后退或前进 1 秒', navigate, 'editor'],
      ['↑ / ↓', '跳转到相邻剪辑点或标记', navigate],
      ['Home / End', '片头或片尾，预剪时跳到素材入点或出点', navigate, 'editor'],
      ['I / O', '设置素材或时间线的入点和出点', setBoundary, 'editor'],
      ['X', '用选中片段的起止时间设定时间线入出点', selectRange],
      ['Alt + I / Alt + O', '清除当前入点或出点', setBoundary, 'editor'],
      ['Alt + X', '清除素材或时间线入出点', setBoundary, 'editor'],
      ['Enter', '将预剪范围内的素材添加到 V1 主轨', st => {
        if (st.sourcePreviewAssetId) st.addAssetToTimeline(st.sourcePreviewAssetId, 'V1', st.sourceIn, st.sourceOut)
      }, 'source'],
      ['Ctrl + Alt + R', '显示或隐藏预览标尺，拖出参考线', st => st.updateMonitorView({rulers:!st.monitorView.rulers}), 'editor'],
      ['Ctrl + ;', '显示或隐藏参考线', st => st.updateMonitorView({guides:!st.monitorView.guides}), 'editor'],
      ['Alt + Shift + + / Alt + Shift + -', '放大或缩小预览', (st, _, e) => st.zoomMonitor(e.code === 'Minus' || ['-', '_'].includes(e.key) ? -1 : 1), 'editor'],
      ['Alt + Shift + Z', '预览适应窗口', st => st.zoomMonitor(0), 'editor'],
      ['中键拖动', '平移放大后的画面，按住 Ctrl 滚轮缩放预览'],
      ['Ctrl + Shift + F / ~', '切换全屏预览，~ 需按住 Shift', st => st.setPreviewFullscreen(!st.previewFullscreen), 'editor'],
    ],
  },
  {
    title: '时间线与字幕',
    items: [
      ['T', '在播放头处添加独立字幕', st => {
        if (st.trackLocks.T1) st.showToast('请先解锁 T1 字幕轨道', 'info')
        else st.addStandaloneSubtitle()
      }],
      ['Enter', '在字幕文本框的光标处拆分字幕'],
      ['Shift + Enter', '在字幕文本框内换行'],
      ['M / Ctrl + J', '在播放头处添加时间线标记', st => st.addMarkerAtPlayhead()],
      ['Alt + M', '添加异色标记', st => st.addMarkerAtPlayhead(undefined, '#38BDF8')],
      ['Shift + M', '下一个标记', st => st.jumpToMarker(1)],
      ['Alt + Shift + M', '上一个标记', st => st.jumpToMarker(-1)],
      ['Alt + K', '打开所选片段的关键帧曲线', st => st.focusClipInspector('motion')],
      ['Shift + B', '打开所选片段的曲线变速', st => st.focusClipInspector('speed')],
      ['Alt + Shift + K', '在播放头处添加画面关键帧', st => {
        if (st.selectedClipId) st.addKeyframeAtPlayhead(st.selectedClipId)
        else st.showToast('请先选择视频片段', 'info')
      }],
      ['Ctrl + .', '音量增加 0.1 dB', st => st.nudgeVolume(0.1)],
      ['Ctrl + ,', '音量降低 0.1 dB', st => st.nudgeVolume(-0.1)],
      ['P', '切换主轨磁吸', st => st.toggleMagnet()],
      ['N', '切换拖动时自动吸附', st => st.toggleSnap()],
      ['`', '切换主轨联动，按 Esc 下方的反引号键', st => st.toggleLink()],
      ['S', '切换预览轴，悬停时预览对应画面', st => st.toggleSkimmer()],
      ['Shift + Z', '缩放时间线以显示全片', (st, w) => st.fitTimelineToWidth(w.viewportWidth())],
      ['Ctrl + + / Ctrl + -', '放大或缩小时间线', (st, _, e) => st.setPxPerSec(st.pxPerSec * (e.key === '-' ? 0.8 : 1.25))],
      ['Alt + 拖动', '拖动复制片段，保留原片段及剪贴板内容'],
      ['Ctrl + 滚轮', '以指针位置为中心缩放时间线'],
      ['Shift + 滚轮 / Alt + 滚轮', '横向滚动时间线'],
    ],
  },
  {
    title: '编辑与工程',
    items: [
      ['Ctrl + Z', '撤销', st => st.undo()],
      ['Ctrl + Y / Ctrl + Shift + Z', '重做', st => st.redo()],
      ['Ctrl + X', '剪切选中项', st => st.cutSelectedItems()],
      ['Ctrl + C', '复制选中项', st => st.copySelectedClip()],
      ['Ctrl + V', '粘贴已复制或剪切的片段', st => st.pasteClip()],
      ['Ctrl + D', '克隆选中视频片段', st => { if (st.selectedClipId) st.duplicateClip(st.selectedClipId) }],
      ['Ctrl + Shift + C', '复制片段属性', st => st.copyClipAttributes()],
      ['Ctrl + Shift + V', '选择性粘贴调色、变换、蒙版或声音属性', st => st.setPasteAttributesModalOpen(true)],
      ['Ctrl + Shift + S', '从视频片段分离原声到独立音频轨', extractAudio],
      ['Ctrl + R', '打开画面与变速面板', st => st.setInspectorTab('video')],
      ['Ctrl + N', '打开草稿箱以新建工程', st => st.setProjectModalOpen(true), 'editor'],
      ['Ctrl + I', '打开素材库并导入视频或图片', (st, w) => {
        if (!st.project) return st.setProjectModalOpen(true)
        st.setLeftTab('media')
        w.importMedia()
      }, 'editor'],
      ['Ctrl + S', '立即保存工程', (_, w) => w.save(), 'global'],
      ['Ctrl + E', '时间轴导出成片，素材初检导出精选素材包', (st, w) => st.openExportModal(w.inspecting ? 'package' : 'mp4'), 'global'],
      ['?', '打开快捷键速查', st => st.setShortcutsModalOpen(true), 'global'],
      ['Escape', '关闭弹窗、退出预剪或工具、取消选择', escape, 'global'],
    ],
  },
]

function bindings(profile: ShortcutProfile) {
  const shortcuts = new Map<string, Shortcut>()
  for (const group of SHORTCUT_GROUPS) {
    for (const item of group.items) {
      if (!item[2]) continue
      for (const key of shortcutLabel(profile, item[0]).split(' / ')) shortcuts.set(key.toLowerCase().replace(/\s/g, ''), item)
    }
  }
  return shortcuts
}
const byProfile = { vlogcut: bindings('vlogcut'), fcp: bindings('fcp') }

const displayKey: Record<string, string> = {
  ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', ' ': 'space', '=': '+',
}

export function handleEditorShortcut(e: KeyboardEvent, st: Editor, workspace: Workspace) {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
  const target = e.target as HTMLElement | null
  if (target?.closest?.('dialog[open]')) return
  const saveName = target?.matches?.('input.vc-project-name') && (e.ctrlKey || e.metaKey) &&
    !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's'
  if (!saveName && (target?.isContentEditable || target?.closest?.('input, textarea, select, [role="textbox"]'))) return
  if (e.key === 'Enter' && target?.closest?.('button, summary, a') &&
    !target.closest('.vc-thumb, .vc-file-name > button:first-child, button[aria-label^="预剪 "]')) return

  const modal = st.cropModalClipId || st.pasteAttributesModalOpen || st.exportModalOpen ||
    st.projectModalOpen || st.shortcutsModalOpen || st.cacheModalOpen || st.coverModalOpen ||
    st.trackPointPickMode || st.removalBoxPickMode
  if (modal && e.key !== 'Escape') return

  // Shift produces punctuation itself on a US keyboard. Other modified letters
  // must match exactly: Alt+Q or Shift+W may never fall through to destructive trims.
  const key = e.code === 'Backquote' ? (e.shiftKey ? '~' : '`')
    : e.altKey && e.shiftKey && (e.code === 'Minus' || e.key === '_') ? '-'
    : e.shiftKey && e.key === '/' ? '?' : displayKey[e.key] ?? e.key.toLowerCase()
  const shift = e.shiftKey && !['?', '~'].includes(key) && (key !== '+' || e.altKey)
  const chord = (e.ctrlKey || e.metaKey ? 'ctrl+' : '') + (e.altKey ? 'alt+' : '') + (shift ? 'shift+' : '') + key
  const item = byProfile[st.shortcutProfile ?? 'vlogcut'].get(chord)
  if (!item) return
  const [, , run, scope = 'timeline'] = item
  if (workspace.inspecting && scope !== 'global') return
  if (scope === 'source' && st.previewMode !== 'source') return
  e.preventDefault()
  if (scope === 'timeline' && st.previewMode !== 'timeline') return
  if (e.repeat && run !== navigate && !['+', '-', '.', ','].includes(key)) return
  run?.(st, workspace, e)
}
