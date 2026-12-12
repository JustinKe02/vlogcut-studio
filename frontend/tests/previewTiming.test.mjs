import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'

const result = await build({
  stdin: {
    contents: 'export * from "./previewTiming"; export * from "./timeline"',
    resolveDir: fileURLToPath(new URL('../src/utils/', import.meta.url)),
  },
  format: 'esm', platform: 'browser', bundle: true, write: false,
})
const {
  stepFrame, previewSampleTime, filmstripTime, filmstripTrim, sourceMonitorDuration, syncMediaTime,
  clipDuration, formatFrameTime, findActiveV1AtTime, findActiveVideoOverlaysAtTime,
  getTimelineDuration, SPEED_CURVE_PRESETS, transitionSample,
} = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))

const clip = Object.freeze({ id: 'one', track: 'V1', timeline_start: 1, source_start: 3, source_end: 7, speed: 2 })
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, actual + ' ≠ ' + expected)

test('逐帧从帧间位置落到相邻帧，边界停住，非整数帧率不累计舍入误差', () => {
  near(stepFrame(0.035, 1, 30, 2), 2 / 30)
  near(stepFrame(0.035, -1, 30, 2), 1 / 30)
  assert.equal(stepFrame(0, -1, 30, 2), 0)
  assert.equal(stepFrame(2, 1, 30, 2), 2)
  let t = 0
  for (let i = 0; i < 300; i++) t = stepFrame(t, 1, 29.97, 20)
  near(t, 300 / 29.97)
  assert.equal(formatFrameTime(t, 29.97), '00:10:00')
  assert.equal(formatFrameTime(1 / 60, 60), '00:00:01')
  assert.equal(formatFrameTime(3601, 30), '01:00:01:00')
})

test('片头空白、剪接点与音频尾不显示上一段，只有全片末尾回显最终画面', () => {
  const next = { ...clip, id: 'two', timeline_start: 3, source_start: 8, source_end: 10 }
  const clips = [clip, next]
  const at = (t, duration = 4) => findActiveV1AtTime(clips, previewSampleTime(t, duration, 30))
  assert.equal(at(0.99), null)
  assert.equal(at(3).clip.id, 'two')
  assert.equal(at(3).sourceTime, 8)
  near(at(4).sourceTime, 10 - 2 / 30)
  const audioEnd = getTimelineDuration(clips, { bgm_clips: [{ timeline_start: 0, duration: 6 }] })
  assert.equal(at(4, audioEnd), null)
  assert.equal(at(4.01, audioEnd), null)
  assert.equal(at(audioEnd, audioEnd), null)
  assert.equal(at(4.01), null)
  const overlays = [{ ...next, track: 'V2' }]
  assert.equal(findActiveVideoOverlaysAtTime(overlays, 4).length, 0)
  assert.equal(findActiveVideoOverlaysAtTime(overlays, previewSampleTime(4, 4, 30)).length, 1)
})

test('预览条按源素材秒数定位，常速与曲线变速均可反向映射，出点不会选中下一段', () => {
  const ramp = { ...clip, speed_curve_preset: 'hero', speed_curve: SPEED_CURVE_PRESETS.hero.points }
  for (const item of [clip, ramp]) {
    const at = (source) => findActiveV1AtTime([item], filmstripTime(item, source, 30))
    assert.equal(at(0).sourceTime, 3)
    for (const source of [3.25, 4.11, 4.8, 5.3, 6.7]) near(at(source).sourceTime, source)
    assert.ok(at(7).sourceTime < 7)
    assert.ok(filmstripTime(item, 8, 30) < 1 + clipDuration(item))
  }
})

test('预览条拖过另一端时固定对边并保留一帧，允许恢复已裁掉的源画面', () => {
  const start = filmstripTrim(clip, 8, 'in', 30, 10)
  near(start.start, 7 - 2 / 30)
  assert.equal(start.end, 7)
  const end = filmstripTrim(clip, 1, 'out', 30, 10)
  assert.equal(end.start, 3)
  near(end.end, 3 + 2 / 30)
  assert.deepEqual(filmstripTrim(clip, 0, 'in', 30, 10), { start: 0, end: 7 })
  assert.deepEqual(filmstripTrim(clip, 11, 'out', 30, 10), { start: 3, end: 10 })
})

test('素材预剪取真实短视频长度，静态图片使用四秒时长', () => {
  assert.equal(sourceMonitorDuration({ media_type: 'video', duration: 0.07 }), 0.07)
  assert.equal(sourceMonitorDuration({ media_type: 'image', duration: 0 }), 4)
  assert.equal(sourceMonitorDuration(null), 0)
  assert.equal(previewSampleTime(0.01, 0.01, 30), 0)
})

test('同一素材相邻短切精确跳帧，连续播放不反复打断解码', () => {
  const media = { readyState: 2, currentTime: 2, duration: 5, seeking: false }
  syncMediaTime(media, 2.05, false)
  assert.equal(media.currentTime, 2)
  syncMediaTime(media, 2.05, true)
  assert.equal(media.currentTime, 2.05)
  media.seeking = true
  syncMediaTime(media, 3, false)
  assert.equal(media.currentTime, 2.05)
  syncMediaTime(media, 6, true)
  assert.equal(media.currentTime, 5)
  media.readyState = 0
  syncMediaTime(media, 0, true)
  assert.equal(media.currentTime, 5)
})

test('转场按相邻片段的真实重叠播放，首段不误淡入，间隙后遵循入场动画', () => {
  const transition_in = { type: 'fade', duration: 2 }
  const left = { ...clip, id: 'left', timeline_start: 0, transition_in }
  const right = { ...clip, id: 'right', timeline_start: 1.55, source_start: 8, source_end: 10, transition_in }
  const sample = (clips, time) => transitionSample(clips, findActiveV1AtTime(clips, time))
  assert.equal(sample([left], 0), null)
  const mid = sample([left, right], 1.775)
  near(mid.progress, 0.5)
  near(mid.outgoing.sourceTime, 6.55)
  assert.equal(sample([left, right], 2.05), null)
  const afterGap = { ...right, timeline_start: 3 }
  assert.equal(sample([left, afterGap], 3.1).outgoing, null)
  assert.equal(sample([left, { ...afterGap, animation: { in_type: 'fade' } }], 3.1), null)
})
