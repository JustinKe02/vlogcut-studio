import { useEffect, useState, type ReactNode } from 'react'
import {
  ArrowLeftFromLine, ArrowLeftToLine, ArrowRightFromLine, ArrowRightToLine, AudioWaveform,
  Bookmark, Camera, Captions, Clipboard, Copy, CopyPlus, Crop, DiamondPlus, Eye, EyeOff,
  Film, FlipHorizontal2, FolderArchive, Gauge, Layers, Mic, Music, Play, Plus, RotateCw,
  Scissors, Shield, SlidersHorizontal, StepBack, Trash2, Volume2, VolumeX, type LucideIcon,
} from 'lucide-react'
import { api } from '../api/client'
import { ensureTimelineSaved, useEditorStore } from '../store/editorStore'
import { useWorkspace } from '../store/workspaceStore'
import type { TimelineClip } from '../types'
import { shortcutLabel } from '../utils/shortcutProfiles'
import { clipDuration, clipHasSpeedCurve, getVideoTrackCount, timelineOffsetToSourceInfo } from '../utils/timeline'
import { speechClips, transcribeClips, useTranscription } from '../utils/transcription'

const tabs = ['常用', '画面', '音频', '轨道'] as const
type Props = {
  clip: TimelineClip
  x: number
  y: number
  at: number
  selectionCount: number
  groupButtons: ReactNode
  replace: () => void
  close: () => void
}

