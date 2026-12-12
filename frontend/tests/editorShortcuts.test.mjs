import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/utils/editorShortcuts.ts', import.meta.url))],
  format: 'esm', platform: 'browser', bundle: true, write: false,
})
const { SHORTCUT_GROUPS, handleEditorShortcut } =
  await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

const ctrl = { ctrlKey: true }
const shift = { shiftKey: true }
const alt = { altKey: true }
const ctrlShift = { ...ctrl, ...shift }
const video = { id: 'main', track: 'V1', asset_id: 'source', source_start: 1, source_end: 5, speed: 2, timeline_start: 0 }
const project = {
  fps: 25, assets: [{ id: 'source', duration: 10, fps: 50 }], clips: [video], subtitles: [],
  bgm_clips: [{ id: 'music', timeline_start: 0.75, source_start: 2, source_end: 11, speed: 2 }],
}

function setup(state = {}, workspace = {}) {
  const calls = []
  const record = name => (...args) => { calls.push([name, ...args]) }
  const editor = {
    project, trackLocks: {}, toolMode: 'select', previewMode: 'timeline', playhead: 1.01,
    sourcePreviewAssetId: 'source', sourceIn: 1, sourceOut: 6, sourcePlayhead: 2.01,
    ...Object.fromEntries([
      'setToolMode', 'splitAtPlayhead', 'splitAllTracksAtPlayhead', 'trimLeftAtPlayhead', 'trimRightAtPlayhead',
      'deleteAllSelectedItems', 'clearAllSelections', 'cutSelectedItems', 'copySelectedClip', 'pasteClip',
      'copyClipAttributes', 'setPasteAttributesModalOpen', 'setPreviewMode', 'setPreviewFullscreen',
      'togglePlay', 'setIsPlaying', 'setPlayhead', 'setSourcePlayhead', 'setSkimmerTime',
      'setSourceIn', 'setSourceOut', 'setTimelineIn', 'setTimelineOut', 'clearTimelineInOut',
      'setProjectModalOpen', 'setShortcutsModalOpen', 'setExportModalOpen', 'openExportModal',
      'toggleMagnet', 'toggleSnap', 'toggleSkimmer', 'toggleLink', 'addAssetToTimeline', 'setLeftTab',
      'extractClipAudioToTrack', 'createCompoundClip', 'uncompoundClip', 'fitTimelineToWidth', 'showToast',
    ].map(name => [name, record(name)])),
    ...state,
  }
  const context = { inspecting: false, save: record('save'), importMedia: record('import'), viewportWidth: () => 877, ...workspace }
  function press(key, flags = {}) {
    const event = { key, preventDefault() { this.defaultPrevented = true }, ...flags }
    handleEditorShortcut(event, editor, context)
    return Boolean(event.defaultPrevented)
  }
  return { calls, press }
}

test('快捷键表中的每个全局动作只有一个绑定，组合键与单键不会串用', () => {
  const bindings = SHORTCUT_GROUPS.flatMap(group => group.items.filter(row => row[2])
    .flatMap(([keys]) => keys.split(' / ').map(key => key.replaceAll(' ', '').toLowerCase())))
  assert.equal(new Set(bindings).size, bindings.length)
  const { press, calls } = setup()
  press('a')
  press('B')
  press('b', ctrl)
  press('B', ctrlShift)
  press('q')
  press('w')
  press('Q', shift)
  press('w', alt)
  press('q', { repeat: true })
  press('Delete')
  press('Backspace')
  assert.deepEqual(calls, [['setToolMode', 'select'], ['setToolMode', 'razor'], ['splitAtPlayhead'],
    ['splitAllTracksAtPlayhead'], ['trimLeftAtPlayhead'], ['trimRightAtPlayhead'],
    ['deleteAllSelectedItems'], ['deleteAllSelectedItems']])
})

test('输入、输入法合成、弹窗、初检工作区都不会触发后台剪辑', () => {
  const { press, calls } = setup()
  press('q', { target: { isContentEditable: true } })
  press('Delete', { target: { closest: selector => selector.includes('input') } })
  press('w', { isComposing: true })
  press('b', { ...ctrl, keyCode: 229 })
  press('q', { defaultPrevented: true })
  assert.deepEqual(calls, [])
  const modal = setup({ exportModalOpen: true })
  modal.press('Delete')
  modal.press('Escape')
  assert.deepEqual(modal.calls, [['setExportModalOpen', false]])
  const inspect = setup({}, { inspecting: true })
  inspect.press('Delete')
  inspect.press('s')
  inspect.press('s', ctrl)
  inspect.press('e', ctrl)
  assert.deepEqual(inspect.calls, [['save'], ['openExportModal', 'package']])
})

