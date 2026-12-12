import type {
  AdjustmentClip, BgmClip, EffectClip, ProjectState, StickerClip, SubtitleSegment,
  TextOverlay, TimelineClip, VoiceoverClip,
} from '../types'
import {
  audioDuration, clipDuration, clipHasSpeedCurve, computeSnapTime, evaluateAudioVolume,
  evaluateClipTransform, evaluateSpeedCurveAt, frameTime, getTimelineDuration, mapSubtitlesToTimeline,
  sourceOffsetToTimelineOffset, timelineOffsetToSourceInfo,
} from './timeline'
import { sliceRegion } from './effectRegions'
import { sliceMotion } from './motion'
import { timelineBeats } from './musicTiming'
import { evaluateMaskAtLocalTime } from './maskKeyframes'

export const kinds = ['clip', 'bgm', 'vo', 'sub', 'ov', 'adj', 'fx', 'stk'] as const
export type ItemKind = typeof kinds[number]
const names = {
  clip: 'Clip', bgm: 'Bgm', vo: 'Voiceover', sub: 'Subtitle', ov: 'Overlay',
  adj: 'Adjustment', fx: 'Effect', stk: 'Sticker',
} as const
type Name = typeof names[ItemKind]
export type SelectionState = Record<`selected${Name}Id`, string | null> & Record<`selected${Name}Ids`, string[]>
export type ItemRef = { kind: ItemKind; id: string }
export type ItemRange = ItemRef & { track: string; start: number; end: number }
export type Locks = Record<string, boolean>
type Timed = TextOverlay | AdjustmentClip | EffectClip | StickerClip
const uid = (kind: string) => kind + '_' + Math.random().toString(36).slice(2, 12)
const key = (ref: ItemRef) => ref.kind + ':' + ref.id
const epsilon = 0.00011

export function selectionRefs(state: SelectionState): ItemRef[] {
  return kinds.flatMap(kind => {
    const ids = new Set(state[`selected${names[kind]}Ids`])
    const primary = state[`selected${names[kind]}Id`]
    if (primary) ids.add(primary)
    return Array.from(ids, id => ({ kind, id }))
  })
}

export function selectionState(refs: ItemRef[]): SelectionState {
  const result = {} as SelectionState
  for (const kind of kinds) {
    const name = names[kind]
    result[`selected${name}Ids`] = [...new Set(refs.filter(r => r.kind === kind).map(r => r.id))]
    result[`selected${name}Id`] = refs[0]?.kind === kind ? refs[0].id : null
  }
  return result
}

export function timelineRanges(p: ProjectState): ItemRange[] {
  const out: ItemRange[] = []
  function add(kind: ItemKind, item: { id: string; timeline_start: number; disabled?: boolean }, track: string, dur: number) {
    if (!item.disabled && dur > 0) out.push({ kind, id: item.id, track, start: item.timeline_start, end: item.timeline_start + dur })
  }
  for (const c of p.clips) add('clip', c, c.track, clipDuration(c))
  for (const b of p.bgm_clips) add('bgm', b, 'A' + ((b.track_index ?? 0) + 1), audioDuration(b))
  for (const v of p.voiceover_clips ?? []) add('vo', v, 'A' + ((v.track_index ?? 1) + 1), audioDuration(v))
  for (const s of mapSubtitlesToTimeline(p)) out.push({ kind: 'sub', id: s.id, track: 'T' + (s.track_index + 1), start: s.start, end: s.end })
  for (const o of p.text_overlays ?? []) add('ov', o, 'OV', o.duration)
  for (const a of p.adjustment_clips ?? []) add('adj', a, 'ADJ', a.duration)
  for (const f of p.effect_clips ?? []) add('fx', f, 'FX', f.duration)
  for (const s of p.sticker_clips ?? []) add('stk', s, 'STK', s.duration)
  return out
}

export function selectedRanges(project: ProjectState, state: SelectionState) {
  const selected = new Set(selectionRefs(state).map(key))
  return timelineRanges(project).filter(item => selected.has(key(item)))
}

