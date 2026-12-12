import type { ProjectState, TimelineSequence } from '../types'

type RecordValue = Record<string, unknown>
type Item = RecordValue & { id: string }
const record = (v: unknown): v is RecordValue => v !== null && typeof v === 'object' && !Array.isArray(v)
const identified = (v: unknown): v is Item => record(v) && typeof v.id === 'string'

// The server may serialize an unchanged item with its keys in a different order.
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => equal(v, b[i]))
  if (!record(a) || !record(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length &&
    keys.every(k => Object.prototype.hasOwnProperty.call(b, k) && equal(a[k], b[k]))
}

// Re-transcription replaces every subtitle ID for one asset. Mirror the worker's
// edit guard for changes still in the editor, including a user removing every line.
function editedTranscripts(base: Item[], edited: Item[], remote: Item[]) {
  function byAsset(items: Item[]) {
    const groups = new Map<string, Item[]>()
    for (const item of items) {
      const id = item.asset_id
      if (typeof id !== 'string' || !id) continue
      if (!groups.has(id)) groups.set(id, [])
      groups.get(id)!.push(item)
    }
    return groups
  }
  const local = byAsset(edited)
  const incoming = byAsset(remote)
  const keep = new Set<string>()
  for (const [asset, original] of byAsset(base)) {
    const fresh = incoming.get(asset)
    if (!fresh || equal(original, local.get(asset))) continue
    const ids = new Set(original.map(item => item.id))
    if (!fresh.some(item => ids.has(item.id))) keep.add(asset)
  }
  return (item: Item) => typeof item.asset_id === 'string' && keep.has(item.asset_id)
}

// Called only after the on-disk revision has changed. Keep local edits on conflicts,
// pick up new worker fields on untouched items, and never resurrect deleted items.
function merge(base: unknown, edited: unknown, remote: unknown, field?: string): unknown {
  // Older snapshots omit optional empty collections such as voiceover_clips.
  if (base == null && Array.isArray(edited) && Array.isArray(remote)) base = []
  if (equal(base, remote)) return edited
  if (equal(base, edited)) return remote
  if (Array.isArray(base) && Array.isArray(edited) && Array.isArray(remote) &&
      base.every(identified) && edited.every(identified) && remote.every(identified)) {
    const keepLocal = field === 'subtitles' ? editedTranscripts(base, edited, remote) : undefined
    const before = new Map(base.map(item => [item.id, item]))
    const incoming = new Map(remote.map(item => [item.id, item]))
    const local = new Set(edited.map(item => item.id))
    const result = edited.flatMap(item => {
      const old = before.get(item.id)
      if (!old || keepLocal?.(item)) return [item]
      const fresh = incoming.get(item.id)
      if (!fresh) return equal(item, old) ? [] : [item]
      return [merge(old, item, fresh)]
    })
    return [...result, ...remote.filter(item => !before.has(item.id) && !local.has(item.id) && !keepLocal?.(item))]
  }
  if (record(base) && record(edited) && record(remote)) {
    const result: RecordValue = { ...edited }
    for (const key of new Set([...Object.keys(base), ...Object.keys(remote)])) {
      if (key === 'secondary_text' && base.text !== edited.text) continue
      if (!(key in edited) && key in base) continue
      if (!(key in remote) && equal(base[key], edited[key])) delete result[key]
      else result[key] = merge(base[key], edited[key], remote[key], key)
    }
    return result
  }
  return edited
}

export class RemovedSequenceError extends Error {}

export function mergeWorkerEdits(base: ProjectState, edited: ProjectState, remote: ProjectState,
  snapshot: (p: ProjectState) => TimelineSequence): ProjectState {
  if (base.id !== edited.id || edited.id !== remote.id) throw new Error('工程已切换，取消保存')
  const all = (p: ProjectState) => {
    const active = snapshot(p)
    const list = p.sequences || []
    return list.some(s => s.id === active.id) ? list.map(s => s.id === active.id ? active : s) : [...list, active]
  }
  const before = all(base)
  const incoming = all(remote)
  const activeId = edited.active_sequence_id || 'seq_main'
  // An active sequence edited locally may differ from its stored representation.
  // Check removal by ID before the item merger can resurrect it as a local edit.
  if (before.some(s => s.id === activeId) && !incoming.some(s => s.id === activeId))
    throw new RemovedSequenceError('当前时间线已删除，无法合并后台结果')
  const versions = merge(before, all(edited), incoming) as TimelineSequence[]
  const active = versions.find(s => s.id === activeId)
  if (!active) throw new RemovedSequenceError('当前时间线已删除，无法合并后台结果')
  const { id, name, ...data } = active
  const shared = (p: ProjectState) => ({
    name: p.name, assets: p.assets, media_folders: p.media_folders, device_lut_rules: p.device_lut_rules,
  })
  const project = merge(shared(base), shared(edited), shared(remote)) as ReturnType<typeof shared>
  return {
    ...edited, ...project, ...data, active_sequence_id: id, active_sequence_name: name,
    sequences: edited.sequences?.length || versions.length > 1 ? versions : [],
    updated_at: remote.updated_at ?? edited.updated_at,
    revision: remote.revision,
  }
}
