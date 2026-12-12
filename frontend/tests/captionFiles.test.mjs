import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'

const code = await build({
  entryPoints:[fileURLToPath(new URL('../src/utils/captionFiles.ts',import.meta.url))],
  format:'esm',platform:'browser',bundle:true,write:false,
})
const {parseCaptions,readCaptionFile}=await import('data:text/javascript;base64,'+
  Buffer.from(code.outputFiles[0].contents).toString('base64'))

test('WebVTT 跳过注释和区域声明，清理样式，保留转义符与时间排序',()=>{
  const parsed=parseCaptions('\uFEFFWEBVTT - test\n\nNOTE a\n00:00.000 --> 00:01.000\n忽略\n\nSTYLE\n::cue {color:lime}\n\nREGION\nid:a\n\nend\n00:03.05 --> 00:05.000 align:start\n<v Anna><b>甲 &amp; 乙</b>\n&lt;b&gt;\n\n00:00:01.020 --> 00:02.03\n<c.lime>开始</c>\nStart\n\n00:06.000 --> 00:05.999\n逆序',2)
  assert.equal(parsed.format,'WebVTT')
  assert.equal(parsed.invalid,1)
  assert.deepEqual(parsed.cues.map(c=>[c.track_index,c.text,c.secondary_text,c.timeline_start,c.timeline_end]),
    [[2,'开始','Start',1.02,2.03],[2,'甲 & 乙','<b>',3.05,5]])
})
test('SRT 保留多行原文，拒绝过短字幕，接受不同本地编码',async()=>{
  const text='1\r\n00:00:01,100 --> 00:00:01,160\r\n路过\r\n北京\r\n\r\n2\r\n00:00:02,000 --> 00:00:02,059\r\n瞬间'
  const utf16=await readCaptionFile(new Blob([Buffer.from('\ufeff'+text,'utf16le')]))
  const parsed=parseCaptions(utf16,0,false)
  assert.deepEqual([parsed.format,parsed.invalid,parsed.cues[0].text,parsed.cues[0].secondary_text],['SRT',1,'路过\n北京',''])
  assert.equal(await readCaptionFile(new Blob([Uint8Array.from([0xd6,0xd0,0xce,0xc4])])),'中文')
  await assert.rejects(readCaptionFile({size:8*1024*1024+1}),/8 MB/)
})
