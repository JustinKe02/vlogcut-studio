import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'

async function load(file) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(file, import.meta.url))],
    format: 'esm', platform: 'browser', bundle: true, write: false,
  })
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))
}
const { comparisonTiming, seekComparison } = await load('../src/components/HighlightReview/comparePlayback.ts')
const { alignedBounds, cameraCut, cameraResults, cameraSample, cutBackToMaster } = await load('../src/utils/cameraCuts.ts')

test('对比使用各自裁剪后的入点，较短的出点决定播放长度', () => {
  const a = { media_type: 'video', source_start: 20, source_end: 60, trim_start: 23.5, trim_end: 35 }
  const b = { media_type: 'video', source_start: 1, source_end: 4, trim_start: 1.25 }
  const { starts, duration } = comparisonTiming([a, b])
  assert.deepEqual(starts, [23.5, 1.25])
  assert.equal(duration, 2.75)
  const players = [{ readyState: 1, currentTime: 0 }, { readyState: 1, currentTime: 0 }]
  seekComparison(players, starts, 2)
  assert.deepEqual(players.map(p => p.currentTime), [25.5, 3.25])
  players[1].currentTime += 0.5
  seekComparison(players, starts, 2.01, 0.075)
  assert.deepEqual(players.map(p => p.currentTime), [25.5, 3.26])
  const photo = { media_type: 'image', source_start: 0, source_end: 0 }
  assert.equal(comparisonTiming([photo, b]).duration, 2.75)
  assert.equal(comparisonTiming([photo, photo]).duration, 0)
})

test('变速和预剪后双机切镜仍映射到副机源时间，主音轨不变', () => {
  const a = Object.freeze({ id: 'a', track: 'V1', asset_id: 'a1', source_start: 8, source_end: 38, timeline_start: 5, speed: 1.2 })
  const b = { id: 'b', duration: 60, device_type: 'standard' }
  const sync = { first: 3, last: 60, rate: 1.00012, offset: -3 }
  assert.deepEqual(alignedBounds(a, sync), { start: 5, end: 30 })
  const project = { clips: [a], device_lut_rules: {} }
  const clips = cameraCut(project, a, b, sync, 10, true)
  assert.equal(clips[0], a)
  assert.equal(clips[1].overlay_audio_enabled, false)
  assert.equal(clips[1].audio.vocals_volume, 0)
  assert.equal(clips[1].source_start, 14 * sync.rate - 3)
  const after = cameraCut({ ...project, clips }, a, b, sync, 15, false)
  assert.ok(Math.abs(after[1].source_end - (20 * sync.rate - 3)) < 0.000001)
  assert.equal(after[0], a)
  assert.ok(clips[1].source_end > after[1].source_end)
  assert.throws(() => cameraCut({ ...project, clips }, a, b, sync, 11, true), /已有/)
  assert.throws(() => cameraCut({ ...project, track_locks: { V2: true } }, a, b, sync, 11, true), /解锁/)
})

const master = Object.freeze({ id: 'master', asset_id: 'a', track: 'V1', source_start: 4,
  source_end: 64, timeline_start: 1, speed: 1.25, audio: { vocals_volume: 1 } })
const fit = { first: 4, last: 65, offset: -3, rate: 1.000125, anchors: 7, residual_ms: 2, correlation: 0.57 }
const other = Object.freeze({ id: 'other', asset_id: 'overlay', track: 'V2', source_start: 1,
  source_end: 4, timeline_start: 16, speed: 1 })
const asset = id => ({ id, duration: 90, device_type: 'standard' })

test('多机位监看与落轨使用同一时钟，裁过、变速、负偏移和时钟漂移仍可对齐', () => {
  const project = { clips: [master], device_lut_rules: {} }
  const moved = { ...fit, offset: -9, first: 9 / fit.rate, last: 52 }
  const range = alignedBounds(master, moved)
  assert.equal(cameraSample(master, null, 1, 90), 4)
  assert.equal(cameraSample(master, null, 49, 90), null)
  assert.equal(cameraSample(master, moved, range.start - 0.0001, 90), null)
  assert.equal(cameraSample(master, moved, range.end, 90), null)
  assert.equal(cameraSample(master, moved, 25, 8), null)
  assert.equal(cameraSample(master, { ...fit, rate: NaN }, 2, 90), null)
  for (const time of [range.start, 9, 25.9, range.end - 0.5]) {
    const cut = cameraCut(project, master, asset('b'), moved, time).at(-1)
    assert.equal(cameraSample(master, moved, time, 90), cut.source_start)
  }
})

