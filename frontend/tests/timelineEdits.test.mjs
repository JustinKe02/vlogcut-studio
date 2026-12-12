import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'

// Exercise the real store and its undo stack. Do not connect to a running editor or its autosave endpoint.
globalThis.window = { addEventListener() {}, setTimeout: () => 1, clearTimeout() {} }
const bundle = await build({
  stdin: { contents: `
    export {useEditorStore} from './store/editorStore'
    export * from './utils/timeline'
    export * from './utils/timelineEdits'
  `, resolveDir: fileURLToPath(new URL('../src', import.meta.url)) },
  format: 'esm', platform: 'browser', bundle: true, write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
})
const { useEditorStore: store, clipDuration, findActiveV1AtTime, getTimelineDuration, snapPlacement,
  snapCandidates, timelineOffsetToSourceInfo, sourceOffsetToTimelineOffset, selectionRefs, sliceAudio,
} = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const st = store.getState
const video = (id, start, track = 'V1') => ({
  id, track, asset_id: 'v', timeline_start: start, source_start: 1, source_end: 5, speed: 1,
  audio: { fade_in: 0.4, fade_out: 0.6 }, transform: { scale: 1 }, disabled: false,
})
const sub = (id, start, end) => ({
  id, text: '字幕', asset_id: '', timeline_start: start, timeline_end: end,
  source_start: start, source_end: end, words: [], track_index: 0,
})
const sound = { id: 'm', duration: 10, source_start: 2, source_end: 0, speed: 2, timeline_start: 0, volume: 1 }
const close = (a, b, tolerance = 1e-6) => assert.ok(Math.abs(a - b) < tolerance, a + ' != ' + b)
function reset(patch = {}, options = {}) {
  const project = {
    id: 'test', fps: 30, magnet_enabled: true, assets: [{ id: 'v', duration: 12, media_type: 'video' }],
    clips: [video('a', 0), video('b', 4), video('c', 8)], bgm_clips: [], subtitles: [],
    device_lut_rules: {}, ...patch,
  }
  store.setState({ ...store.getInitialState(), project, playhead: 2, trackLocks: project.track_locks || {},
    magnetEnabled: project.magnet_enabled, flushPendingSave: async () => {}, ...options }, true)
}

test('选中不相交、锁定或禁用的片段时不能误切主轨，无效操作不加历史', () => {
  reset()
  st().selectClip('b')
  st().splitAtPlayhead()
  st().trimLeftAtPlayhead()
  st().trimRightAtPlayhead()
  assert.equal(st().past.length, 0)
  reset({ track_locks: { V1: true } })
  st().selectClip('a')
  st().splitAtPlayhead()
  st().deleteAllSelectedItems()
  st().trimClip('a', 0, 3)
  assert.equal(st().past.length, 0)
  reset({ clips: [{ ...video('skip', 0), disabled: true }, video('a', 0)] })
  st().selectClip('skip')
  st().splitAtPlayhead()
  assert.equal(st().past.length, 0)
})

test('多选只切选中轨，预览轴按工程帧率取点，音量与变换关键帧平移', () => {
  const a = video('a', 0)
  a.keyframes = [0, 4].map(time => ({ id: String(time), time, scale: time + 1, easing: 'linear' }))
  const m = { ...sound, volume_keyframes: [{ time: 0, volume: 0 }, { time: 4, volume: 1 }] }
  reset({ clips: [a, video('b', 0, 'V2')], bgm_clips: [m] }, { skimmerTime: 1.01 })
  st().selectItems([{ id: 'a', kind: 'clip' }, { id: 'm', kind: 'bgm' }])
  st().setSkimmerTime(1.01)
  st().splitAtPlayhead()
  const [left, right, overlay] = st().project.clips
  assert.equal(right.timeline_start, 1)
  assert.equal(left.source_end, 2)
  assert.equal(right.source_start, 2)
  assert.equal(right.keyframes[0].scale, 2)
  assert.equal(right.keyframes[1].time, 3)
  assert.equal(left.audio.fade_out, 0)
  assert.equal(right.audio.fade_in, 0)
  assert.equal(overlay.id, 'b')
  const [, audio] = st().project.bgm_clips
  assert.equal(audio.source_start, 4)
  assert.equal(audio.volume_keyframes[0].volume, 0.25)
  assert.equal(selectionRefs(st()).length, 2)
  assert.equal(st().past.length, 1)
  st().undo()
  assert.equal(st().project.clips.length, 2)
  assert.equal(st().project.bgm_clips.length, 1)
  assert.equal(selectionRefs(st()).length, 0)
  st().redo()
  assert.equal(st().project.clips.length, 3)
})