test('工程名输入框中可手动保存，输入法和关闭弹窗内不会误触发', () => {
  for (const inspecting of [true, false]) {
    const { calls, press } = setup({}, { inspecting })
    const target = { matches: s => s === 'input.vc-project-name', closest: s => s.includes('input') }
    press('s', { ...ctrl, target })
    press('s', { ...ctrl, target, isComposing: true })
    press('s', { ...ctrlShift, target })
    press('s', { ...ctrl, target: { closest: s => s.includes('dialog') } })
    assert.deepEqual(calls, [['save']])
  }
})

test('预剪素材时不处理时间线删除和剪切，入出点只影响素材，回车按区间入轨', () => {
  const { press, calls } = setup({ previewMode: 'source' })
  press('Delete')
  press('x', ctrl)
  press('b', ctrl)
  press('q')
  press('i')
  press('o')
  press('x', alt)
  press('Enter', { target: { closest: selector => selector.includes('button, summary') } })
  press('Enter')
  press('Escape')
  assert.deepEqual(calls.filter(([name]) => name !== 'showToast'), [
    ['setSourceIn', 2.01], ['setSourceOut', 2.01], ['setSourceIn', 0], ['setSourceOut', 10],
    ['addAssetToTimeline', 'source', 'V1', 1, 6], ['setPreviewMode', 'timeline'],
  ])
})

test('逐帧会暂停并清除悬停画面，时间线和素材各按自身帧率对齐', () => {
  const timeline = setup({ isPlaying: true, skimmerTime: 1.7 })
  timeline.press('ArrowRight')
  assert.deepEqual(timeline.calls, [['setSkimmerTime', null], ['setIsPlaying', false], ['setPlayhead', 1.04]])
  const source = setup({ previewMode: 'source' })
  source.press('ArrowRight', { repeat: true })
  source.press('ArrowLeft')
  source.press('Home')
  source.press('End')
  assert.deepEqual(source.calls, [['setSourcePlayhead', 2.02], ['setSourcePlayhead', 2],
    ['setSourcePlayhead', 1], ['setSourcePlayhead', 6]])
})

test('主轨磁吸、吸附、联动、预览轴、全屏和保存分别分派', () => {
  const { press, calls } = setup()
  press('p')
  press('n')
  press('·', { code: 'Backquote' })
  press('s')
  press('s', ctrl)
  press('~', shift)
  press('F', ctrlShift)
  press('Z', shift)
  assert.deepEqual(calls, [['toggleMagnet'], ['toggleSnap'], ['toggleLink'], ['toggleSkimmer'], ['save'],
    ['setPreviewFullscreen', true], ['setPreviewFullscreen', true], ['fitTimelineToWidth', 877]])
})

test('跨轨选区覆盖变速后的起止时间，清除边界和剪切互不干扰', () => {
  const { press, calls } = setup({ selectedClipId: 'main', selectedBgmIds: ['music'] })
  press('x')
  press('i', alt)
  press('o', alt)
  press('x', alt)
  press('x', ctrl)
  press('c', ctrl)
  press('v', { metaKey: true })
  press('C', ctrlShift)
  press('V', ctrlShift)
  assert.deepEqual(calls.filter(([name]) => name !== 'showToast'), [
    ['setTimelineIn', 0], ['setTimelineOut', 5.25], ['setTimelineIn', null], ['setTimelineOut', null],
    ['clearTimelineInOut'], ['cutSelectedItems'], ['copySelectedClip'], ['pasteClip'],
    ['copyClipAttributes'], ['setPasteAttributesModalOpen', true],
  ])
})

test('分离原声优先操作选中视频，选了音频或视频轨已锁定时不改动主轨', () => {
  const { press, calls } = setup()
  press('S', ctrlShift)
  assert.deepEqual(calls, [['extractClipAudioToTrack', 'main', 'original']])
  for (const state of [{ selectedBgmId: 'music' }, { selectedClipId: 'main', trackLocks: { V1: true } }]) {
    const locked = setup(state)
    locked.press('S', ctrlShift)
    assert.deepEqual(locked.calls.map(([name]) => name), ['showToast'])
  }
})

test('新建、导入、导出、取消选择和解除复合操作', () => {
  const { press, calls } = setup({ selectedClipIds: ['main'], selectedClipId: 'main' })
  press('n', ctrl)
  press('i', ctrl)
  press('e', ctrl)
  press('g', alt)
  press('G', { ...alt, ...shift })
  press('Escape')
  assert.deepEqual(calls, [['setProjectModalOpen', true], ['setLeftTab', 'media'], ['import'],
    ['openExportModal', 'mp4'], ['createCompoundClip', ['main']], ['uncompoundClip', 'main'], ['clearAllSelections']])
})