// Groups belong to one sequence. A type prefix prevents e.g. imported captions
// and clips with the same id from becoming linked accidentally.
export function matchingGroups(p: ProjectState, refs: ItemRef[]) {
  if (!p.timeline_groups?.length || !refs.length) return []
  const ids = new Set(refs.map(key))
  return p.timeline_groups.filter(g => g.members.some(r => ids.has(key(r))))
}

export function expandGroups(p: ProjectState, refs: ItemRef[], locks: Locks) {
  const groups = matchingGroups(p, refs)
  if (!groups.length) return refs
  const editable = new Set(timelineRanges(p).filter(r => !locks[r.track]).map(key))
  const selected = new Map(refs.map(r => [key(r), r]))
  for (const group of groups) {
    if (group.members.every(r => editable.has(key(r)))) {
      for (const r of group.members) if (!selected.has(key(r))) selected.set(key(r), r)
    } else {
      for (const r of group.members) selected.delete(key(r))
    }
  }
  return [...selected.values()]
}

export function cleanGroups(p: ProjectState) {
  if (!p.timeline_groups?.length) return
  const available = new Set<string>()
  const collect = (kind: ItemKind, items?: { id: string }[]) => {
    for (const item of items ?? []) available.add(kind + ':' + item.id)
  }
  collect('clip', p.clips)
  collect('bgm', p.bgm_clips)
  collect('vo', p.voiceover_clips)
  collect('sub', p.subtitles.filter(s => !s.deleted))
  collect('adj', p.adjustment_clips)
  collect('ov', p.text_overlays)
  collect('fx', p.effect_clips)
  collect('stk', p.sticker_clips)
  p.timeline_groups = p.timeline_groups.flatMap(g => {
    const members = g.members.filter(r => available.delete(key(r)))
    return members.length > 1 ? [{ ...g, members }] : []
  })
}

export function regroup(p: ProjectState, refs: ItemRef[], dissolve: boolean) {
  const old = new Set(matchingGroups(p, refs))
  p.timeline_groups = (p.timeline_groups ?? []).filter(g => !old.has(g))
  if (!dissolve) p.timeline_groups.push({
    id: uid('group'), members: refs.map(({ kind, id }) => ({ kind, id })),
  })
  return p
}

export function snapCandidates(project: ProjectState, playhead: number, exclude: ItemRef[] = []) {
  const skip = new Set(exclude.map(key))
  const points = new Set<number>([0, playhead, ...(project.markers ?? []).map(m => m.time)])
  for (const item of timelineRanges(project)) {
    if (!skip.has(key(item))) {
      points.add(item.start)
      points.add(item.end)
    }
  }
  const end = getTimelineDuration(project.clips,project)
  for (const b of project.bgm_clips) {
    if (b.disabled || skip.has(key({ kind: 'bgm', id: b.id }))) continue
    for (const time of timelineBeats(b,end)) points.add(time)
  }
  return [...points]
}

export function snapPlacement(raw: number, duration: number, points: number[], scale: number, fps: number) {
  const head = computeSnapTime(raw, points, scale)
  const tail = computeSnapTime(raw + duration, points, scale)
  if (tail.snappedTo !== null && tail.time >= duration &&
      (head.snappedTo === null || Math.abs(tail.time - duration - raw) < Math.abs(head.time - raw)))
    return { time: tail.time - duration, snappedTo: tail.snappedTo }
  return head.snappedTo !== null ? head : { time: frameTime(raw, fps), snappedTo: null }
}

// Cut in local timeline seconds. Preserve the value between keyframes at both new edges.
function sliceKeys<T extends { time: number }>(keys: T[] | undefined, from: number, to: number, at: (t: number) => T) {
  if (!keys?.length) return keys
  const inside = keys.filter(k => k.time >= from && k.time <= to).sort((a, b) => a.time - b.time)
  if (keys.some(k => k.time < from) && inside[0]?.time !== from) inside.unshift(at(from))
  if (keys.some(k => k.time > to) && inside[inside.length - 1]?.time !== to) inside.push(at(to))
  return inside.map(k => ({ ...k, time: k.time - from }))
}