test('批量切分覆盖视频、音乐、旁白、字幕、贴片、特效、贴纸，锁定调节层不变', () => {
  const graphic = { id: 'x', timeline_start: 1, duration: 3 }
  reset({ clips: [video('a', 0), video('b', 0, 'V2')], bgm_clips: [sound],
    voiceover_clips: [sound], subtitles: [sub('s', 1, 4)], effect_clips: [graphic],
    sticker_clips: [graphic], adjustment_clips: [graphic], text_overlays: [graphic], track_locks: { ADJ: true } })
  st().splitAllTracksAtPlayhead()
  assert.equal(st().project.clips.length, 4)
  for (const key of ['bgm_clips', 'voiceover_clips', 'text_overlays', 'effect_clips', 'sticker_clips', 'subtitles']) {
    const [a,b] = st().project[key]
    assert.equal(b.timeline_start, 2)
    assert.notEqual(a.id, b.id)
  }
  assert.deepEqual(st().project.adjustment_clips, [graphic])
  assert.equal(st().past.length, 1)
  st().splitAllTracksAtPlayhead()
  assert.equal(st().past.length, 1)
})

test('磁吸关闭后向左裁剪保留空白，选中配音和字幕时主轨不动', () => {
  reset({ magnet_enabled: false, voiceover_clips: [sound], subtitles: [sub('s', 1, 4)] })
  st().trimLeftAtPlayhead()
  assert.equal(st().project.clips[0].timeline_start, 2)
  assert.equal(st().project.clips[1].timeline_start, 4)
  assert.equal(st().playhead, 2)
  st().selectVoiceover('m')
  st().trimLeftAtPlayhead()
  assert.equal(st().project.voiceover_clips[0].source_start, 6)
  st().selectSubtitle('s')
  st().trimRightAtPlayhead()
  assert.equal(st().project.subtitles[0].timeline_end, 2)
  assert.equal(st().project.clips[0].source_end, 5)
  assert.equal(findActiveV1AtTime(st().project.clips, 1), null)
})

test('多段删除按真实重排位移联动，跨镜头长音乐和锁定轨道受保护，可整步撤销', () => {
  reset({ subtitles: [sub('in', 1, 2), sub('later', 9, 11)], bgm_clips: [{ ...sound, speed: 1, source_start: 0 }],
    track_locks: { STK: true }, sticker_clips: [{ id: 'x', timeline_start: 9, duration: 1 }] })
  st().setSelectedClipIds(['a', 'b'])
  st().deleteAllSelectedItems()
  assert.deepEqual(st().project.subtitles, [sub('later', 1, 3)])
  assert.equal(st().project.sticker_clips[0].timeline_start, 9)
  assert.equal(st().project.bgm_clips.length, 1)
  assert.equal(st().project.clips[0].id, 'c')
  st().undo()
  assert.equal(st().project.subtitles.length, 2)
  st().toggleLinkType('sub')
  st().deleteClip('a')
  assert.deepEqual(st().project.subtitles.map(s => s.timeline_start), [1, 9])
})

test('关闭联动只吸合主轨，关闭磁吸仍能随主轨移动，复开顺序取自实际位置', () => {
  reset({ subtitles: [sub('s', 5, 6)] })
  st().toggleLink()
  st().deleteClip('a')
  assert.equal(st().project.subtitles[0].timeline_start, 5)
  reset({ magnet_enabled: false, subtitles: [sub('s', 1, 2)] })
  st().moveV1ClipFree('a', 13)
  assert.equal(st().project.subtitles[0].timeline_start, 14)
  st().toggleMagnet()
  assert.deepEqual(st().project.clips.map(c => c.id), ['b', 'c', 'a'])
  assert.equal(st().project.subtitles[0].timeline_start, 9)
  st().undo()
  assert.equal(st().magnetEnabled, false)
  assert.equal(st().project.clips[0].timeline_start, 13)
})

test('变速、拖动裁剪与重排均联动，主轨磁吸不改变副轨自身长度', () => {
  reset({ subtitles: [sub('s', 5, 7)] })
  st().updateClipSpeed('a', 2)
  assert.deepEqual(st().project.subtitles[0], sub('s', 3, 5))
  st().trimClip('a', 3, 5)
  assert.deepEqual(st().project.subtitles[0], sub('s', 2, 4))
  st().reorderV1ClipToIndex('b', 2)
  assert.deepEqual(st().project.subtitles[0], sub('s', 6, 8))
})

test('粘贴在播放头对齐，视频避开占用层与锁定层，混合选区保持相对偏移', () => {
  reset({ subtitles: [sub('s', 1, 2)], track_locks: { V2: true } })
  st().selectItems([{ kind: 'clip', id: 'a' }, { kind: 'sub', id: 's' }])
  st().copySelectedClip()
  st().pasteClip()
  const added = st().project.clips.at(-1)
  assert.equal(added.track, 'V3')
  assert.equal(added.timeline_start, 2)
  assert.equal(st().project.subtitles.at(-1).timeline_start, 3)
  assert.equal(st().project.clips[1].timeline_start, 4)
  assert.equal(selectionRefs(st()).length, 2)
  st().undo()
  st().setPlayhead(12)
  st().pasteClip()
  assert.equal(st().project.clips.at(-1).track, 'V1')
})

test('磁吸主轨剪切携带联动项，接缝粘贴后可找回字幕和视频', () => {
  reset({ subtitles: [sub('s', 1, 2)] })
  st().selectClip('a')
  st().cutSelectedItems()
  assert.equal(st().project.subtitles.length, 0)
  st().setPlayhead(0)
  st().pasteClip()
  assert.equal(st().project.clips[0].source_start, 1)
  assert.equal(st().project.subtitles[0].timeline_start, 1)
  assert.equal(st().past.length, 2)
})

