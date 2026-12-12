import type { VoiceFxPreset } from '../types'

export interface VoiceFxMeta {
  id: VoiceFxPreset
  label: string
  desc: string
  pitchRatio: number
}

export const VOICE_FX_CATALOG: VoiceFxMeta[] = [
  { id: 'none', label: '原声', desc: '关闭变声', pitchRatio: 1.0 },
  { id: 'uncle', label: '大叔', desc: '低沉浑厚 (-4.5半音)', pitchRatio: 0.77 },
  { id: 'loli', label: '萝莉', desc: '清脆甜美 (+5.3半音)', pitchRatio: 1.36 },
  { id: 'chipmunk', label: '花栗鼠', desc: '卡通搞怪 (+8.7半音)', pitchRatio: 1.65 },
  { id: 'robot', label: '机器人', desc: '金属梳状共振', pitchRatio: 1.0 },
  { id: 'echo_valley', label: '山谷回声', desc: '立体声长尾回响', pitchRatio: 1.0 },
  { id: 'radio', label: '复古电台', desc: '广播带通微饱和', pitchRatio: 1.0 },
  { id: 'telephone', label: '电话听筒', desc: '窄带听筒通话感', pitchRatio: 1.0 },
  { id: 'megaphone', label: '扩音喇叭', desc: '中频穿透广播', pitchRatio: 1.0 },
  { id: 'vinyl', label: '黑胶质感', desc: '温暖中低频滚降', pitchRatio: 1.0 },
]

/**
 * 100% Pure Web Audio real-time Voice Changer & Audio FX processor:
 * - Zero-latency Biquad EQ + Feedback Delay for robot / echo_valley / radio / telephone / megaphone / vinyl
 * - Dual-tap Hann-windowed overlap-add ring-buffer pitch shifter for uncle / loli / chipmunk at exact 1.0x sync!
 */
export class VoiceFxProcessor {
  public readonly input: GainNode
  public readonly output: GainNode

  private fxHp: BiquadFilterNode
  private fxLp: BiquadFilterNode
  private fxPeak: BiquadFilterNode
  private deessShelf: BiquadFilterNode
  private dryGain: GainNode
  private delayNode: DelayNode
  private fbGain: GainNode
  private wetGain: GainNode
  private pitchDry: GainNode
  private pitchWet: GainNode
  private pitchNode: ScriptProcessorNode | null = null
  private currentPreset: VoiceFxPreset = 'none'
  private pitchRatio = 1.0
  private resetPitch = false

  constructor(ctx: AudioContext) {
    this.input = ctx.createGain()
    this.output = ctx.createGain()
    // Live estimate only. Matched A/B and exports run FFmpeg's dynamic deesser.
    this.deessShelf = ctx.createBiquadFilter()
    this.deessShelf.type = 'highshelf'
    this.deessShelf.frequency.value = 5600
    this.input.connect(this.deessShelf)

    this.fxHp = ctx.createBiquadFilter()
    this.fxHp.type = 'highpass'
    this.fxHp.frequency.value = 20

    this.fxLp = ctx.createBiquadFilter()
    this.fxLp.type = 'lowpass'
    this.fxLp.frequency.value = 20000

    this.fxPeak = ctx.createBiquadFilter()
    this.fxPeak.type = 'peaking'
    this.fxPeak.frequency.value = 1000
    this.fxPeak.Q.value = 1.2
    this.fxPeak.gain.value = 0

    this.pitchDry = ctx.createGain()
    this.pitchDry.gain.value = 1
    this.pitchWet = ctx.createGain()
    this.pitchWet.gain.value = 0

    this.dryGain = ctx.createGain()
    this.dryGain.gain.value = 1
    this.delayNode = ctx.createDelay(1.0)
    this.delayNode.delayTime.value = 0.02
    this.fbGain = ctx.createGain()
    this.fbGain.gain.value = 0
    this.wetGain = ctx.createGain()
    this.wetGain.gain.value = 0

    // Pitch-shifter stage (parallel dry/wet crossfade so normal playback is 100% untouched)
    this.deessShelf.connect(this.pitchDry)
    this.pitchDry.connect(this.fxHp)

    try {
      const bufLen = 1024
      const ringSize = 8192
      const winSize = 2048
      const ringL = new Float32Array(ringSize)
      const ringR = new Float32Array(ringSize)
      let writeIdx = 0
      let phaseA = 0
      let phaseB = 0.5
      const sp = ctx.createScriptProcessor(bufLen, 2, 2)
      sp.onaudioprocess = (ev) => {
        const inL = ev.inputBuffer.getChannelData(0)
        const inR = ev.inputBuffer.numberOfChannels > 1 ? ev.inputBuffer.getChannelData(1) : inL
        const outL = ev.outputBuffer.getChannelData(0)
        const outR = ev.outputBuffer.numberOfChannels > 1 ? ev.outputBuffer.getChannelData(1) : outL
        const ratio = this.pitchRatio
        if (this.resetPitch) {
          ringL.fill(0)
          ringR.fill(0)
          writeIdx = phaseA = 0
          phaseB = 0.5
          this.resetPitch = false
        }
        if (Math.abs(ratio - 1.0) < 0.01) {
          outL.set(inL)
          if (outR !== outL) outR.set(inR)
          return
        }
        const phaseInc = (1.0 - ratio) / winSize
        const mask = ringSize - 1
        for (let i = 0; i < inL.length; i++) {
          ringL[writeIdx] = inL[i]
          ringR[writeIdx] = inR[i]

          const readFromPhase = (ph: number, ring: Float32Array) => {
            const delay = ph * winSize + 32
            let pos = writeIdx - delay
            if (pos < 0) pos += ringSize
            const i0 = Math.floor(pos) & mask
            const i1 = (i0 + 1) & mask
            const frac = pos - Math.floor(pos)
            const w = 0.5 * (1.0 - Math.cos(2.0 * Math.PI * ph))
            return (ring[i0] * (1 - frac) + ring[i1] * frac) * w
          }

          outL[i] = readFromPhase(phaseA, ringL) + readFromPhase(phaseB, ringL)
          if (outR !== outL) {
            outR[i] = readFromPhase(phaseA, ringR) + readFromPhase(phaseB, ringR)
          }

          writeIdx = (writeIdx + 1) & mask
          phaseA += phaseInc
          phaseB += phaseInc
          if (phaseA >= 1) phaseA -= 1
          else if (phaseA < 0) phaseA += 1
          if (phaseB >= 1) phaseB -= 1
          else if (phaseB < 0) phaseB += 1
        }
      }
      this.pitchNode = sp
      this.deessShelf.connect(sp)
      sp.connect(this.pitchWet)
      this.pitchWet.connect(this.fxHp)
    } catch {
      // Fallback safely if ScriptProcessor unavailable
      this.pitchNode = null
    }

    // EQ -> Dry + Feedback Delay Wet -> Output
    this.fxHp.connect(this.fxLp)
    this.fxLp.connect(this.fxPeak)

    this.fxPeak.connect(this.dryGain)
    this.dryGain.connect(this.output)

    this.fxPeak.connect(this.delayNode)
    this.delayNode.connect(this.fbGain)
    this.fbGain.connect(this.delayNode)
    this.delayNode.connect(this.wetGain)
    this.wetGain.connect(this.output)
  }

