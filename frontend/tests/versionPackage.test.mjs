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
const { packageTitles, rankSongs, soundClip, starter, suggestSounds } = await load('../src/utils/vlogPackage.ts')
const { mergeWorkerEdits } = await load('../src/utils/mergeWorkerEdits.ts')

test('复用两期模板时替换标题日期地点，短片不堆叠片尾和角标', () => {
  const template = { ...starter, intro: '{标题} · {日期}' }
  const a = packageTitles(template, 8, false, { 标题: '海边', 日期: '周一', 地点: '厦门' })
  const b = packageTitles(template, 10, true, { 标题: '山间', 日期: '周三', 地点: '成都' })
  assert.deepEqual(a.map(o => o.text), ['海边 · 周一', '厦门', '下次见 · 厦门'])
  assert.deepEqual(b.map(o => o.text), ['山间 · 周三', '成都', '下次见 · 成都'])
  assert.ok(b.every(o => o.timeline_start + o.duration <= 10))
  assert.notEqual(a[1].pos_y, b[1].pos_y)
  assert.equal(packageTitles(template, 1, false, { 标题: '短片' }).length, 1)
  assert.equal(template.intro, '{标题} · {日期}')
})

test('按主题重排本地歌曲，短音乐循环并压低，音效不循环且不超长', () => {
  const songs = [{ bpm: 82, duration: 9 }, { bpm: 134, duration: 18 }, { bpm: 106, duration: 12 }]
  assert.equal(rankSongs(songs, '动感', 15)[0].bpm, 134)
  assert.equal(rankSongs(songs, '旅行', 11)[0].bpm, 106)
  const music = soundClip(songs[0], 0, 30, 0, 0.3)
  assert.equal(music.loop && music.ducking_enabled, true)
  const fx = soundClip({ duration: 3 }, 2, 0.4, 2, 0.4)
  assert.equal(fx.source_end, 0.4)
  assert.equal(fx.loop || fx.ducking_enabled, false)
  const clip = { track: 'V1', timeline_start: 0, source_start: 0, source_end: 1, speed: 1 }
  const p = {
    clips: [clip, { ...clip, timeline_start: 1 }, { ...clip, timeline_start: 2, transition_in: { type: 'fade' } },
      { ...clip, timeline_start: 3, asset_id: 'photo' }, { ...clip, timeline_start: 4, disabled: true }],
    assets: [{ id: 'photo', media_type: 'image' }], markers: [{ time: 2.1 }, { time: 5 }],
    text_overlays: [{ timeline_start: 6 }],
  }
  assert.deepEqual(suggestSounds(p).map(s => s.id), ['whoosh', 'sweep', 'shutter', 'ding', 'pop'])
})

test('横版后台处理完成时保留竖版独立设置、手动修改和删除', () => {
  const snap = p => ({ id: p.active_sequence_id, name: p.active_sequence_name, subtitles: p.subtitles, volume: p.volume })
  const base = { id: 'p', active_sequence_id: 'h', active_sequence_name: '横版', assets: [{id: 'a'}],
    subtitles: [{ id: 's', text: '旧' }, { id: 'del', text: '删除' }], volume: 1 }
  const remote = structuredClone(base)
  remote.subtitles[0].secondary_text = 'old'
  remote.subtitles.push({ id: 'extra', text: '识别' })
  remote.assets[0].proxy_url = '/clip'
  const local = structuredClone(base)
  local.sequences = [snap(local)]
  local.sequences[0].subtitles = [{id:'s', text: '手改'}]
  local.active_sequence_id = 'v'
  local.active_sequence_name = '竖版'
  local.volume = 0.3
  const merged = mergeWorkerEdits(base, local, remote, snap)
  assert.equal(merged.volume, 0.3)
  assert.equal(merged.assets[0].proxy_url, '/clip')
  assert.deepEqual(merged.subtitles, local.subtitles)
  assert.deepEqual(merged.sequences[0].subtitles, [{ id: 's', text: '手改' }, { id: 'extra', text: '识别' }])
  assert.throws(() => mergeWorkerEdits(base, local, { ...remote, id: 'other' }, snap))
})
