import type { ProjectState, MusicItem, SfxItem, BgmClip, TextOverlay } from '../types'
import { clipDuration } from './timeline'

export type Theme = '日常' | '旅行' | '动感'
export interface PersonalTemplate {
  name: string
  theme: Theme
  intro: string
  outro: string
  accent: string
  musicId: string
  level: number
}
export const starter: PersonalTemplate = {
  name: '我的旅行日记', theme: '旅行', intro: '{标题}', outro: '下次见 · {地点}',
  accent: '#FFF4C6', musicId: '', level: 0.26,
}

export function rankSongs(list: MusicItem[], theme: Theme, duration: number) {
  const target = { 日常: 82, 旅行: 106, 动感: 134 }[theme]
  const score = (s: MusicItem) => (s.bpm ? Math.abs(s.bpm - target) : 38) +
    Math.min(20, Math.abs(s.duration - duration) / Math.max(1, duration) * 10) +
    (s.duration < duration ? 8 : 0)
  return [...list].sort((a, b) => score(a) - score(b))
}

export function suggestSounds(p: ProjectState) {
  const results: { at: number; id: string; reason: string }[] = []
  const clips = p.clips.filter(c => c.track === 'V1' && !c.disabled).sort((a,b) => a.timeline_start - b.timeline_start)
  const photos = new Set(p.assets.filter(a => a.media_type === 'image').map(a => a.id))
  for (const [i, c] of clips.entries()) {
    if (photos.has(c.asset_id)) results.push({ at: c.timeline_start, id: 'shutter', reason: '照片入场' })
    else if (i && c.transition_in?.type && c.transition_in.type !== 'none')
      results.push({ at: c.timeline_start, id: 'sweep', reason: '转场' })
    else if (i && clipDuration(c) < 1.25) results.push({ at: c.timeline_start, id: 'whoosh', reason: '快速切镜' })
  }
  for (const m of p.markers || []) results.push({ at: m.time, id: 'ding', reason: m.label || '标记点' })
  for (const o of p.text_overlays || []) results.push({ at: o.timeline_start, id: 'pop', reason: '标题出现' })
  return results.sort((a,b) => a.at - b.at)
    .filter((r,i,all) => !i || r.at - all[i-1].at > 0.45)
}

export function soundClip(source: MusicItem | SfxItem, at: number, length: number, track: number, volume: number): BgmClip {
  const music = 'bpm' in source
  return {
    id: 'pack_' + crypto.randomUUID(), kind: music ? 'bgm' : 'sfx',
    file_path: source.file_path, name: source.name, audio_url: source.audio_url,
    duration: source.duration, timeline_start: at, track_index: track,
    source_start: 0, source_end: Math.min(length, source.duration), volume,
    loop: music && source.duration < length, ducking_enabled: music, ducking_volume: volume * 0.3,
    fade_in: music ? 0.45 : 0, fade_out: music ? 1.2 : 0.05,
  }
}

export function packageTitles(t: PersonalTemplate, length: number, portrait: boolean,
  fields: Record<string, string>): TextOverlay[] {
  const fill = (text: string) => text.replace(/\{(标题|日期|地点)\}/g, (_, key) => fields[key] || '')
    .replace(/^[ ·]+|[ ·]+$/g, '')
  const result: TextOverlay[] = []
  const add = (text: string, subtext: string, start: number, duration: number, badge = false) => {
    if (!text || duration < 0.3) return
    result.push({
      id: 'pack_' + crypto.randomUUID(), text, subtext, timeline_start: start, duration,
      style: badge ? 'location_badge' : 'chapter_title',
      pos_x: 0.06, pos_y: badge && portrait ? 0.15 : 0.08,
      font_size: badge ? (portrait ? 24 : 34) : (portrait ? 36 : 54), color: t.accent,
      font_preset: t.theme === '日常' ? 'minimal' : 'default', bg_color: 'rgba(0,0,0,0.50)',
      animation: { in_type: t.theme === '动感' ? 'slide_left' : 'fade', out_type: 'fade',
        in_duration: 0.25, out_duration: 0.22 },
    })
  }
  add(fill(t.intro), fill('{日期} · {地点}'), 0, length < 4 ? Math.min(length, 1.8) : Math.min(length - 1.9, 2.6))
  if (length >= 7) add(fields['地点'], fields['日期'], 2.9, Math.min(3, length - 4.9), true)
  if (length >= 4) add(fill(t.outro), '', length - 1.8, 1.8)
  return result
}
