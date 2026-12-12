import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  stdin: {
    contents: [
      "export { useEditorStore } from './src/store/editorStore'",
      "export { useInspectionStore } from './src/store/inspectionStore'",
      "export { api } from './src/api/client'",
      "export * from './src/utils/roughCutPlan'",
      "export * from './src/components/SelectionBoard/proxyPlayback'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('../', import.meta.url)),
  },
  format: 'cjs', platform: 'node', bundle: true, write: false,
})
const load = compileFunction(bundle.outputFiles[0].text,
  ['module', 'exports', 'window', 'requestAnimationFrame', 'cancelAnimationFrame', 'fetch'])

const request = { story_mode: true, story_brief: '先骑行，再夜景', target_aspect: '9:16' }
function makePlan() {
  const clips = [[10, 13], [40, 40.4], [525.5555, 529.8888]].map(([start, end], i) => ({
    order: i, track: 'V1', segment_id: 's' + i, asset_id: 'a' + i,
    source_start: start, source_end: end, source_start_us: start * 1e6, source_end_us: end * 1e6,
    transition_in: ['none', 'dissolve', 'fade'][i], transition_duration: [0, 0.5, 0.3][i],
    role: ['opener', 'body', 'ending'][i], subtitle_ids: ['all', 'sub' + i],
  }))
  return {
    project_id: 'test', plan_id: 'plan', estimated_duration_sec: 7.3733, clips,
    project_settings: { story_mode: true, target_aspect: '9:16', details: { keep: 'metadata' } },
    selected_segments: clips.map(c => c.segment_id),
    subtitle_references: ['all', 'sub0', 'sub1', 'sub2'],
  }
}
function setup() {
  const module = { exports: {} }
  const frames = new Set()
  const blockNetwork = () => { throw new Error('unexpected network access') }
  load(module, module.exports, { addEventListener() {}, setTimeout, clearTimeout },
    fn => { frames.add(fn); return fn }, fn => frames.delete(fn), blockNetwork)
  const { useEditorStore: editor, useInspectionStore: inspection, api } = module.exports
  const calls = []
  const reloads = []
  const messages = []
  const project = { id: 'test', revision: 7, active_sequence_id: 'main', aspect_ratio: '16:9' }
  editor.setState({
    project, saveStatus: 'saved', flushPendingSave: async () => true,
    reloadCurrentProject: async update => reloads.push(update),
    showToast: (text, kind) => messages.push([text, kind]),
  })
  inspection.setState({
    loadedProjectId: 'test', allSegments: [{ segment_id: 's0', review_status: 'KEEP' }],
    loadInspectionData: async id => reloads.push(id),
  })
  api.generateEditPlan = async () => makePlan()
  api.executeProjectCommand = async (id, command) => {
    calls.push(command)
    return { ok: true, projectId: id, dry_run: false, newRevision: 8, impactSummary: 'done' }
  }
  api.parseAgentIntent = async () => {
    calls.push('parse')
    return { summary: 'intent', executed: true }
  }
  return { ...module.exports, editor, inspection, state: inspection.getState, project, calls, reloads, messages, frames }
}

test('reorder derives timing from source ranges, caps overlap, retains metadata and never mutates the plan', () => {
  const { arrangePlan, movePlanIndex } = setup()
  const original = makePlan()
  const moved = movePlanIndex([0, 1, 2], 0, 1)
  assert.deepEqual(movePlanIndex(moved, 1, -1), [0, 1, 2])
  const draft = arrangePlan(original, movePlanIndex(moved, 1, 1))
  assert.deepEqual(draft.selected_segments, ['s1', 's2', 's0'])
  assert.deepEqual(draft.clips.map(c => [c.order, c.role, c.timeline_start, c.timeline_end, c.transition_in]), [
    [0, 'opener', 0, 0.4, 'none'], [1, 'body', 0.22, 4.5533, 'dissolve'], [2, 'ending', 4.2533, 7.2533, 'fade'],
  ])
  assert.deepEqual(draft.project_settings, { ...original.project_settings, v1_clip_count: 3 })
  assert.equal(draft.estimated_duration_sec, 7.2533)
  assert.equal(draft.clips[1].transition_duration, 0.18)
  assert.deepEqual(original, makePlan())
  assert.equal(arrangePlan(original, [0, 1, 2]), original)
})