  applyPreset(preset: VoiceFxPreset | undefined, bypassed = false, semitones = 0, deess = 0) {
    const p: VoiceFxPreset = bypassed || !preset ? 'none' : preset
    const shelf = bypassed ? 0 : -9 * Math.max(0, Math.min(1, deess))
    if (this.deessShelf.gain.value !== shelf) this.deessShelf.gain.value = shelf
    const meta = VOICE_FX_CATALOG.find((x) => x.id === p)
    const ratio = bypassed ? 1 : (meta?.pitchRatio ?? 1) * 2 ** (Math.max(-12, Math.min(12, semitones)) / 12)
    if (p === this.currentPreset && ratio === this.pitchRatio) return
    this.currentPreset = p
    this.resetPitch = this.pitchRatio === 1 && ratio !== 1
    this.pitchRatio = ratio
    const usePitch = Boolean(this.pitchNode && Math.abs(this.pitchRatio - 1.0) > 0.01)
    this.pitchDry.gain.value = usePitch ? 0 : 1
    this.pitchWet.gain.value = usePitch ? 1 : 0

    // Defaults (clean transparent bypass)
    let hp = 20
    let lp = 20000
    let pkFreq = 1000
    let pkGain = 0
    let pkQ = 1.2
    let delaySec = 0.02
    let fb = 0
    let wet = 0
    let dry = 1

    switch (p) {
      case 'uncle':
        hp = 45
        lp = 5200
        pkFreq = 140
        pkGain = 4.5
        break
      case 'loli':
        hp = 180
        lp = 16000
        pkFreq = 3200
        pkGain = 3.5
        break
      case 'chipmunk':
        hp = 240
        lp = 18000
        pkFreq = 3600
        pkGain = 2.5
        break
      case 'robot':
        hp = 220
        lp = 3800
        pkFreq = 1400
        pkGain = 4.0
        delaySec = 0.014
        fb = 0.58
        wet = 0.65
        dry = 0.72
        break
      case 'echo_valley':
        delaySec = 0.26
        fb = 0.44
        wet = 0.45
        dry = 0.85
        break
      case 'radio':
        hp = 320
        lp = 3400
        pkFreq = 1800
        pkGain = 5.0
        break
      case 'telephone':
        hp = 420
        lp = 2700
        pkFreq = 1500
        pkGain = 4.5
        break
      case 'megaphone':
        hp = 500
        lp = 3200
        pkFreq = 1800
        pkGain = 7.0
        pkQ = 1.4
        break
      case 'vinyl':
        hp = 90
        lp = 5500
        pkFreq = 280
        pkGain = 3.0
        pkQ = 1.0
        break
      default:
        break
    }

    this.fxHp.frequency.value = hp
    this.fxLp.frequency.value = lp
    this.fxPeak.frequency.value = pkFreq
    this.fxPeak.gain.value = pkGain
    this.fxPeak.Q.value = pkQ
    this.delayNode.delayTime.value = delaySec
    this.fbGain.gain.value = fb
    this.wetGain.gain.value = wet
    this.dryGain.gain.value = dry
  }

  dispose() {
    try {
      this.pitchNode?.disconnect()
      this.deessShelf.disconnect()
      this.input.disconnect()
      this.output.disconnect()
    } catch {
      // ignore
    }
  }
}