export function ClipContextMenu({ clip, x, y, at, selectionCount, groupButtons, replace, close }: Props) {
  const s = useEditorStore()
  const submitting = useTranscription(state => state.submitting)
  const [tab, setTab] = useState<typeof tabs[number]>('常用')
  useEffect(() => {
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopImmediatePropagation()
      close()
    }
    window.addEventListener('keydown', dismiss, true)
    return () => window.removeEventListener('keydown', dismiss, true)
  }, [close])
  const { project } = s
  if (!project) return null
  const asset = project.assets.find(a => a.id === clip.asset_id)
  const video = asset && asset.media_type !== 'image' && !clip.is_compound
  const audio = video && asset.has_audio
  const speechIds = s.selectedClipIds.includes(clip.id) ? s.selectedClipIds : [clip.id]
  const cuts = speechClips(project, speechIds)
  const speechHint = submitting ? '提交中…' : speechIds.length > 1 ? `共 ${cuts.length} 段`
    : clip.disabled ? '片段已停用' : clip.is_compound ? '请先解除复合'
    : !cuts.length ? '无可识别音轨' : '仅此片段'
  const speechTitle = speechIds.length > 1
    ? `已选 ${speechIds.length} 段视频，将识别其中 ${cuts.length} 段。自动跳过无声、停用和复合片段`
    : '仅识别当前片段使用的音频。模型和语言可在「文本」中设置'
  const separated = asset?.separation_status === 'done'
  const duration = clipDuration(clip)
  const start = clip.timeline_start
  const end = start + duration
  const time = Math.max(start, Math.min(at, end - 1 / project.fps))
  const id = clip.id
  const count = getVideoTrackCount(project)
  const many = selectionCount > 1 && s.selectedClipIds.includes(id)
  const speedCurve = clipHasSpeedCurve(clip)
  const keys = (binding: string) => shortcutLabel(s.shortcutProfile, binding).replace(/ /g, '')
  const run = (action: () => unknown) => {
    close()
    action()
  }
  const item = (Icon: LucideIcon, label: string, action: () => unknown, hint = '', disabled = false) =>
    <button className="tl-clip-command" disabled={disabled} onClick={() => run(action)}>
      <Icon size={15} /><span>{label}</span>{hint && <small>{hint}</small>}
    </button>

  const sourcePreview = () => {
    const workspace = useWorkspace.getState()
    if (workspace.panels[workspace.layout].hideLibrary) workspace.setPanels({ hideLibrary: false })
    s.setLeftTab('media')
    s.openSourcePreview(clip.asset_id)
    s.setSourceIn(clip.source_start)
    s.setSourceOut(clip.source_end)
    s.setSourcePlayhead(clip.source_start + timelineOffsetToSourceInfo(clip, time - start).sourceOffset)
  }
  const processVideo = async (kind: 'reverse' | 'separate') => {
    try {
      await ensureTimelineSaved(project)
      const task = kind === 'reverse'
        ? await api.reverseClip(project.id, id)
        : await api.separateAudio(project.id, [clip.asset_id], 'fast')
      s.pushTaskUpdate(task)
      s.showToast(kind === 'reverse' ? '正在倒放，完成后替换此片段' : '正在分离原素材的人声和背景音', 'info')
    } catch (error) {
      s.showToast('任务启动失败，' + String(error), 'error')
    }
  }

  return <div className="fixed tl-clip-menu" role="group" aria-label="视频片段菜单"
    style={{ left: x, top: y, maxHeight: window.innerHeight - y - 12 }}
    onClick={e => e.stopPropagation()} onContextMenu={e => e.preventDefault()}>
    <button className="tl-clip-command tl-clip-speech" aria-label="识别字幕"
      disabled={!cuts.length || submitting}
      title={!cuts.length && speechIds.length === 1 ? speechHint : speechTitle}
      onClick={() => run(() => transcribeClips(cuts))}>
      <Captions size={17} /><span>识别字幕</span><small>{speechHint}</small>
    </button>
    <div className="tl-clip-tabs">
      {tabs.map(name => <button key={name} aria-pressed={tab === name}
        onClick={() => setTab(name)}>{name}</button>)}
    </div>
    <div className="tl-clip-commands" key={tab}>
      {tab === '常用' && <>
        {item(Scissors, '分割片段', s.splitAtPlayhead, keys('Ctrl + B'))}
        {item(ArrowLeftToLine, '向左裁剪删除', s.trimLeftAtPlayhead, 'Q')}
        {item(ArrowRightToLine, '向右裁剪删除', s.trimRightAtPlayhead, 'W')}
        {item(Captions, '在此处添加字幕', () => s.addStandaloneSubtitle(undefined, time, Math.min(3, end - time)),
          '', clip.disabled || end - time < 0.3 || s.trackLocks.T1)}
        {item(Bookmark, '在此处添加标记', () => { s.setPlayhead(time); s.addMarkerAtPlayhead() })}
        {item(Play, '预览原素材对应片段', sourcePreview, '', !video || asset.source_missing)}
        {!clip.is_compound && item(Layers, '替换片段…', replace)}
        {item(Camera, '定格当前帧 (3秒)', s.freezeFrameAtPlayhead, '', !video || clip.track !== 'V1' || clip.disabled)}
        {item(Music, '分离音频到独立音频轨', () => s.extractClipAudioToTrack(id, 'original'), '', !audio)}
        <hr />
        {groupButtons}
        {item(Scissors, '剪切选中项', s.cutSelectedItems, 'Ctrl+X')}
        {item(Copy, '复制片段', s.copySelectedClip, 'Ctrl+C')}
        {item(Clipboard, '粘贴到播放头', () => s.pasteClip(), 'Ctrl+V', !s.clipboard)}
        {item(CopyPlus, '克隆一份', () => s.duplicateClip(id), 'Ctrl+D')}
        {item(Copy, '复制片段属性', () => s.copyClipAttributes(id), 'Ctrl+Shift+C')}
        {item(Clipboard, '选择性粘贴属性…', () => s.setPasteAttributesModalOpen(true), 'Ctrl+Shift+V', !s.copiedAttributes)}
        <hr />
        {item(clip.disabled ? Eye : EyeOff, clip.disabled ? '恢复片段' : '禁用/跳过片段', () => s.toggleClipDisabled(id), 'V')}
        {item(Trash2, many ? `批量删除已选 (${selectionCount}项)` : '删除片段',
          () => many ? s.deleteAllSelectedItems() : s.deleteClip(id), 'Del')}
      </>}
      {tab === '画面' && <>
        {item(Crop, '画面裁剪与构图', () => s.openCropModal(id))}
        {item(FlipHorizontal2, clip.transform.flip_horizontal ? '取消水平镜像' : '水平镜像翻转',
          () => s.updateClipTransform(id, { flip_horizontal: !clip.transform.flip_horizontal }))}
        {item(RotateCw, '顺时针旋转 90°', () => {
          const angle = clip.transform.rotation + 90
          s.updateClipTransform(id, { rotation: angle > 180 ? angle - 360 : angle })
        })}
        {item(DiamondPlus, '在此处添加关键帧', () => { s.setPlayhead(time); s.addKeyframeAtPlayhead(id) }, '', clip.disabled)}
        {item(StepBack, '倒放片段与声音', () => processVideo('reverse'), '', !video || asset.source_missing || clip.disabled)}
        <hr />
        <div className="tl-clip-speed"><Gauge size={15} />常规变速
          {speedCurve && <small>将替换曲线变速</small>}
        </div>
        <div className="tl-clip-tabs">
          {[0.5, 1, 1.5, 2].map(rate => <button key={rate} disabled={!video || clip.disabled}
            aria-pressed={!speedCurve && rate === clip.speed} onClick={() => run(() => s.updateClipSpeed(id, rate))}>
            {rate}×
          </button>)}
        </div>
      </>}
      {tab === '音频' && <>
        {item(Music, '分离音频到独立音频轨', () => s.extractClipAudioToTrack(id), '', !audio)}
        {item(AudioWaveform, separated ? '重新分离人声和背景音' : '分离人声和背景音',
          () => processVideo('separate'), '原素材', !audio || asset.separation_status === 'running')}
        {item(Mic, '仅保留人声', () => s.updateClipAudio(id, { mode: 'vocals_only' }), separated ? '' : '需先分离', !audio || !separated)}
        {item(Music, '仅保留背景音', () => s.updateClipAudio(id, { mode: 'background_only' }), separated ? '' : '需先分离', !audio || !separated)}
        {item(Volume2, '恢复原声音量', () => s.updateClipAudio(id, { mode: 'original' }), '100%', !audio)}
        {item(VolumeX, '片段静音', () => s.updateClipAudio(id, { vocals_volume: 0, background_volume: 0 }), '', !audio)}
        <hr />
        {item(SlidersHorizontal, clip.audio.denoise_enabled ? '关闭降噪' : '开启降噪',
          () => s.updateClipAudio(id, { denoise_enabled: !clip.audio.denoise_enabled }), '', !audio)}
        {item(Mic, clip.audio.voice_enhance ? '关闭人声增强' : '开启人声增强',
          () => s.updateClipAudio(id, { voice_enhance: !clip.audio.voice_enhance }), '', !audio)}
        {item(Shield, clip.ambient_protected ? '取消原声保护' : '保护原声，跳过静音清理',
          () => s.toggleClipAmbientProtected(id), '', !audio)}
      </>}
      {tab === '轨道' && <>
        {item(ArrowRightFromLine, '向右全选（从此片段起）', () => s.selectTimelineDirection(start, 'forward', null), keys('Shift + A'))}
        {item(ArrowLeftFromLine, '向左全选（到此片段止）', () => s.selectTimelineDirection(end, 'backward', null), keys('Alt + A'))}
        {item(Film, '将片段设为入出点范围', () => { s.setTimelineIn(start); s.setTimelineOut(end) }, '', clip.disabled)}
        {clip.is_compound
          ? item(FolderArchive, '解除复合片段（还原原片段）', () => s.uncompoundClip(id))
          : item(FolderArchive, '新建复合片段', () => s.createCompoundClip(s.selectedClipIds),
            s.selectedClipIds.length < 2 ? '需多选' : s.selectedClipIds.length + ' 段', s.selectedClipIds.length < 2)}
        <hr />
        {Array.from({ length: count }, (_, i) => 'V' + (i + 1)).filter(track => track !== clip.track)
          .map(track => <div key={track}>{item(Layers, track === 'V1' ? '移回 V1 主轨' : '移至 ' + track + ' 画中画轨',
            () => s.moveClipAcrossTracks(id, track, start), s.trackLocks[track] ? '已锁定' : '', s.trackLocks[track])}</div>)}
        {count < 8 && item(Plus, '移至新建视频轨 (V' + (count + 1) + ')',
          () => s.moveClipAcrossTracks(id, 'V' + (count + 1), start))}
      </>}
    </div>
  </div>
}
