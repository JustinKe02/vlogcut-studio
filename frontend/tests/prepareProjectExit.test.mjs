import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/utils/prepareProjectExit.ts', import.meta.url))],
  format: 'esm', platform: 'browser', bundle: true, write: false,
})
const { prepareProjectExit, TaskCheckError } =
  await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

function editor() {
  const controller = new AbortController()
  const events = []
  const state = {
    project: { id: 'draft' }, saveStatus: 'dirty',
    async flushPendingSave() {
      events.push('write')
      state.saveStatus = 'saved'
      return true
    },
  }
  const close = (jobs, discard) => prepareProjectExit(() => state, jobs, tasks => {
    if (tasks.length) events.push(tasks[0].title)
  }, controller.signal, async () => { events.push('wait') }, discard)
  return { state, events, controller, close }
}

test('放弃修改只针对明确确认的失败快照，仍需等待任务且不能把状态伪装成已保存', async () => {
  const { state, close, events } = editor()
  state.saveStatus = 'error'
  let polls = 0
  assert.equal(await close(async () => ++polls === 1 ? [{title: '配音'}] : [], state.project), true)
  assert.deepEqual(events, ['配音', 'wait'])
  assert.equal(state.saveStatus, 'error')
  await assert.rejects(close(async () => {
    state.project = { ...state.project, name: '新的编辑' }
    return []
  }, state.project), /工程已有变化/)
  assert.deepEqual(events, ['配音', 'wait'])
})

test('写盘失败不确认退出，保留错误原因，再次关窗可以恢复', async () => {
  const { close, state } = editor()
  const save = state.flushPendingSave
  state.flushPendingSave = async () => {
    state.saveError = '磁盘空间不足'
    state.saveStatus = 'error'
    return false
  }
  await assert.rejects(close(assert.fail), /磁盘空间不足/)
  state.flushPendingSave = save
  assert.equal(await close(async () => []), true)
})

test('退出跨工程等待，最后一次任务查询期间的新编辑也需写盘', async () => {
  const { close, state, events } = editor()
  let polls = 0
  assert.equal(await close(async () => {
    if (++polls === 1) return [{ project_id: 'other', title: '另一草稿转写' }]
    if (polls === 2) state.saveStatus = 'dirty'
    return []
  }), true)
  assert.equal(polls, 3)
  assert.deepEqual(events, ['write', '另一草稿转写', 'wait', 'write'])
})

test('返回编辑后，迟到的任务查询结果不能继续退出', async () => {
  const { controller, close } = editor()
  assert.equal(await close(async () => {
    controller.abort()
    return []
  }), false)
})

test('任务查询失败和切换工程都不能自动确认退出', async () => {
  const { state, close } = editor()
  await assert.rejects(close(async () => { throw new Error('timeout') }), TaskCheckError)
  await assert.rejects(close(async () => null), TaskCheckError)
  await assert.rejects(close(async () => {
    state.project = { id: 'new' }
    return []
  }), /工程已切换/)
})
