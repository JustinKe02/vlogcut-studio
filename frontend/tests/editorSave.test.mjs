import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

// Each invocation gets a fresh Zustand store, save queue and revision history.
// Only timers and HTTP are simulated. No project files or global fetch are used.
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/store/editorStore.ts', import.meta.url))],
  format: 'cjs', platform: 'node', bundle: true, write: false,
})
const load = compileFunction(bundle.outputFiles[0].text, ['module', 'exports', 'window', 'fetch'])

function editor() {
  const requests = []
  const timers = new Map()
  const window = {
    addEventListener() {},
    setTimeout(fn, ms) { timers.set(fn, ms); return fn },
    clearTimeout(fn) { timers.delete(fn) },
  }
  const fetch = (url, init = {}) => new Promise((resolve, reject) => {
    const body = init.body && JSON.parse(init.body)
    requests.push({
      url, body, method: init.method, reject,
      reply: (value, status = 200) => resolve(Response.json(value, { status })),
    })
  })
  const module = { exports: {} }
  load(module, module.exports, window, fetch)
  const { useEditorStore, confirmedRevision, saveCurrentProject } = module.exports
  const state = useEditorStore.getState
  state().setProjectFromServer({
    id: 'test', name: '原工程', revision: 7, fps: 25, assets: [], clips: [], bgm_clips: [], voiceover_clips: [],
    sequences: [], active_sequence_id: 'main', active_sequence_name: '主序列',
    subtitles: [{ id: 'original', text: '原字幕' }], markers: [],
  })
  const statuses = []
  useEditorStore.subscribe((s, prev) => {
    if (s.saveStatus !== prev.saveStatus) statuses.push(s.saveStatus)
  })
  return {
    state, statuses, requests, timers, saveCurrentProject,
    revision: () => confirmedRevision(state().project),
    autosave() {
      const saves = Array.from(timers.keys()).filter(fn => timers.get(fn) === 600)
      assert.equal(saves.length, 1)
      timers.delete(saves[0])
      saves[0]()
    },
    async nextWrite(expected) {
      await setImmediate()
      assert.equal(requests.length, 1, '应当只有一个进行中的写盘请求')
      const req = requests.shift()
      assert.equal(req.method, 'PUT')
      assert.equal(req.url, '/api/projects/test?expected_revision=' + expected)
      assert.equal(req.body.id, 'test')
      return { ...req, ack: () => req.reply({ ...req.body, revision: expected + 1 }) }
    },
  }
}

test('自动保存、手动保存和多次等待写入共享请求，确认后下一次使用新的版本号', async () => {
  const { state, revision, requests, autosave, nextWrite, saveCurrentProject } = editor()
  state().setProjectName('第一次')
  state().setProjectName('第二次')
  autosave()
  const manual = saveCurrentProject()
  const closing = state().flushPendingSave()
  assert.equal(state().flushPendingSave(), closing)
  const first = await nextWrite(7)
  assert.equal(first.body.name, '第二次')
  assert.equal(state().saveStatus, 'saving')
  assert.equal(revision(), 7)
  first.ack()
  assert.deepEqual(await Promise.all([manual, closing]), [true, true])
  assert.equal(state().saveStatus, 'saved')
  assert.equal(revision(), 8)
  assert.equal(await state().flushPendingSave(), true)
  assert.equal(requests.length, 0)
  state().setProjectName('第三次')
  const save = state().flushPendingSave()
  const second = await nextWrite(8)
  second.ack()
  assert.equal(await save, true)
  assert.equal(revision(), 9)
})

test('磁盘失败和后台断连均不能确认保存，保留失败期间的最新改动并允许重试', async () => {
  const { state, nextWrite, revision, statuses } = editor()
  state().setProjectName('写入中')
  const first = state().flushPendingSave()
  const pending = await nextWrite(7)
  state().setProjectName('保留这次编辑')
  pending.reply({ detail: '测试磁盘空间不足' }, 500)
  assert.equal(await first, false)
  assert.equal(state().saveStatus, 'error')
  assert.match(state().saveError, /空间不足/)
  assert.notEqual(state().toast?.type, 'success')
  const second = state().flushPendingSave()
  const offline = await nextWrite(7)
  offline.reject(new TypeError('Failed to fetch'))
  assert.equal(await second, false)
  assert.equal(state().saveStatus, 'error')
  assert.match(state().saveError, /连接/)
  assert.equal(statuses.includes('saved'), false)
  assert.equal(revision(), 7)
  const retry = state().flushPendingSave()
  const latest = await nextWrite(7)
  assert.equal(latest.body.name, '保留这次编辑')
  latest.ack()
  assert.equal(await retry, true)
  assert.equal(state().saveStatus, 'saved')
  assert.equal(state().saveError, null)
})