export function sliceVideo(c: TimelineClip, from: number, to: number): TimelineClip {
  const duration = clipDuration(c)
  const src = (t: number) => {
    if (t < 0) return c.source_start + t * timelineOffsetToSourceInfo(c, 0).instantSpeed
    if (t >= duration) return c.source_end + (t - duration) * timelineOffsetToSourceInfo(c, duration).instantSpeed
    return c.source_start + timelineOffsetToSourceInfo(c, t).sourceOffset
  }
  const start = Math.max(0, src(from))
  const end = src(to)
  const result: TimelineClip = {
    ...c, source_start: start, source_end: end, timeline_start: Math.max(0, c.timeline_start + from),
    keyframes: sliceMotion(c.keyframes, from, to, time => ({
      ...evaluateClipTransform(c, time), id: uid('kf'), time,
    })),
  }
  if (c.mask?.keyframes?.length) {
    result.mask = { ...c.mask, keyframes: sliceKeys(c.mask.keyframes, from, to, time => {
      const { center_x, center_y, size, angle, feather, points } = evaluateMaskAtLocalTime(c.mask, time)
      return { center_x, center_y, size, angle, feather, points, time, id: uid('mk') }
    }) }
  }
  if (clipHasSpeedCurve(c)) {
    const span = c.source_end - c.source_start
    const a = (start - c.source_start) / span
    const b = (end - c.source_start) / span
    result.speed_curve_preset = 'custom'
    result.speed_curve = [
      { x: 0, y: evaluateSpeedCurveAt(c.speed_curve!, a) },
      ...c.speed_curve!.filter(pt => pt.x > a && pt.x < b).map(pt => ({ x: (pt.x - a) / (b - a), y: pt.y })),
      { x: 1, y: evaluateSpeedCurveAt(c.speed_curve!, b) },
    ]
  }
  return result
}

/** Keep transform and mask keys attached to the same source frame when retiming. */
export function retimeVideo(c: TimelineClip, changes: Partial<TimelineClip>): TimelineClip {
  const updated={...c,...changes}
  if (c.is_compound || (!c.keyframes?.length && !c.mask?.keyframes?.length)) return updated
  const mapKey=<T extends {time:number}>(k:T):T=>({
    ...k,time:sourceOffsetToTimelineOffset(updated,timelineOffsetToSourceInfo(c,k.time).sourceOffset),
  })
  if (c.keyframes?.length) updated.keyframes=c.keyframes.map(mapKey)
  if (c.mask?.keyframes?.length) updated.mask={...c.mask,keyframes:c.mask.keyframes.map(mapKey)}
  return updated
}

export function trimVideoSource(c: TimelineClip, start: number, end: number) {
  const offset = (s: number) => sourceOffsetToTimelineOffset(c, s - c.source_start)
  const from = start < c.source_start ? (start - c.source_start) / timelineOffsetToSourceInfo(c, 0).instantSpeed : offset(start)
  const to = end > c.source_end ? clipDuration(c) + (end - c.source_end) / timelineOffsetToSourceInfo(c, clipDuration(c)).instantSpeed : offset(end)
  return { ...sliceVideo(c, from, to), source_start: start, source_end: end }
}

function splitVideo(c: TimelineClip, local: number): [TimelineClip, TimelineClip] {
  const left = sliceVideo(c, 0, local)
  const right = sliceVideo(c, local, clipDuration(c))
  right.id = uid('clip')
  right.transition_in = undefined
  left.audio = { ...left.audio, fade_out: 0, audio_trail_out: 0 }
  right.audio = { ...right.audio, fade_in: 0, audio_lead_in: 0 }
  if (left.animation) left.animation = { ...left.animation, out_type: 'none' }
  if (right.animation) right.animation = { ...right.animation, in_type: 'none' }
  return [left, right]
}