test('素材库拖入按照主轨接缝插入，加号只追加到主轨尾部，忽略画中画尾部', () => {
  reset({ clips: [video('a', 0), video('b', 4), video('v2', 45, 'V2')] })
  st().addAssetToTimeline('v', 'V1', 1, 3, 3.9)
  assert.equal(st().project.clips[1].timeline_start, 4)
  assert.equal(st().playhead, 4)
  assert.equal(st().project.clips[2].timeline_start, 6)
  st().addAssetToTimeline('v', 'V1')
  assert.equal(st().playhead, 10)
})

test('时间线添加字幕后仅选中新字幕，删除不会连带原选中视频', () => {
  reset()
  st().selectClip('a')
  const id = st().addStandaloneSubtitle('新字幕')
  assert.deepEqual(selectionRefs(st()), [{kind: 'sub', id}])
  st().deleteAllSelectedItems()
  assert.equal(st().project.clips.length, 3)
  assert.equal(st().project.subtitles.length, 0)
})

test('帧级编辑保留一帧并精确识别剪辑点和片尾空白', () => {
  reset()
  st().splitClipAtTimelineTime('a', 1 / 30)
  const clips = st().project.clips
  close(clipDuration(clips[0]), 1 / 30)
  assert.equal(findActiveV1AtTime(clips, 1 / 30).clip.id, clips[1].id)
  assert.equal(findActiveV1AtTime(clips, 12.01), null)
  assert.equal(getTimelineDuration([], { bgm_clips: [sound] }), 4)
  assert.equal(sliceAudio(sound, 1, 2).source_start, 4)
})

test('曲线变速分割切在对应源时间，正反映射互逆', () => {
  const c = { ...video('a', 0), speed_curve_preset: 'custom', speed_curve: [{ x: 0, y: 0.5 }, { x: 1, y: 2 }] }
  reset({ clips: [c] })
  const source = timelineOffsetToSourceInfo(c, 2).sourceOffset
  close(sourceOffsetToTimelineOffset(c, source), 2)
  st().splitAtPlayhead()
  const [a,b] = st().project.clips
  close(a.source_end, c.source_start + source)
  close(b.source_start, a.source_end)
  close(clipDuration(a) + clipDuration(b), clipDuration(c), 1/30)
})

test('吸附排除被拖项并比较两端距离，开启和关闭吸附均可逐帧定位', () => {
  reset({ bgm_clips: [sound], subtitles: [sub('s', 1.5, 2.5)] })
  const points = snapCandidates(st().project, 2, [{kind:'sub', id:'s'}])
  assert.equal(points.includes(1.5), false)
  assert.equal(snapPlacement(2.05, 1.94, points, 100, 30).snappedTo, 4)
  assert.equal(snapPlacement(2.05, 1.94, [], 100, 30).snappedTo, null)
})

test('主轨关闭磁吸时按画面顺序前移后移，保留片头和镜头间空隙，联动只走一次', () => {
  const a = { ...video('a', 1), source_end: 3 }
  reset({ magnet_enabled: false, clips: [video('b', 6), video('c', 11), a],
    subtitles: [sub('s', 7, 8)] }, { linkEnabled: true })
  const starts = () => st().project.clips.map(c => [c.id, c.timeline_start])
  st().moveV1Clip('b', -1)
  assert.deepEqual(starts(), [['b', 1], ['a', 8], ['c', 11]])
  assert.equal(st().project.subtitles[0].timeline_start, 2)
  st().moveV1Clip('b', -1)
  assert.equal(st().past.length, 1)
  st().moveV1Clip('b', 1)
  assert.deepEqual(starts(), [['a', 1], ['b', 6], ['c', 11]])
  assert.equal(st().project.subtitles[0].timeline_start, 7)
  st().undo()
  assert.deepEqual(starts(), [['b', 1], ['a', 8], ['c', 11]])
})

test('锁定轨道也能阻止从属性栏改速、直接删除音频和工具栏换序', () => {
  reset({ track_locks: { V1: true, A1: true }, bgm_clips: [sound] })
  st().updateClipSpeed('a', 2)
  st().deleteBgm('m')
  st().moveV1Clip('a', 1)
  assert.equal(st().project.clips[0].speed, 1)
  assert.equal(st().project.bgm_clips.length, 1)
  assert.equal(st().past.length, 0)
})

test('复合片段中的单帧子片段不补长，解组继承外层转场', () => {
  const children = [{ ...video('a', 0), source_end: 1 + 1 / 30 }, video('b', 1 / 30)]
  const transition_in = { type: 'fade', duration: 0.2 }
  const compound = { ...video('p', 0), is_compound: true, compound_children: children, transition_in }
  close(clipDuration(compound), 4 + 1 / 30)
  reset({ clips: [compound] })
  st().uncompoundClip('p')
  assert.deepEqual(st().project.clips[0].transition_in, transition_in)
  close(st().project.clips[1].timeline_start, 1 / 30, 0.0001)
})