test('九机位直接切换，保留主音轨、下一段 V2，重开后无需再分析即可切回主机', () => {
  const project = { clips: [master, other], device_lut_rules: {} }
  for (const [i, id] of [...'bcdefghi'].entries()) {
    const time = i + 2
    const sync = { ...fit, rate: 1 + i * 0.0001, offset: i / 4 }
    project.clips = cameraCut(project, master, asset(id), sync, time)
    const cut = project.clips.at(-1)
    assert.equal(cut.asset_id, id)
    assert.equal(cut.sync_master_id, master.id)
    assert.equal(cut.overlay_audio_enabled, false)
    assert.equal(cut.source_start, (master.source_start + (time - 1) * 1.25) * sync.rate + sync.offset)
    assert.ok(Math.abs(cut.timeline_start + (cut.source_end - cut.source_start) / cut.speed - 16) < 1e-7)
    if (i) {
      const prev = project.clips.at(-2)
      assert.ok(Math.abs(prev.source_end - prev.source_start - prev.speed) < 1e-7)
    }
  }
  const returned = cutBackToMaster(project, master, 12)
  assert.equal(returned[0], master)
  assert.equal(returned[1], other)
  assert.equal(returned.length, 10)
  assert.ok(Math.abs(returned[9].source_end - returned[9].source_start - 3 * returned[9].speed) < 1e-7)
  const revised = cameraCut({ ...project, clips: returned }, master, asset('c'), fit, 11)
  const cut = revised.at(-1)
  assert.ok(Math.abs(cut.source_end - cut.source_start - cut.speed) < 1e-7)
  assert.equal(revised[1], other)
})

test('保护原有及禁用的 V2 片段，拒绝跨组切回、越界、非法漂移和过短切镜', () => {
  const project = { clips: [master, other], device_lut_rules: {} }
  const switchTo = (time, sync = fit) => cameraCut(project, master, asset('b'), sync, time)
  assert.throws(() => switchTo(16), /已有/)
  assert.throws(() => switchTo(15.95), /短/)
  assert.throws(() => switchTo(15, { ...fit, first: 38 }), /重合/)
  assert.throws(() => switchTo(15, { ...fit, rate: 1.01 }), /重新分析/)
  assert.throws(() => switchTo(15, { ...fit, offset: NaN }), /重新分析/)
  project.clips[1] = { ...other, disabled: true }
  assert.throws(() => switchTo(16), /已有/)
  project.clips[1] = { ...other, sync_master_id: 'unrelated' }
  assert.throws(() => cutBackToMaster(project, master, 17), /已有/)
  project.clips = switchTo(11)
  assert.throws(() => cutBackToMaster(project, master, 11.01), /过近/)
  assert.equal(cutBackToMaster(project, master, 11).length, 2)
  assert.equal(cameraCut(project, master, asset('c'), fit, 11).length, 3)
})

test('逐行同步兼容任意 UTF-8 分包，拒绝错组、重复、残缺和漂移异常的结果', async () => {
  const parse = async rows => {
    const bytes = new TextEncoder().encode(rows.map(row => JSON.stringify(row)).join('\n'))
    const stream = new ReadableStream({ start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]))
      controller.close()
    } })
    const results = []
    for await (const row of cameraResults(stream, ['b', 'c'])) results.push(row)
    return results
  }
  const b = { id: 'b', sync: fit }
  const c = { id: 'c', error: '录像完全无声' }
  assert.deepEqual(await parse([b, c]), [b, c])
  assert.ok((await parse([{ ...b, sync: { ...fit, residual_ms: 20 } }, c]))[0].error)
  await assert.rejects(() => parse([b]), /部分机位/)
  await assert.rejects(() => parse([b, b]), /重复/)
  await assert.rejects(() => parse([{ ...b, id: 'z' }, c]), /当前选择/)
  await assert.rejects(() => parse([{ fatal: '解码失败' }]), /解码失败/)
})