export function sliceAudio<T extends BgmClip | VoiceoverClip>(item: T, from: number, to: number): T {
  const source = (t: number) => Math.max(0, (item.source_start ?? 0) + t * (item.speed || 1))
  return {
    ...item, source_start: source(from), source_end: Math.min(item.duration, source(to)),
    timeline_start: Math.max(0, item.timeline_start + from),
    volume_keyframes: sliceKeys(item.volume_keyframes, from, to, time => ({
      id: uid('ak'), time, volume: evaluateAudioVolume(item.volume, item.volume_keyframes, time),
    })),
  }
}

export function subtitleAt(s: SubtitleSegment, start: number, end: number): SubtitleSegment {
  const original = s.timeline_start ?? s.source_start
  const span = (s.timeline_end ?? s.source_end) - original
  const retime = (t:number) => span <= 0 ? start : start + (end-start) * (t-original)/span
  return { ...s, timeline_start: start, timeline_end: end,
    ...(!s.asset_id ? { source_start:start, source_end:end, words: (s.words ?? []).map(w => ({
      ...w,start:retime(w.start),end:retime(w.end),
    })) } : {}) }
}

export type CutMode = 'split' | 'left' | 'right'
export function cutTimeline(p: ProjectState, refs: ItemRef[], at: number, mode: CutMode, locks: Locks, all = false) {
  const ranges = timelineRanges(p)
  const hits = ranges.filter(r => at > r.start + epsilon && at < r.end - epsilon)
  // A missed or locked selection must never redirect a destructive operation to V1.
  const primary = [...hits].reverse().find(r => r.track === 'V1') ?? (hits.length === 1 ? hits[0] : null)
  const requested = all ? hits : refs.length ? refs : primary ? [primary] : []
  const selected = new Set(expandGroups(p, requested, locks).map(key))
  const frame = 1 / (p.fps || 30)
  const minimum: Record<ItemKind,number> = { clip:frame, bgm:frame, vo:frame, sub:.061, ov:.3, adj:.2, fx:.2, stk:.2 }
  const compounds = new Set(p.clips.filter(c => c.is_compound).map(c => c.id))
  const blocked = hits.filter(r => locks[r.track] || (r.kind === 'clip' && compounds.has(r.id)) ||
    (mode !== 'left' && at-r.start+epsilon < minimum[r.kind]) ||
    (mode !== 'right' && r.end-at+epsilon < minimum[r.kind]))
  // If any intersected member cannot be cut, preserve the entire group.
  for (const group of matchingGroups(p, blocked)) for (const ref of group.members) selected.delete(key(ref))
  for (const ref of blocked) selected.delete(key(ref))
  const targets = hits.filter(r => selected.has(key(r)))
  const byId = new Map(targets.map(r => [key(r), r]))
  const result: ItemRef[] = []
  const splitIds = new Map<string, ItemRef>()
  let removedLeft = 0
  const edit = <T extends { id: string }>(kind: ItemKind, items: T[], slice: (item: T, r: ItemRange) => [T, T]) =>
    items.flatMap(item => {
      const r = byId.get(key({ kind, id: item.id }))
      if (!r) return [item]
      const [left, right] = slice(item, r)
      if (mode === 'left' && r.track === 'V1' && p.magnet_enabled !== false) removedLeft = at - r.start
      const id = mode === 'split' ? right.id : item.id
      if (mode === 'split') splitIds.set(key(r), { kind, id })
      result.push({ kind, id })
      return mode === 'split' ? [left, right] : [{ ...(mode === 'left' ? right : left), id }]
    })
  const originalClips = p.clips
  p.clips = edit('clip', p.clips, (c, r) => {
    if (mode === 'split') return splitVideo(c, at - r.start)
    return [sliceVideo(c, 0, at - r.start), sliceVideo(c, at - r.start, r.end - r.start)]
  })
  function audio<T extends BgmClip | VoiceoverClip>(kind: 'bgm' | 'vo', items: T[]) {
    return edit(kind, items, (c, r) => {
      const left = sliceAudio(c, 0, at - r.start)
      const right = sliceAudio(c, at - r.start, r.end - r.start)
      if (mode === 'split') { left.fade_out = 0; right.fade_in = 0 }
      return [left, { ...right, id: uid(kind) }]
    })
  }
  p.bgm_clips = audio('bgm', p.bgm_clips)
  if (p.voiceover_clips) p.voiceover_clips = audio('vo', p.voiceover_clips)
  function timed<T extends Timed>(kind: ItemKind, items: T[]) {
    const min = minimum[kind]
    return edit(kind, items, (c, r) => [
      { ...c, duration: Math.max(min, at - r.start),
        ...('effect_type' in c ? { region:sliceRegion(c.region,0,at-r.start) } : {}) },
      { ...c, id: uid(kind), timeline_start: at, duration: Math.max(min, r.end - at),
        ...('effect_type' in c ? { region:sliceRegion(c.region,at-r.start,r.end-r.start) } : {}) },
    ])
  }
  if (p.text_overlays) p.text_overlays = timed('ov', p.text_overlays)
  if (p.adjustment_clips) p.adjustment_clips = timed('adj', p.adjustment_clips)
  if (p.effect_clips) p.effect_clips = timed('fx', p.effect_clips)
  if (p.sticker_clips) p.sticker_clips = timed('stk', p.sticker_clips)
  p.subtitles = edit('sub', p.subtitles, (s, r) => {
    // Transcript segments may be mapped multiple times. Split their source range, preserving the binding.
    if (s.asset_id && s.timeline_start == null) {
      const c = originalClips.find(c => c.track === 'V1' && !c.disabled && c.asset_id === s.asset_id &&
        at >= c.timeline_start && at <= c.timeline_start + clipDuration(c))
      if (c) {
        const mid = c.source_start + timelineOffsetToSourceInfo(c, at - c.timeline_start).sourceOffset
        return [{ ...s, source_end: mid, words: s.words.filter(w => w.start < mid) },
          { ...s, id: uid('sub'), source_start: mid, words: s.words.filter(w => w.end > mid) }]
      }
    }
    return [subtitleAt(s, r.start, at), { ...subtitleAt(s, at, r.end), id: uid('sub') }]
  })
  if (splitIds.size && p.timeline_groups?.length) {
    // After a split the two halves are independent. Keep the uncut members
    // on the side of the edit where they actually occur.
    const rightSide = new Set(ranges.filter(r => r.start >= at - epsilon).map(key))
    p.timeline_groups = p.timeline_groups.flatMap(group => {
      if (!group.members.some(r => splitIds.has(key(r)))) return [group]
      const left = group.members.filter(r => !rightSide.has(key(r)))
      const right = group.members.flatMap(r => rightSide.has(key(r)) ? [r] : splitIds.get(key(r)) ?? [])
      return [{ id: group.id, members: left }, { id: uid('group'), members: right }]
        .filter(g => g.members.length >= 2)
    })
  }
  return { result, removedLeft }
}

