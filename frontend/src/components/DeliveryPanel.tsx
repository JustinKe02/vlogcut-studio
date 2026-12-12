import { type DeliverySettings, FRAME_RATES, closestRate, defaultDelivery, videoFormat } from '../utils/exportSettings'

type Props = {
  value: DeliverySettings
  projectFps: number
  patch: (patch: Partial<DeliverySettings>) => void
  gpuLabel: string
  wide?: boolean
}

const sizes = { '480p':'480P', '720p':'720P', '1080p':'1080P', '2k':'2K · 1440P', '4k':'4K · 2160P', original:'原始尺寸 · 最高 4K' }
const codecs = {
  auto:'自动 · 按位深选择', h264:'H.264 · 兼容优先', hevc:'HEVC · H.265', av1:'AV1 · 软件编码',
  prores:'ProRes 422 HQ · MOV', dnxhr:'DNxHR · MXF',
}

export function DeliveryPanel({ value:s, projectFps, patch, gpuLabel, wide }: Props) {
  const fmt = s.export_format
  const video = videoFormat(fmt)
  const mezzanine = s.codec === 'prores' || s.codec === 'dnxhr'
  const audioRate = fmt !== 'gif' && fmt !== 'mxf'
  const videoCodec = s.codec === 'auto' ? (s.bit_depth === 10 ? 'HEVC' : 'H.264') : codecs[s.codec].split(' · ')[0]
  const audioCodec = fmt === 'flac' ? 'FLAC' : fmt === 'mp3' ? 'MP3' :
    fmt === 'wav' || s.audio_codec === 'pcm' ? 'PCM' : 'AAC'
  const preset = (resolution: DeliverySettings['resolution']) => patch({
    ...defaultDelivery, resolution, fps:closestRate(projectFps),
    quality:resolution === '720p' ? 'low' : resolution === '1080p' ? 'medium' : 'high',
  })
  return <>
    {video && <div className="vc-export-presets">
      <span>常用方案</span>
      <button onClick={() => preset('720p')}>预览 720P</button>
      <button onClick={() => preset('1080p')}>分享 1080P</button>
      <button onClick={() => preset('4k')}>留存 4K</button>
      <small>MP4 · 跟随工程帧率</small>
    </div>}
    {video && <div className="vc-export-options vc-delivery-basic">
        <label>分辨率
          <select aria-label="导出分辨率" value={s.resolution}
            onChange={e => patch({ resolution:e.target.value as DeliverySettings['resolution'] })}>
            {Object.entries(sizes).map(([k,v]) => <option key={k} value={k}>
              {wide && (k==='2k' || k==='4k') ? k.toUpperCase() : v}
            </option>)}
          </select>
        </label>
        <label>帧率
          <select aria-label="导出帧率" value={s.fps} onChange={e => patch({ fps:Number(e.target.value) as DeliverySettings['fps'] })}>
            {FRAME_RATES.filter(r => fmt !== 'mxf' || r <= 60).map(r => <option key={r} value={r}>{r} fps</option>)}
          </select>
        </label>
    </div>}
    {fmt === 'gif' ? <div className="vc-encoder-note">GIF 使用 15 fps，宽度最高 640 像素，不含声音。</div> :
    <details className="vc-export-advanced">
      <summary>高级设置
        <small>{video && `${videoCodec} · ${s.bit_depth}-bit　`}{audioCodec} · {s.audio_sample_rate / 1000} kHz</small>
      </summary>
      <div className="vc-export-options">
      {video && <>
        <label>视频编码
          <select aria-label="视频编码" value={s.codec} disabled={fmt === 'mxf'}
            onChange={e => patch({codec:e.target.value as DeliverySettings['codec']})}>
            {Object.entries(codecs).filter(([k]) => fmt === 'mxf' ? k === 'dnxhr' :
              k !== 'dnxhr' && (k !== 'av1' || fmt === 'mp4')).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label>色彩位深
          <select aria-label="色彩位深" value={s.bit_depth} disabled={s.codec === 'prores' || s.codec === 'h264'}
            onChange={e => patch({bit_depth:Number(e.target.value) as 8|10})}>
            <option value={8}>8-bit · Rec.709{s.codec === 'dnxhr' ? ' HQ' : ''}</option>
            <option value={10}>10-bit · Rec.709{s.codec === 'dnxhr' ? ' HQX' : ''}</option>
          </select>
        </label>
        {!mezzanine && <>
          <label>视频码率
            <select aria-label="视频码率" value={s.bitrate_mode === 'quality' ? s.quality : s.bitrate_mode}
              onChange={e => {
                const v = e.target.value
                patch(v === 'vbr' || v === 'cbr' ? {bitrate_mode:v} : {
                  quality:v as DeliverySettings['quality'], bitrate_mode:'quality', custom_crf:null,
                })
              }}>
              <option value="low">更低 · 小体积</option>
              <option value="medium">推荐 · 均衡</option>
              <option value="high">更高 · 高清晰度</option>
              <option value="vbr">自定义 · VBR 可变码率</option>
              {s.codec !== 'av1' && <option value="cbr">自定义 · CBR 恒定码率</option>}
            </select>
          </label>
          {s.bitrate_mode !== 'quality' ? <label>目标视频码率（kbps）
            <input type="number" aria-label="目标视频码率" min="100" max="250000" step="1" value={s.video_bitrate_kbps ?? ''}
              onChange={e => patch({video_bitrate_kbps:e.target.value === '' ? null : e.target.valueAsNumber})} />
          </label> : <div className="vc-encoder-note">
            {s.codec === 'av1' ? 'AV1 使用 CPU 编码，导出时间可能较长。' : '按画面复杂度自动分配码率，输出大小为预估值。'}
          </div>}
        </>}
      </>}
      {fmt === 'mxf' && <div className="vc-encoder-note">DNxHR 使用高码率帧内编码，音轨为 48 kHz 立体声 PCM。</div>}
      {audioRate && <>
        <label>音频质量
          <select aria-label="音频质量" disabled={fmt === 'flac' || fmt === 'wav'}
            value={fmt === 'flac' || fmt === 'wav' ? fmt : s.audio_codec === 'pcm' ? 'pcm' : s.audio_bitrate}
            onChange={e => patch(e.target.value === 'pcm' ? {audio_codec:'pcm'} :
              {audio_codec:'aac', audio_bitrate:e.target.value as DeliverySettings['audio_bitrate']})}>
            {fmt === 'flac' ? <option value="flac">FLAC 无损</option> :
              fmt === 'wav' ? <option value="wav">PCM 无损 · 16-bit</option> : <>
              {[128,192,256,320].map(rate => <option key={rate} value={rate+'k'}>{fmt === 'mp3' ? 'MP3' : 'AAC'} {rate} kbps</option>)}
              {fmt === 'mov' && <option value="pcm">PCM 无损 · 16-bit</option>}
            </>}
          </select>
        </label>
        <label>音频采样率
          <select aria-label="音频采样率" value={s.audio_sample_rate}
            onChange={e => patch({audio_sample_rate:Number(e.target.value) as 44100|48000})}>
            <option value={44100}>44100 Hz</option>
            <option value={48000}>48000 Hz</option>
          </select>
        </label>
      </>}
    </div>
    {video && !mezzanine && s.codec !== 'av1' && <label className="vc-export-switch">
      <input type="checkbox" checked={s.use_hw_accel} onChange={e => patch({use_hw_accel:e.target.checked})} />
      优先使用 NVENC 硬件编码 <small>{gpuLabel}</small>
    </label>}
    {(fmt === 'mp4' || fmt === 'mov' || fmt === 'm4a') && <label className="vc-export-switch">
      <input type="checkbox" checked={s.fast_start} onChange={e => patch({fast_start:e.target.checked})} />
      网络播放优化 <small>优先写入播放索引</small>
    </label>}
    </details>}
  </>
}
