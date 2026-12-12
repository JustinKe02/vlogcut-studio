import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { transformWithEsbuild } from 'vite'

const file = new URL('../src/utils/subtitleReview.ts', import.meta.url)
const { code } = await transformWithEsbuild(await readFile(file, 'utf8'), file.pathname, { loader: 'ts' })
const { reviewSubtitles } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
const cue = (start, end, text = '海边', track_index = 0) => ({ start, end, text, track_index })

test('同轨嵌套重叠标记双方，跨轨并排和边界相接不报错', () => {
  const subs = [cue(0, 6), cue(0, 6, '海边', 1), cue(1, 2), cue(4, 5), cue(6, 7)]
  const issues = reviewSubtitles(subs, 14, false)
  assert.deepEqual(issues.map(i => i.sub), [subs[0], subs[2], subs[3]])
  assert.ok(issues.every(i => i.notes.join() === '同轨重叠'))
})
test('按行、宽度和时长判断，空原文和缺译文分开提示', () => {
  const subs = [cue(0, 0.3, '海边散步'), cue(1, 7, '天'.repeat(15)), cue(7, 10, '  ')]
  const issues = reviewSubtitles(subs, 14, true)
  assert.ok(issues[0].notes.includes('停留不足 0.6 秒') && issues[0].notes.includes('原文阅读过快'))
  assert.ok(issues[1].notes.includes('原文单行过长'))
  assert.ok(issues[2].notes.includes('原文为空，导出会跳过'))
  assert.ok(issues.every(i => i.notes.includes('缺少译文')))
  assert.equal(reviewSubtitles([subs[1]], 20, false).length, 0)
})
test('主动选择译文检查，跨行英文按半宽计算，不修改字幕', () => {
  const sub = Object.freeze({ ...cue(0, 4), secondary_text: 'a'.repeat(28) + '\n' + 'b'.repeat(28) })
  assert.deepEqual(reviewSubtitles([sub], 14, true), [])
  const long = { ...sub, secondary_text: 'x'.repeat(29) }
  assert.deepEqual(reviewSubtitles([long], 14, false), [])
  assert.deepEqual(reviewSubtitles([long], 14, true)[0].notes, ['译文单行过长'])
})
