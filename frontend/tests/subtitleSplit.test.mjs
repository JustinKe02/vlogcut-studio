import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { transformWithEsbuild } from 'vite'

const file = new URL('../src/utils/subtitleSplit.ts', import.meta.url)
const { code } = await transformWithEsbuild(await readFile(file, 'utf8'), file.pathname, { loader: 'ts' })
const { resegmentSubtitlesList, splitSubtitlePair, visualWidth } = await import(
  'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
)

test('splitSubtitlePair uses exact word boundary timestamps when synced', () => {
  const sub = {
    id: 'sub_1',
    asset_id: '',
    source_start: 10,
    source_end: 14,
    timeline_start: 10,
    timeline_end: 14,
    track_index: 0,
    text: '今天出发明天回家',
    words: [
      { word: '今天', start: 10.0, end: 10.6, deleted: false },
      { word: '出发', start: 10.6, end: 11.0, deleted: false },
      { word: '明天', start: 12.6, end: 13.2, deleted: false },
      { word: '回家', start: 13.2, end: 14.0, deleted: false },
    ],
    is_silence: false,
    deleted: false,
  }
  const pair = splitSubtitlePair(sub, 4, () => 'sub_2')
  assert.ok(pair)
  assert.equal(pair[0].text, '今天出发')
  assert.equal(pair[1].text, '明天回家')
  assert.equal(pair[0].timeline_end, 11.8)
  assert.equal(pair[1].timeline_start, 11.8)
  assert.equal(pair[0].words.length, 2)
  assert.equal(pair[1].words.length, 2)
})

test('resegmentSubtitlesList updates timeline bounds for standalone subtitles and applies clean punctuation', () => {
  const subs = [{
    id: 'sub_a',
    asset_id: '',
    source_start: 5,
    source_end: 9,
    timeline_start: 5,
    timeline_end: 9,
    track_index: 0,
    text: '今天天气温度有点低，这会儿温度是16度。',
    words: [],
    is_silence: false,
    deleted: false,
  }]
  let seq = 0
  const { subtitles, changed } = resegmentSubtitlesList(subs, 13, 'clean', {}, () => `sub_n_${++seq}`)
  assert.equal(changed, 1)
  assert.equal(subtitles.length, 2)
  assert.equal(subtitles[0].text, '今天天气温度有点低')
  assert.equal(subtitles[1].text, '这会儿温度是16度')
  assert.equal(subtitles[0].timeline_start, 5)
  assert.equal(subtitles[1].timeline_end, 9)
  assert.equal(subtitles[0].timeline_end, subtitles[1].timeline_start)
  assert.ok(subtitles[0].timeline_end > 5 && subtitles[0].timeline_end < 9)
  assert.ok(subtitles.every(s => visualWidth(s.text) <= 13))
})

test('resegmentSubtitlesList skips locked tracks', () => {
  const subs = [{
    id: 'sub_locked',
    asset_id: '',
    source_start: 0,
    source_end: 4,
    timeline_start: 0,
    timeline_end: 4,
    track_index: 1,
    text: '这是一条非常非常长的测试字幕用来验证锁轨保护机制。',
    words: [],
    is_silence: false,
    deleted: false,
  }]
  const { subtitles, changed } = resegmentSubtitlesList(subs, 10, 'clean', { T2: true }, () => 'x')
  assert.equal(changed, 0)
  assert.equal(subtitles.length, 1)
})
