import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/utils/mergeWorkerEdits.ts', import.meta.url))],
  format: 'esm', platform: 'browser', bundle: true, write: false,
})
const { mergeWorkerEdits } = await import('data:text/javascript;base64,' +
  Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

const snapshot = p => ({
  id: p.active_sequence_id, name: p.active_sequence_name, subtitles: p.subtitles,
  voiceover_clips: p.voiceover_clips, track_volumes: p.track_volumes,
})
const merge = (base, local, incoming) => mergeWorkerEdits(base, local, incoming, snapshot)
const project = () => ({
  id: 'p', name: '原题', revision: 1, updated_at: 't1', assets: [{ id: 'a', tag: 'none' }, { id: 'b' }],
  active_sequence_id: 'h', active_sequence_name: '横版', sequences: [],
  subtitles: [{ id: 's', text: '原句', asset_id: 'a' }], voiceover_clips: [],
  track_volumes: { A1: 0.5 }, device_lut_rules: { standard: null },
})

test('后台转写、素材处理与本地改名、标签同时保存，下一次写入不重复添加条目', () => {
  const base = project()
  const local = structuredClone(base)
  local.name = '手动标题'
  local.assets[0].tag = 'highlight'
  const disk = structuredClone(base)
  disk.revision = 2
  disk.updated_at = 't2'
  disk.assets[0].proxy_url = '/asset'
  disk.subtitles.push({ id: 'new', text: '后台新字幕', asset_id: 'b' })
  disk.device_lut_rules.standard = 'a.cube'
  const inputs = structuredClone([base, local, disk])
  const pending = merge(base, local, disk)
  assert.equal(pending.name, '手动标题')
  assert.equal(pending.revision, 2)
  assert.equal(pending.updated_at, 't2')
  assert.deepEqual(pending.assets[0], { id: 'a', tag: 'highlight', proxy_url: '/asset' })
  assert.deepEqual(pending.subtitles, disk.subtitles)
  assert.deepEqual(pending.device_lut_rules, disk.device_lut_rules)
  assert.deepEqual(merge(disk, pending, disk).subtitles, disk.subtitles)
  assert.deepEqual([base, local, disk], inputs)
})

test('冲突重试和保存回执之间用户再次改名、删句并加配音，后台新字幕和配音各保留一次', () => {
  const base = project()
  const sent = { ...base, name: '第一次改名' }
  const disk = structuredClone(base)
  disk.revision = 2
  disk.subtitles.push({ id: 'new', text: '后台新句', asset_id: 'b' })
  const first = merge(base, sent, disk)
  const late = { ...disk, revision: 3, voiceover_clips: [{ id: 'worker', name: '配音' }] }
  const receipt = { ...merge(disk, first, late), revision: 4 }
  const latest = { ...sent, name: '最后标题', subtitles: [], voiceover_clips: [{ id: 'mine' }] }
  const next = merge(sent, latest, receipt)
  assert.equal(next.name, '最后标题')
  assert.equal(next.revision, 4)
  assert.deepEqual(next.subtitles.map(s => s.id), ['new'])
  assert.deepEqual(next.voiceover_clips.map(c => c.id), ['mine', 'worker'])
})

test('在竖版编辑时接收横版任务，保留手改原文、删句和分轨设置，已删序列不重建', () => {
  const base = project()
  base.subtitles.push({ id: 'remove', text: '删去' }, { id: 'keep', text: '保留' })
  const vertical = { ...structuredClone(snapshot(base)), id: 'v', name: '竖版', subtitles: [] }
  const deleted = { ...vertical, id: 'old' }
  base.sequences = [snapshot(base), vertical, deleted]
  const disk = structuredClone(base)
  disk.subtitles = disk.subtitles.map(s => ({ ...s, secondary_text: '译文' }))
  disk.voiceover_clips.push({ id: 'h-voice' })
  disk.sequences[2].voiceover_clips = [{ id: 'old-voice' }]
  const local = structuredClone(base)
  local.sequences.pop()
  local.sequences[0].subtitles[0].text = '手改'
  local.sequences[0].subtitles.splice(1, 1)
  Object.assign(local, { active_sequence_id: 'v', active_sequence_name: '竖版修改',
    subtitles: [{ id: 'v-caption' }], track_volumes: { A1: 0.9 } })
  const out = merge(base, local, disk)
  assert.deepEqual(out.sequences.map(s => s.id), ['h', 'v'])
  assert.deepEqual(out.sequences[0].subtitles, [
    { id: 's', text: '手改', asset_id: 'a' }, { id: 'keep', text: '保留', secondary_text: '译文' },
  ])
  assert.deepEqual(out.sequences[0].voiceover_clips, [{ id: 'h-voice' }])
  assert.deepEqual(out.sequences[1], snapshot(local))
  assert.deepEqual(snapshot(out), snapshot(local))
})

test('重新识别为全新字幕 ID 时按素材保护手改或删除，其他素材照常合并', () => {
  const base = project()
  base.subtitles.push({ id: 's2', text: '原句二', asset_id: 'a' }, { id: 's3', text: '旧', asset_id: 'b' })
  const fresh = { id: 'other', asset_id: 'b', text: '另一个素材的新字幕' }
  const disk = { ...base, subtitles: [{ id: 'auto', asset_id: 'a', text: '重新识别' }, fresh] }
  for (const lines of [
    [{ ...base.subtitles[0], text: '改字' }, base.subtitles[1]],
    [base.subtitles[0], { ...base.subtitles[1], deleted: true }],
    [],
  ]) {
    const local = { ...base, subtitles: [...lines, { text: '旧', asset_id: 'b', id: 's3' }] }
    assert.deepEqual(merge(base, local, disk).subtitles, [...lines, fresh])
  }
})

test('旧序列未保存空配音轨时合并两边新增的配音，音量删除和修改可并存', () => {
  const base = project()
  delete base.voiceover_clips
  const local = { ...base, voiceover_clips: [{ id: 'manual' }], track_volumes: { A1: 0.5, A2: 1 } }
  const disk = { ...base, name: '后台改名', voiceover_clips: [{ id: 'dub' }], track_volumes: {} }
  const out = merge(base, local, disk)
  assert.deepEqual(out.voiceover_clips, [{ id: 'manual' }, { id: 'dub' }])
  assert.deepEqual(out.track_volumes, { A2: 1 })
  assert.equal(out.name, '后台改名')
})

test('隔离不同工程，当前时间线已在磁盘删除时拒绝写入', () => {
  const base = project()
  assert.throws(() => merge(base, base, { ...base, id: 'other' }), /工程已切换/)
  assert.throws(() => merge(base, { ...base, name: '手改' }, { ...base, active_sequence_id: 'v' }), /时间线已删除/)
})