test('a short pinned shot never creates a transition shorter than the engine minimum', () => {
  const { arrangePlan } = setup()
  const plan = makePlan()
  plan.clips[1].source_end = 40.18
  const draft = arrangePlan(plan, [1, 2])
  assert.equal(draft.clips[1].timeline_start, 0.18)
  assert.equal(draft.clips[1].transition_in, 'none')
  assert.equal(draft.clips[1].transition_duration, 0)
})

test('removal rebuilds references and seams, never removes the last shot or flattens overlay tracks', () => {
  const { arrangePlan, movePlanIndex } = setup()
  const plan = makePlan()
  const order = movePlanIndex([0, 1, 2], 1, 'remove')
  const draft = arrangePlan(plan, order)
  assert.deepEqual(draft.selected_segments, ['s0', 's2'])
  assert.deepEqual(draft.subtitle_references, ['all', 'sub0', 'sub2'])
  assert.equal(draft.clips[1].timeline_start, 2.5)
  assert.equal(draft.estimated_duration_sec, 6.8333)
  assert.deepEqual(movePlanIndex([2], 0, 'remove'), [2])
  assert.equal(arrangePlan(plan, [2]).clips[0].transition_duration, 0)
  assert.equal(arrangePlan(plan, [1, 1]), plan)
  plan.clips[2].track = 'V2'
  assert.equal(arrangePlan(plan, [1, 0]), plan)
})

test('prefers the selected moment thumbnail, then nearest inspection keyframe', () => {
  const { planThumbnail } = setup()
  const segment = { source_start: 0, source_end: 12, keyframe_urls: ['a', 'b', 'c'] }
  const clip = makePlan().clips[0]
  assert.equal(planThumbnail(clip, segment), 'c')
  assert.equal(planThumbnail({ ...clip, thumbnail_url: 'exact' }, segment), 'exact')
})

test('apply commits only the currently reviewed order once, into a new sequence, then refreshes', async () => {
  const { state, inspection, calls, reloads, arrangePlan } = setup()
  const original = await state().generateRoughCutPlan('test', request)
  inspection.setState({ planOrder: [2, 1] })
  assert.equal(await state().applyEditPlan('test', original), false)
  const result = await Promise.all([state().applyEditPlan('test'), state().applyEditPlan('test')])
  assert.deepEqual(result, [true, false])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].expectedRevision, 7)
  assert.equal(calls[0].payload.create_new_sequence, true)
  assert.deepEqual(calls[0].payload.edit_plan, arrangePlan(original, [2, 1]))
  assert.deepEqual(reloads, [true, 'test'])
  assert.equal(state().editPlan, null)
})

test('rejects stale saves, revised projects, revised inspections and incompatible engine responses', async () => {
  const { state, editor, project, inspection, api, calls } = setup()
  await state().generateRoughCutPlan('test', request)
  editor.setState({ saveStatus: 'saving' })
  assert.equal(await state().applyEditPlan('test'), false)
  editor.setState({ saveStatus: 'saved', project: { ...project, revision: 8 } })
  assert.equal(await state().applyEditPlan('test'), false)
  editor.setState({ project })
  inspection.setState({ allSegments: [{ segment_id: 's0', review_status: 'REJECT' }] })
  assert.equal(await state().applyEditPlan('test'), false)
  assert.deepEqual(calls, [])
  api.generateEditPlan = async () => ({ ...makePlan(), project_settings: {} })
  assert.equal(await state().generateRoughCutPlan('test', request), null)
  assert.equal(state().editPlan, null)
  assert.ok(await state().generateRoughCutPlan('test', { story_mode: false }))
})

test('a late response after switching projects cannot overwrite a new plan', async () => {
  const { state, api, editor, project } = setup()
  let finish
  api.generateEditPlan = () => new Promise(resolve => { finish = resolve })
  const pending = state().generateRoughCutPlan('test', request)
  await setImmediate()
  assert.equal(await state().generateRoughCutPlan('test', request), null)
  editor.setState({ project: { ...project, id: 'new' } })
  state().resetForProject('new')
  api.generateEditPlan = async () => ({ ...makePlan(), project_id: 'new' })
  await state().generateRoughCutPlan('new', request)
  finish(makePlan())
  assert.equal(await pending, null)
  assert.equal(state().editPlan.project_id, 'new')
})