test('手动保存失败提示具体原因，重试收到回执后才提示成功', async () => {
  const { state, nextWrite, saveCurrentProject } = editor()
  state().setProjectName('手动保存')
  const save = saveCurrentProject()
  const first = await nextWrite(7)
  assert.notEqual(state().toast?.type, 'success')
  first.reply({ detail: '磁盘写入失败' }, 500)
  assert.equal(await save, false)
  assert.equal(state().toast?.type, 'error')
  assert.match(state().toast?.text, /保存失败.*磁盘写入失败/)
  const retry = saveCurrentProject()
  const second = await nextWrite(7)
  assert.notEqual(state().toast?.type, 'success')
  second.ack()
  assert.equal(await retry, true)
  assert.deepEqual(state().toast, { type: 'success', text: '工程已保存' })
})

test('已落盘但回执超时，下一次保存重新核实版本并保留最新编辑', async () => {
  const { state, nextWrite, revision } = editor()
  state().setProjectName('已落盘')
  const save = state().flushPendingSave()
  const first = await nextWrite(7)
  first.reject(new DOMException('timeout', 'TimeoutError'))
  assert.equal(await save, false)
  assert.match(state().saveError, /超时/)
  assert.equal(revision(), 7)
  state().setProjectName('继续编辑')
  const retry = state().flushPendingSave()
  const second = await nextWrite(7)
  second.reply({ conflict: { ...first.body, revision: 8 } })
  const latest = await nextWrite(8)
  assert.equal(latest.body.name, '继续编辑')
  latest.ack()
  assert.equal(await retry, true)
  assert.equal(revision(), 9)
})

test('后台字幕和配音连续写入，保存过程中继续改名和改字，最后一次回执包含全部结果', async () => {
  const { state, statuses, nextWrite, timers, revision } = editor()
  const base = structuredClone(state().project)
  const subtitles = [...base.subtitles, { id: 'worker-subtitle', text: '转写' }]
  const voices = [{ id: 'worker-voice', name: '配音', duration: 2, timeline_start: 0 }]
  state().setProjectName('提交时')
  const save = state().flushPendingSave()
  const first = await nextWrite(7)
  state().setProjectName('第一次改名')
  first.reply({ conflict: { ...base, revision: 8, subtitles } })
  const retry = await nextWrite(8)
  assert.deepEqual(retry.body.subtitles, subtitles)
  state().updateSubtitleText('original', '手改')
  retry.reply({ conflict: { ...base, revision: 9, subtitles, voiceover_clips: voices } })
  const merged = await nextWrite(9)
  assert.deepEqual(merged.body.voiceover_clips, voices)
  merged.ack()
  const current = await nextWrite(10)
  assert.equal(current.body.name, '第一次改名')
  state().setProjectName('最终名称')
  assert.equal(state().flushPendingSave(), save)
  current.ack()
  const last = await nextWrite(11)
  assert.equal(statuses.includes('saved'), false)
  assert.equal(last.body.name, '最终名称')
  assert.deepEqual(last.body.subtitles, [{ id: 'original', text: '手改' }, subtitles[1]])
  assert.deepEqual(last.body.voiceover_clips, voices)
  last.ack()
  assert.equal(await save, true)
  assert.equal(revision(), 12)
  assert.equal(state().saveStatus, 'saved')
  assert.equal(state().project.name, last.body.name)
  assert.deepEqual(state().project.subtitles, last.body.subtitles)
  assert.deepEqual(state().project.voiceover_clips, voices)
  assert.equal([...timers.values()].includes(600), false)
})

test('解决保存冲突后，撤销和重做帧率都不会误删后台字幕', async () => {
  const { state, nextWrite } = editor()
  const base = state().project
  const subtitles = [...base.subtitles, { id: 'worker', text: '后台字幕' }]
  state().setProjectFps(30)
  state().setProjectFps(60)
  // At the time of the conflict, both the undo and redo stacks have entries.
  state().undo()
  const save = state().flushPendingSave()
  const first = await nextWrite(7)
  assert.equal(first.body.fps, 30)
  first.reply({ conflict: { ...base, revision: 8, subtitles } })
  const merged = await nextWrite(8)
  assert.deepEqual(merged.body.subtitles, subtitles)
  merged.ack()
  assert.equal(await save, true)

  for (const [action, version, fps] of [['undo', 9, 25], ['redo', 10, 30], ['redo', 11, 60]]) {
    state()[action]()
    const saving = state().flushPendingSave()
    const pending = await nextWrite(version)
    assert.equal(pending.body.fps, fps)
    assert.deepEqual(pending.body.subtitles, subtitles)
    pending.ack()
    assert.equal(await saving, true)
  }
})

