import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'

const module = await build({
  entryPoints: [fileURLToPath(new URL('../src/utils/lyrics.ts', import.meta.url))],
  format: 'esm', platform: 'browser', bundle: true, write: false,
})
const { parseLyrics, alignLyrics, addLyrics, keywordList, splitEmphasis, lyricError, lyricsForMusic } =
  await import('data:text/javascript;base64,' + Buffer.from(module.outputFiles[0].contents).toString('base64'))

test('LRC 支持元数据、重复时间、偏移、按时间排序及空行结束', () => {
  const rows = parseLyrics('\uFEFF[ti:海边]\r\n[offset:120]\n[00:04.02][00:01.700]沿海\n[00:02.4]\n[01:00]<01:00.02>回家')
  assert.deepEqual(rows.map(l => [l.text, l.start, l.end]), [
    ['沿海', 1.82, 2.52], ['沿海', 4.14, null], ['回家', 60.12, null],
  ])
  assert.throws(() => parseLyrics('[00:61.45]错'), /时间标签/)
  assert.throws(() => parseLyrics('[ar:示例]'), /没有找到/)
})

test('增强 LRC 重复句、全局偏移、裁切和变速后仍保留逐词节奏', () => {
  const rows = parseLyrics('[offset:100]\n[00:01.000][00:05.000]<00:01.00>出<00:01.85>发<00:02.5>')
  assert.deepEqual(rows.map(l=>[l.start,l.end,l.text]),[[1.1,2.6,'出发'],[5.1,6.6,'出发']])
  const music={source_start:1.5,source_end:6.5,duration:7,timeline_start:2,speed:2}
  const aligned = lyricsForMusic(rows,music)
  const cues=addLyrics({subtitles:[]},aligned,6,true).subtitles
  assert.deepEqual(cues.map(c=>c.words.map(w=>[w.word,w.start,w.end])),[
    [['出',2,2.225],['发',2.225,2.55]],
    [['出',3.8,4.225],['发',4.225,4.5]]])
  assert.equal(cues[0].style_override.animation,'karaoke')
  assert.throws(()=>parseLyrics('[00:02]<00:02.1>出<00:02.05>发'),/先后/)
})

test('按原声转写对齐跨句、复唱和逐词时间，保留手动点和未识别句', () => {
  const lyrics = parseLyrics('一起 看海！\n没有匹配\n[00:04]已打点\n一起看海')
  const speech = [
    { start: 0, end: 2, text: '一起', words: [{ word: '一起', start: 0.25, end: 1.15 }] },
    { start: 1.3, end: 2, text: '看海' },
    { start: 4.5, end: 6, text: '一起看海。' },
  ]
  const aligned = alignLyrics(lyrics, speech)
  assert.deepEqual(aligned.map(l => [l.start, l.end]), [[0.25, 2], [null, null], [4, null], [4.5, 6]])
  assert.match(lyricError(aligned, 10), /第 2 句/)
  assert.equal(lyrics[0].start, null)
  const separated = alignLyrics(parseLyrics('一起看海'), [{...speech[0]}, { ...speech[1], start: 8, end: 9 }])
  assert.equal(separated[0].start, null)
})

test('音乐循环重复逐词打点，最后一句截在片尾',()=>{
  const lines = parseLyrics('[00:00]<00:00>甲<00:00.3>乙<00:01.0>')
  const song = {source_start:0,source_end:1,duration:1,timeline_start:.5,speed:2,loop:true}
  const rows = lyricsForMusic(lines,song,1.85)
  const cues=addLyrics({subtitles:[]},rows,1.85,true).subtitles
  assert.deepEqual(cues.map(c=>[c.timeline_start,c.words[1].start,c.timeline_end]),
    [[.5,.65,1],[1,1.15,1.5],[1.5,1.65,1.85]])
  assert.throws(()=>lyricsForMusic(lines,song,1200),/1500/)
})

test('剪裁和变速的 BGM 只写入有效歌词区间', () => {
  const lines = parseLyrics('[00:00]跳过\n[00:01]沿海\n[00:05]日落\n[00:09]回家')
  const song = { source_start: 3, source_end: 8, duration: 10, timeline_start: 7, speed: 2 }
  assert.deepEqual(lyricsForMusic(lines, song).map(l => [l.text, l.start, l.end]), [['沿海', 7, 8], ['日落', 8, 9.5]])
})

test('一次写入未锁空轨，保留原字幕及视频，重点词按字面值处理', () => {
  const project = { clips: [{ id: 'src' }], subtitles: [{ id: 'old', track_index: 0 }], track_locks: { T2: true } }
  const rows = parseLyrics('[00:00]A+B 向海\n[00:03]落日')
  rows[0].terms = 'A+B，向海、A+B'
  const result = addLyrics(project, rows, 4.5, true)
  assert.equal(project.subtitles.length, 1)
  assert.equal(result.clips, project.clips)
  assert.equal(result.subtitles[0], project.subtitles[0])
  assert.equal(result.subtitles[1].track_index, 2)
  assert.equal(result.subtitles[2].timeline_end, 4.5)
  assert.equal(result.subtitles[2].style_override.animation, 'karaoke')
  assert.deepEqual(result.subtitles[1].style_override.highlight_terms, ['A+B', '向海'])
  assert.deepEqual(splitEmphasis('A+B 向海', keywordList(rows[0].terms)), ['', 'A+B', ' ', '向海', ''])
  assert.throws(() => addLyrics({ ...project, subtitles: Array.from({length: 6}, (_, i) => ({track_index: i})) },
                               rows, 8, true), /空闲字幕轨/)
  rows[0].end = 3.5
  assert.match(lyricError(rows, 8), /重叠/)
})