export const linkLabels = { video: '画中画', music: '音乐', sound: '音效与分离音频', voice: '旁白', sub: '独立字幕', ov: '文字贴片', fx: '特效', stk: '贴纸', adj: '调节层' }
export type LinkOptions = Partial<Record<keyof typeof linkLabels, boolean>>
export type LinkEdit = { exclude?: ItemRef[]; base?: ProjectState; trim?: boolean }
function linkType(p: ProjectState, ref: ItemRef) {
  if (ref.kind === 'clip') return 'video'
  if (ref.kind === 'vo') return 'voice'
  if (ref.kind === 'bgm') {
    const b = p.bgm_clips.find(b => b.id === ref.id)
    return b?.kind === 'voiceover' ? 'voice' : b?.kind && b.kind !== 'bgm' ? 'sound' : 'music'
  }
  return ref.kind
}

// Attach by the item's leading edge. At a transition the incoming shot owns the overlap.
// Source-bound transcript segments already follow their media through mapSubtitlesToTimeline.
function attachments(before: ProjectState, locks: Locks, options: LinkOptions, exclude: ItemRef[]) {
  const skip = new Set(exclude.map(key))
  for (const s of before.subtitles) {
    if (s.asset_id && s.timeline_start == null) skip.add('sub:' + s.id)
  }
  const main = before.clips.filter(c => c.track === 'V1' && !c.disabled).sort((a, b) => b.timeline_start - a.timeline_start)
  const out: { item: ItemRange; parent: TimelineClip }[] = []
  for (const item of timelineRanges(before)) {
    if (item.track === 'V1' || locks[item.track] || skip.has(key(item)) || options[linkType(before, item)] === false) continue
    const parent = main.find(c => item.start >= c.timeline_start - epsilon && item.start < c.timeline_start + clipDuration(c) - epsilon)
    if (parent) out.push({ item, parent })
  }
  return out
}

