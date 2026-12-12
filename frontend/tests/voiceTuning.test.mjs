import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

async function load(file) {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL(file, import.meta.url))],
    format: 'esm', platform: 'browser', bundle: true, write: false,
  })
  return import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
}
const { voicePatch, tuningFromAudio, parseVoicePreset } = await load('../src/utils/voiceTuning.ts')
const { VoiceFxProcessor } = await load('../src/utils/voiceFxAudio.ts')

test('五项声音参数可往返草稿和本机预设，调半音不改变降噪与音量', () => {
  const settings = { wind: 20, enhance: 71, noise: 40, deess: 33, pitch: -5 }
  const stored = parseVoicePreset(JSON.stringify(settings))
  assert.deepEqual(stored, settings)
  const audio = voicePatch(stored)
  assert.equal(audio.deess_strength, .33)
  assert.equal(audio.pitch_semitones, -5)
  assert.deepEqual(tuningFromAudio(audio), settings)
  assert.deepEqual(voicePatch({ pitch: 2 }), { pitch_semitones: 2 })
  assert.deepEqual(voicePatch({ deess: 0 }), { deess_strength: 0 })
})

test('旧版个人参数兼容，拒绝损坏、超限、非整数音高和额外字段', () => {
  const old = { wind: 0, enhance: 60, noise: 20, name: '我的声音' }
  assert.deepEqual(parseVoicePreset(JSON.stringify(old)), {
    wind: 0, enhance: 60, noise: 20, pitch: 0, deess: 0,
  })
  assert.equal(parseVoicePreset('{'), null)
  for (const extra of [{ pitch: -13 }, { pitch: 12.5 }, { pitch: '5' }, { deess: 105 }, { deess: null }])
    assert.equal(parseVoicePreset(JSON.stringify({ ...old, ...extra })), null)
})

test('同一变声预设内调音高和齿音即时生效，原声试听可旁路', () => {
  const node = () => ({
    connect() {}, disconnect() {}, frequency: {}, Q: {}, gain: { value: 0 }, delayTime: {},
  })
  const fx = new VoiceFxProcessor({
    createGain: node, createBiquadFilter: node, createDelay: node, createScriptProcessor: node,
  })
  fx.applyPreset('none', false, -12, 0.5)
  assert.equal(fx.pitchRatio, 0.5)
  assert.equal(fx.deessShelf.gain.value, -4.5)
  fx.applyPreset('none', false, -12, 1)
  assert.equal(fx.deessShelf.gain.value, -9)
  fx.applyPreset('uncle', false, 12, 1)
  assert.equal(fx.pitchRatio, .77 * 2)
  fx.applyPreset('uncle', true, 12, 1)
  assert.equal(fx.pitchRatio, 1)
  assert.equal(fx.pitchWet.gain.value, 0)
  assert.equal(fx.deessShelf.gain.value, 0)
  fx.dispose()
})
