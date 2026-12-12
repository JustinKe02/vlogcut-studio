import React from 'react'
import { RotateCcw, Sliders, Volume2, VolumeX, X } from 'lucide-react'
import { useEditorStore } from '../store/editorStore'
import { getAudioTrackCount } from '../utils/timeline'

function formatDb(vol: number): string {
  if (vol <= 0.005) return '-∞ dB'
  const db = 20 * Math.log10(vol)
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`
}

export const AudioMixerDrawer: React.FC = () => {
  const audioMixerOpen = useEditorStore((s) => s.audioMixerOpen)
  const setAudioMixerOpen = useEditorStore((s) => s.setAudioMixerOpen)
  const project = useEditorStore((s) => s.project)
  const trackMuted = useEditorStore((s) => s.trackMuted)
  const trackHidden = useEditorStore((s) => s.trackHidden)
  const trackSolo = useEditorStore((s) => s.trackSolo)
  const toggleTrackMute = useEditorStore((s) => s.toggleTrackMute)
  const toggleTrackSolo = useEditorStore((s) => s.toggleTrackSolo)
  const setTrackVolume = useEditorStore((s) => s.setTrackVolume)
  const setTrackPan = useEditorStore((s) => s.setTrackPan)
  const setMasterVolume = useEditorStore((s) => s.setMasterVolume)
  const pushUndoSnapshot = useEditorStore((s) => s.pushUndoSnapshot)

  if (!audioMixerOpen || !project) return null

  const audioTrackCount = getAudioTrackCount(project)
  const channels: Array<{ key: string; label: string; sub: string; accent: string }> = [
    { key: 'V1_AUDIO', label: 'V1 原声', sub: '主轨音频', accent: 'text-[#00D4DA]' },
  ]
  for (let i = 0; i < audioTrackCount; i++) {
    const k = `A${i + 1}`
    const bgmCnt = (project.bgm_clips || []).filter((b) => (b.track_index ?? 0) === i).length
    const voCnt = (project.voiceover_clips || []).filter((v) => (v.track_index ?? 1) === i).length
    channels.push({
      key: k,
      label: k,
      sub: voCnt > 0 && bgmCnt === 0 ? `旁白 (${voCnt})` : bgmCnt > 0 ? `音频 (${bgmCnt + voCnt})` : '空闲轨',
      accent: voCnt > 0 ? 'text-amber-300' : 'text-emerald-300',
    })
  }

  const masterVol = project.master_volume ?? 1.0

  return (
    <div className="fixed bottom-4 right-4 z-50 w-[min(92vw,680px)] bg-[#14161B]/98 border border-[#2C303B] rounded-xl shadow-2xl backdrop-blur-md overflow-hidden select-none">
      <div className="h-9 px-3.5 border-b border-[#242730] bg-[#191B22] flex items-center justify-between">
        <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
          <Sliders className="w-3.5 h-3.5 text-[#00D4DA]" />
          <span>多轨专业调音台 (Audio Mixer)</span>
          <span className="text-[10px] font-normal text-zinc-400">
            实时 Web Audio 预览 & FFmpeg 导出 1:1 生效
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => {
              pushUndoSnapshot()
              setMasterVolume(1.0, true)
              for (const ch of channels) {
                setTrackVolume(ch.key, 1.0, true)
                setTrackPan(ch.key, 0.0, true)
              }
            }}
            className="flex items-center gap-1 px-2 py-0.5 rounded bg-[#22252F] hover:bg-[#2C303D] text-[10px] text-zinc-300"
            title="将所有轨道音量复位到 0 dB、声像居中"
          >
            <RotateCcw className="w-3 h-3" />
            <span>全部归零</span>
          </button>
          <button
            onClick={() => setAudioMixerOpen(false)}
            className="p-1 rounded hover:bg-[#262A35] text-zinc-400 hover:text-white"
            title="关闭调音台 (Esc)"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="p-3 overflow-x-auto">
        <div className="flex items-stretch gap-2.5 min-w-max">
          {channels.map((ch) => {
            const vol = project.track_volumes?.[ch.key] ?? 1.0
            const pan = project.track_pans?.[ch.key] ?? 0.0
            const isMuted = Boolean(trackMuted[ch.key]) || Boolean(trackHidden[ch.key])
            const isSolo = Boolean(trackSolo[ch.key])
            return (
              <div
                key={ch.key}
                className="w-[104px] bg-[#1A1D24] border border-[#272B35] rounded-lg p-2 flex flex-col items-center gap-2"
              >
                <div className="text-center leading-tight w-full">
                  <div className={`text-[11px] font-semibold truncate ${ch.accent}`}>{ch.label}</div>
                  <div className="text-[9px] text-zinc-500 truncate">{ch.sub}</div>
                </div>

                {/* Mute / Solo */}
                <div className="flex items-center gap-1 w-full justify-center">
                  <button
                    onClick={() => toggleTrackMute(ch.key)}
                    className={`flex-1 py-0.5 rounded text-[10px] font-bold border transition ${
                      isMuted
                        ? 'bg-red-500/25 border-red-500/60 text-red-300'
                        : 'bg-[#121419] border-[#2C303B] text-zinc-400 hover:text-white'
                    }`}
                    title="静音轨道 (M)"
                  >
                    M
                  </button>
                  <button
                    onClick={() => toggleTrackSolo(ch.key)}
                    className={`flex-1 py-0.5 rounded text-[10px] font-bold border transition ${
                      isSolo
                        ? 'bg-amber-500/25 border-amber-400/70 text-amber-300'
                        : 'bg-[#121419] border-[#2C303B] text-zinc-400 hover:text-white'
                    }`}
                    title="独奏轨道 (S)"
                  >
                    S
                  </button>
                </div>

                {/* Pan */}
                <div className="w-full space-y-0.5">
                  <div className="flex justify-between text-[9px] text-zinc-500 font-mono">
                    <span>L</span>
                    <span className="text-zinc-300">
                      {Math.abs(pan) < 0.03 ? 'C' : pan < 0 ? `L${Math.round(-pan * 100)}` : `R${Math.round(pan * 100)}`}
                    </span>
                    <span>R</span>
                  </div>
                  <input
                    type="range"
                    min={-1}
                    max={1}
                    step={0.05}
                    value={pan}
                    onMouseDown={() => pushUndoSnapshot()}
                    onDoubleClick={() => setTrackPan(ch.key, 0)}
                    onChange={(e) => setTrackPan(ch.key, parseFloat(e.target.value), true)}
                    className="w-full h-1 accent-[#00D4DA] cursor-pointer"
                    title="立体声声像平衡（双击居中）"
                  />
                </div>

                {/* Gain Fader (0%..200%) */}
                <div className="w-full space-y-1">
                  <div className="flex items-center justify-between text-[10px] font-mono">
                    <span className="text-zinc-400">{Math.round(vol * 100)}%</span>
                    <span className={vol > 1.05 ? 'text-amber-300' : 'text-zinc-400'}>{formatDb(vol)}</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={2}
                    step={0.02}
                    value={vol}
                    onMouseDown={() => pushUndoSnapshot()}
                    onDoubleClick={() => setTrackVolume(ch.key, 1.0)}
                    onChange={(e) => setTrackVolume(ch.key, parseFloat(e.target.value), true)}
                    className="w-full h-1.5 accent-[#00D4DA] cursor-pointer"
                    title="轨道推子音量 0%~200%（双击复位 100%）"
                  />
                </div>
              </div>
            )
          })}

          {/* Master Bus Channel */}
          <div className="w-[122px] bg-[#161B22] border border-[#00D4DA]/45 rounded-lg p-2 flex flex-col items-center gap-2">
            <div className="text-center leading-tight w-full">
              <div className="text-[11px] font-bold text-[#00D4DA] flex items-center justify-center gap-1">
                {masterVol <= 0.01 ? <VolumeX className="w-3 h-3 text-red-400" /> : <Volume2 className="w-3 h-3" />}
                <span>MASTER</span>
              </div>
              <div className="text-[9px] text-zinc-400">总控母线</div>
            </div>

            <button
              onClick={() => setMasterVolume(masterVol <= 0.01 ? 1.0 : 0.0)}
              className={`w-full py-0.5 rounded text-[10px] font-semibold border transition ${
                masterVol <= 0.01
                  ? 'bg-red-500/25 border-red-500/60 text-red-300'
                  : 'bg-[#121419] border-[#2C303B] text-zinc-300 hover:text-white'
              }`}
            >
              {masterVol <= 0.01 ? '已总静音' : '总静音'}
            </button>

            <div className="w-full pt-3 space-y-1">
              <div className="flex items-center justify-between text-[10px] font-mono">
                <span className="text-[#00D4DA] font-semibold">{Math.round(masterVol * 100)}%</span>
                <span className={masterVol > 1.05 ? 'text-amber-300' : 'text-zinc-300'}>{formatDb(masterVol)}</span>
              </div>
              <input
                type="range"
                min={0}
                max={2}
                step={0.02}
                value={masterVol}
                onMouseDown={() => pushUndoSnapshot()}
                onDoubleClick={() => setMasterVolume(1.0)}
                onChange={(e) => setMasterVolume(parseFloat(e.target.value), true)}
                className="w-full h-2 accent-[#00D4DA] cursor-pointer"
                title="总控母线音量 0%~200%（双击复位 100%）"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