export function linkedDeletion(p: ProjectState, refs: ItemRef[], locks: Locks, options: LinkOptions) {
  const selected = new Set(refs.filter(r => r.kind === 'clip').map(r => r.id))
  if (!selected.size) return []
  return attachments(p, locks, options, refs)
    .filter(({ item, parent }) => selected.has(parent.id) && item.end <= parent.timeline_start + clipDuration(parent) + epsilon)
    .map(({ item }) => item)
}

export function followMain(before: ProjectState, next: ProjectState, locks: Locks, options: LinkOptions, edit: LinkEdit) {
  const positions = new Map(next.clips.filter(c => c.track === 'V1' && !c.disabled).map(c => [c.id, c]))
  const starts = new Map<string, number>()
  for (const { item, parent } of attachments(before, locks, options, edit.exclude ?? [])) {
    const moved = positions.get(parent.id)
    if (!moved) continue
    let delta = moved.timeline_start - parent.timeline_start
    if (edit.trim && moved.source_start !== parent.source_start) {
      if (next.magnet_enabled === false) continue
      delta += moved.source_start < parent.source_start
        ? sourceOffsetToTimelineOffset(moved, parent.source_start - moved.source_start)
        : -sourceOffsetToTimelineOffset(parent, moved.source_start - parent.source_start)
    }
    starts.set(key(item), Math.max(moved.timeline_start, item.start + delta))
  }
  function shift<T extends { id: string; timeline_start: number }>(kind: ItemKind, item: T): T {
    const start = starts.get(key({ kind, id: item.id }))
    return start == null ? item : { ...item, timeline_start: start }
  }
  next.clips = next.clips.map(c => c.track === 'V1' ? c : shift('clip', c))
  next.bgm_clips = next.bgm_clips.map(b => shift('bgm', b))
  next.voiceover_clips = next.voiceover_clips?.map(v => shift('vo', v))
  next.text_overlays = next.text_overlays?.map(t => shift('ov', t))
  next.adjustment_clips = next.adjustment_clips?.map(a => shift('adj', a))
  next.effect_clips = next.effect_clips?.map(e => shift('fx', e))
  next.sticker_clips = next.sticker_clips?.map(s => shift('stk', s))
  next.subtitles = next.subtitles.map(s => {
    const start = starts.get('sub:' + s.id)
    if (start == null) return s
    return subtitleAt(s, start, start + (s.timeline_end ?? s.source_end) - (s.timeline_start ?? s.source_start))
  })
}

export function deleteItems(p: ProjectState, refs: ItemRef[]) {
  const skip = new Set(refs.map(key))
  const keep = (kind: ItemKind) => (item: { id: string }) => !skip.has(key({ kind, id: item.id }))
  p.clips = p.clips.filter(keep('clip'))
  p.bgm_clips = p.bgm_clips.filter(keep('bgm'))
  p.voiceover_clips = p.voiceover_clips?.filter(keep('vo'))
  p.text_overlays = p.text_overlays?.filter(keep('ov'))
  p.adjustment_clips = p.adjustment_clips?.filter(keep('adj'))
  p.effect_clips = p.effect_clips?.filter(keep('fx'))
  p.sticker_clips = p.sticker_clips?.filter(keep('stk'))
  p.subtitles = p.subtitles.flatMap(s => keep('sub')(s) ? [s] :
    s.asset_id && s.timeline_start == null ? [{ ...s, deleted: true }] : [])
  return p
}