test('a background inspection blocks writes and mismatched request metadata blocks preview', async () => {
  const { state, editor, api, calls } = setup()
  await state().generateRoughCutPlan('test', request)
  editor.setState({ tasks: [{ kind: 'inspection', project_id: 'test', status: 'running' }] })
  assert.equal(await state().applyEditPlan('test'), false)
  assert.deepEqual(calls, [])
  editor.setState({ tasks: [] })
  for (const mismatch of [{ project_revision: 6 }, { story_brief: '旧主题' }, { avoid_sensitive: false },
    { refine_moments: false }, { target_aspect: '16:9' }]) {
    const plan = makePlan()
    Object.assign(plan.project_settings, mismatch)
    api.generateEditPlan = async () => plan
    assert.equal(await state().generateRoughCutPlan('test', { ...request, avoid_sensitive: true, refine_moments: true }), null)
  }
})

function proposal() {
  return {
    project_id: 'test', project_revision: 7, instruction: '粗剪', intent: 'plan_rough_cut', edit_plan: makePlan(),
    proposed_commands: [{ projectId: 'test', type: 'APPLY_EDIT_PLAN', dry_run: true, expectedRevision: 7,
      payload: { edit_plan: makePlan(), create_new_sequence: false } }],
  }
}
test('agent confirms the preview snapshot directly without rerunning the instruction', async () => {
  const { state, inspection, calls, reloads } = setup()
  inspection.setState({ agentIntentResult: proposal() })
  await Promise.all([state().confirmAgentIntent('test'), state().confirmAgentIntent('test')])
  await state().confirmAgentIntent('test')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].type, 'APPLY_EDIT_PLAN')
  assert.equal(calls[0].dry_run, false)
  assert.equal(calls[0].expectedRevision, 7)
  assert.equal(calls[0].payload.create_new_sequence, true)
  assert.deepEqual(calls[0].payload.edit_plan, makePlan())
  assert.deepEqual(reloads, [true, 'test'])
  assert.equal(state().agentIntentResult.executed, true)
  assert.equal(state().agentLoading, false)
})
test('agent refuses stale or inconsistent snapshots while other intents keep their confirmation path', async () => {
  const { state, inspection, editor, calls } = setup()
  for (const mutate of [
    p => { p.project_id = 'elsewhere' },
    p => { p.project_revision = 3 },
    p => { p.proposed_commands[0].expectedRevision = 6 },
    p => { p.edit_plan.clips[0].source_start = 1 },
    p => { p.proposed_commands.length = 0 },
    () => editor.setState({ saveStatus: 'dirty' }),
  ]) {
    const intent = proposal()
    mutate(intent)
    inspection.setState({ agentIntentResult: intent })
    await state().confirmAgentIntent('test')
    assert.deepEqual(calls, [])
  }
  editor.setState({ saveStatus: 'saved' })
  inspection.setState({ agentIntentResult: { instruction: '标为保留', intent: 'review' } })
  await state().confirmAgentIntent('test')
  assert.deepEqual(calls, ['parse'])
})

class Player extends EventTarget {
  readyState = 0
  duration = 910
  currentTime = 0
  playing = false
  pause() { this.playing = false }
  async play() { this.playing = true }
  fire(name) { this.dispatchEvent(new Event(name)) }
}
test('proxy preview seeks into long source, cuts at source out-point and advances exactly once', () => {
  const { playProxyRange, frames } = setup()
  const player = new Player()
  let advances = 0
  const stop = playProxyRange(player, { source_start: 900, source_end: 901.2 }, () => advances++, assert.fail)
  player.fire('loadedmetadata')
  assert.equal(player.currentTime, 900)
  assert.equal(player.playing, false)
  player.fire('seeked')
  assert.equal(player.playing, true)
  player.currentTime = 901.2
  player.fire('timeupdate')
  player.fire('ended')
  stop()
  assert.equal(player.playing, false)
  assert.equal(advances, 1)
  assert.equal(frames.size, 0)
})
test('stopping before a seek cancels late events and a short proxy reports an error', () => {
  const { playProxyRange } = setup()
  const player = new Player()
  player.readyState = 1
  const stop = playProxyRange(player, makePlan().clips[1], assert.fail, assert.fail)
  stop()
  player.fire('seeked')
  assert.equal(player.playing, false)
  player.duration = 40.1
  let error
  playProxyRange(player, makePlan().clips[1], assert.fail, message => { error = message })
  assert.match(error, /代理没有覆盖/)
})