test('已删除的旧序列不会让当前序列的保存失败，撤销快照和标签同步处理', async () => {
  const { state, nextWrite } = editor()
  state().createSequence('临时版本')
  const deletedId = state().project.active_sequence_id
  state().switchSequence('main')
  const setup = state().flushPendingSave()
  const version = await nextWrite(7)
  version.ack()
  assert.equal(await setup, true)
  const { project, past } = state()
  assert.ok(past.some(entry => entry.active_sequence_id === deletedId))
  state().setProjectFps(60)
  const save = state().flushPendingSave()
  const pending = await nextWrite(8)
  pending.reply({ conflict: {
    ...project, revision: 9, sequences: project.sequences.filter(seq => seq.id !== deletedId),
  } })
  const merged = await nextWrite(9)
  assert.equal(merged.body.fps, 60)
  assert.ok(!merged.body.sequences.some(seq => seq.id === deletedId))
  merged.ack()
  assert.equal(await save, true)
  assert.ok(!state().past.some(entry => entry.active_sequence_id === deletedId))
  assert.equal(state().historyLabels.length, state().past.length)
})

test('后台更新晚到时，保留刚输入的名字并拒绝旧版或其他工程的回执', async () => {
  const { state, nextWrite } = editor()
  const initial = state().project
  const project = { ...initial, revision: 8, assets: [{ id: 'new' }] }
  state().setProjectName('新标题')
  assert.equal(state().setProjectFromServer(project), false)
  assert.equal(state().project.name, '新标题')
  const save = state().flushPendingSave()
  const pending = await nextWrite(7)
  pending.reply({ conflict: project })
  const merged = await nextWrite(8)
  assert.deepEqual(merged.body.assets, project.assets)
  assert.equal(merged.body.name, '新标题')
  merged.ack()
  assert.equal(await save, true)
  assert.equal(state().setProjectFromServer(project), false)
  assert.equal(state().setProjectFromServer({ ...project, id: 'other', revision: 10 }), false)
  assert.equal(state().project.name, '新标题')
})

test('拒绝工程不匹配、版本缺失、未递增或无效的保存回执', async () => {
  for (const ack of [{ id: 'other', revision: 8 }, {}, { revision: 7 }, { revision: 6 }, { revision: 8.5 }]) {
    const { state, nextWrite, revision } = editor()
    state().setProjectName('待确认')
    const save = state().flushPendingSave()
    const req = await nextWrite(7)
    const { revision: _, ...body } = req.body
    req.reply({ ...body, ...ack })
    assert.equal(await save, false)
    assert.equal(state().saveStatus, 'error')
    assert.ok(state().saveError)
    assert.equal(revision(), 7)
    assert.equal(state().project.name, '待确认')
  }
})

test('即使工程号和版本正确，也不能接受内容缺失的回执或用它重试冲突', async () => {
  const partial = { id: 'test', revision: 8 }
  for (const response of [partial, { conflict: partial }]) {
    const { state, nextWrite, revision, requests } = editor()
    state().setProjectName('本地编辑')
    const save = state().flushPendingSave()
    const first = await nextWrite(7)
    first.reply(response)
    await setImmediate()
    assert.equal(requests.length, 0)
    assert.equal(await save, false)
    assert.equal(state().saveStatus, 'error')
    assert.equal(revision(), 7)
    const retry = state().flushPendingSave()
    const second = await nextWrite(7)
    assert.equal(second.body.name, '本地编辑')
    second.ack()
    assert.equal(await retry, true)
  }
})

test('未保存时不能切换或新建工程，失败后保留当前页面与编辑', async () => {
  const { state, nextWrite, requests } = editor()
  state().setProjectName('不能丢')
  for (const open of [() => state().openProject('another'), () => state().createProject('新建')]) {
    const opening = open()
    const pending = await nextWrite(7)
    pending.reply({ detail: '磁盘写入失败' }, 500)
    await opening
    assert.equal(requests.length, 0)
    assert.equal(state().saveStatus, 'error')
    assert.equal(state().toast?.type, 'error')
    assert.equal(state().project.id, 'test')
    assert.equal(state().project.name, '不能丢')
  }
})

test('切换或新建工程的网络请求尚未结束时，不能覆盖这期间产生的新编辑', async () => {
  for (const create of [false, true]) {
    const { state, requests, nextWrite } = editor()
    const opening = create ? state().createProject('新工程') : state().openProject('other')
    await setImmediate()
    const remote = requests.shift()
    assert.equal(remote.url, create ? '/api/projects' : '/api/projects/other')
    remote.reply({ ...state().project, id: 'other', name: '新工程' })
    await setImmediate()
    const list = requests.shift()
    assert.equal(list.url, create ? '/api/projects' : '/api/tasks?project_id=other')
    state().setProjectName('加载期间的编辑')
    list.reply([])
    await opening
    assert.equal(state().project.id, 'test')
    assert.equal(state().project.name, '加载期间的编辑')
    assert.equal(state().saveStatus, 'dirty')
    const save = state().flushPendingSave()
    const pending = await nextWrite(7)
    assert.equal(pending.body.name, '加载期间的编辑')
    pending.ack()
    assert.equal(await save, true)
  }
})