export function insertMain(clips: TimelineClip[], added: TimelineClip[], at: number, magnetic: boolean) {
  const main = clips.filter(c => c.track === 'V1').sort((a, b) => a.timeline_start - b.timeline_start)
  const others = clips.filter(c => c.track !== 'V1')
  // Resolve the pointer to an insertion seam, without silently cutting the existing shot.
  const i = main.findIndex(c => at < c.timeline_start + (magnetic && !c.disabled ? clipDuration(c) / 2 : epsilon))
  main.splice(i < 0 ? main.length : i, 0, ...added)
  return [...main, ...others]
}

export function copyItems(p: ProjectState, items: ItemRange[], cut = false) {
  if (!items.length) return null
  const ids = new Set(items.map(key))
  const include = (kind: ItemKind) => (item: { id: string }) => ids.has(key({ kind, id: item.id }))
  const data = {
    projectId: p.id, cut, origin: Math.min(...items.map(i => i.start)), tracks: [...new Set(items.map(i => i.track))],
    groups: (p.timeline_groups ?? []).filter(g => g.members.every(r => ids.has(key(r)))),
    clips: p.clips.filter(include('clip')).sort((a, b) => a.timeline_start - b.timeline_start),
    bgm_clips: p.bgm_clips.filter(include('bgm')),
    voiceover_clips: p.voiceover_clips?.filter(include('vo')) ?? [],
    adjustment_clips: p.adjustment_clips?.filter(include('adj')) ?? [],
    effect_clips: p.effect_clips?.filter(include('fx')) ?? [],
    sticker_clips: p.sticker_clips?.filter(include('stk')) ?? [],
    text_overlays: p.text_overlays?.filter(include('ov')) ?? [],
    subtitles: items.filter(i => i.kind === 'sub').map(i => {
      const source = p.subtitles.find(s => s.id === i.id)!
      return subtitleAt({ ...source, asset_id: '', words: source.asset_id ? [] : source.words }, i.start, i.end)
    }),
  }
  return structuredClone(data)
}

export type TimelineClipboard = NonNullable<ReturnType<typeof copyItems>>
// Reserve a whole lane per copied track so every item retains its position relative
// to the group. A magnetic cut may be reinserted at an existing seam.
export function pasteItems(p: ProjectState, source: TimelineClipboard, at: number, locks: Locks = {}, targetTrack?: string) {
  const data = structuredClone(source)
  const delta = at - data.origin
  const refs: ItemRef[] = []
  const remap = new Map<string, ItemRef>()
  function move<T extends { id: string; timeline_start: number }>(kind: ItemKind, items: T[]) {
    for (const item of items) {
      const previous = item.id
      item.id = uid(kind)
      remap.set(kind + ':' + previous, { kind, id: item.id })
      item.timeline_start += delta
      refs.push({ kind, id: item.id })
    }
    return items
  }
  const occupied = timelineRanges(p)
  const lanes = new Map<string, string>()
  function reserve(track: string, positions: { start: number; end: number }[], max: number) {
    if (!positions.length) return
    const prefix = track[0]
    const first = data.tracks.length === 1 && targetTrack?.[0] === prefix
      ? Number(targetTrack.slice(1)) : Number(track.slice(1))
    for (let rank = first; rank <= max; rank++) {
      const lane = prefix + rank
      if (locks[lane] || [...lanes.values()].includes(lane)) continue
      const existing = occupied.filter(r => r.track === lane)
      const collision = positions.some(pos => existing.some(r => pos.start < r.end - epsilon && pos.end > r.start + epsilon))
      const magnetic = lane === 'V1' && p.magnet_enabled !== false
      const atSeam = positions[0].start < epsilon || existing.some(r => Math.abs(r.start - positions[0].start) < epsilon)
      if (collision && !(magnetic && source.cut && atSeam)) continue
      if (magnetic && !collision && positions[0].start > Math.max(0, ...existing.map(r => r.end)) + epsilon) continue
      lanes.set(track, lane)
      return
    }
    throw new Error('没有可用的空闲轨道，请移动播放头或解锁轨道')
  }
  for (const track of [...data.tracks].sort()) {
    if (track.startsWith('V')) {
      reserve(track, data.clips.filter(c => c.track === track).map(c => ({
        start: c.timeline_start + delta, end: c.timeline_start + delta + clipDuration(c),
      })), 8)
    } else if (track.startsWith('A')) {
      const items = [...data.bgm_clips.filter(b => 'A' + ((b.track_index ?? 0) + 1) === track),
        ...data.voiceover_clips.filter(v => 'A' + ((v.track_index ?? 1) + 1) === track)]
      reserve(track, items.map(b => ({ start: b.timeline_start + delta, end: b.timeline_start + delta + audioDuration(b) })), 8)
    } else if (track.startsWith('T')) {
      reserve(track, data.subtitles.filter(s => 'T' + ((s.track_index ?? 0) + 1) === track)
        .map(s => ({ start: s.source_start + delta, end: s.source_end + delta })), 6)
    }
  }
  const laneIndex = (track: string) => Number((lanes.get(track) ?? track).slice(1)) - 1
  for (const c of data.clips) {
    const origin = c.track
    c.track = lanes.get(c.track) ?? c.track
    if (c.track !== 'V1' && origin === 'V1') c.overlay_audio_enabled = true
  }
  for (const b of data.bgm_clips) b.track_index = laneIndex('A' + ((b.track_index ?? 0) + 1))
  for (const v of data.voiceover_clips) v.track_index = laneIndex('A' + ((v.track_index ?? 1) + 1))
  for (const s of data.subtitles) s.track_index = laneIndex('T' + ((s.track_index ?? 0) + 1))
  const clips = move('clip', data.clips)
  const main = clips.filter(c => c.track === 'V1')
  if (main.length) p.clips = insertMain(p.clips, main, main[0].timeline_start, p.magnet_enabled !== false)
  p.clips.push(...clips.filter(c => c.track !== 'V1'))
  p.bgm_clips.push(...move('bgm', data.bgm_clips))
  ;(p.voiceover_clips ??= []).push(...move('vo', data.voiceover_clips))
  ;(p.adjustment_clips ??= []).push(...move('adj', data.adjustment_clips))
  ;(p.effect_clips ??= []).push(...move('fx', data.effect_clips))
  ;(p.sticker_clips ??= []).push(...move('stk', data.sticker_clips))
  ;(p.text_overlays ??= []).push(...move('ov', data.text_overlays))
  for (const s of data.subtitles) {
    const id = uid('sub')
    remap.set('sub:' + s.id, { kind: 'sub', id })
    refs.push({ kind: 'sub', id })
    p.subtitles.push(subtitleAt({ ...s, id }, s.source_start + delta, s.source_end + delta))
  }
  for (const group of data.groups ?? []) {
    const members = group.members.flatMap(r => remap.get(key(r)) ?? [])
    if (members.length > 1) (p.timeline_groups ??= []).push({ id: uid('group'), members })
  }
  return refs
}

// Inspector, context menu and keyboard edits all pass through mutateProject.
// Check both source and destination, including inserts into an empty locked lane.
export function changesLockedTrack(before: ProjectState, after: ProjectState, locks: Locks): boolean {
  if (before.active_sequence_id !== after.active_sequence_id || !Object.values(locks).some(Boolean)) return false
  const protectedItems = (p: ProjectState) => [
    p.clips.filter(c => locks[c.track]),
    p.bgm_clips.filter(c => locks['A' + ((c.track_index ?? 0) + 1)]),
    p.voiceover_clips?.filter(c => locks['A' + ((c.track_index ?? 1) + 1)]) ?? [],
    p.subtitles.filter(c => locks['T' + ((c.track_index ?? 0) + 1)]),
    locks.ADJ ? p.adjustment_clips ?? [] : [],
    locks.FX ? p.effect_clips ?? [] : [],
    locks.OV ? p.text_overlays ?? [] : [],
    locks.STK ? p.sticker_clips ?? [] : [],
  ]
  return JSON.stringify(protectedItems(before)) !== JSON.stringify(protectedItems(after))
}
