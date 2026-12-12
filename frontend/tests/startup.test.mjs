import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  stdin: { resolveDir: fileURLToPath(new URL('../src', import.meta.url)),
    contents: "export * from './store/editorStore'; export * from './utils/engineStartup'" },
  format: 'cjs', platform: 'node', bundle: true, write: false,
})
const load = compileFunction(bundle.outputFiles[0].text, ['module', 'exports', 'window', 'fetch'])
function start(fetch) {
  const module = { exports: {} }
  load(module, module.exports, { addEventListener() {}, setTimeout(fn) { fn() }, clearTimeout() {} }, fetch)
  return { ...module.exports, state: module.exports.useEditorStore.getState }
}

const engine = { root: 'C:\\剪辑 A\\Studio', status: 'starting' }
const health = { ok: true, projects_dir: 'c:/剪辑 A/Studio/projects' }
const project = { id: 'saved', name: '草稿', revision: 1, clips: [], assets: [], bgm_clips: [] }

test('端口上的引擎必须指向本次安装的工程目录', async () => {
  let n = 0
  const { verifyEngine, waitForEngine } = start(async (url, init) => {
    assert.equal(url, '/api/system/health')
    assert.equal(init.cache, 'no-store')
    if (++n < 3) throw new TypeError('not ready')
    return Response.json(health)
  })
  for (const bad of [null, {}, { ok: false }, { ok: true, projects_dir: 'F:/Studio/projects' },
    { ...health, projects_dir: health.projects_dir + '2' }]) {
    assert.throws(() => verifyEngine(engine, bad), /端口|另一份/)
  }
  verifyEngine({ ...engine, root: '\\\\?\\' + engine.root }, health)
  assert.equal(await waitForEngine(false, async () => engine), engine)
  assert.equal(n, 3)
})

test('缺少文件或 Python 时明确提示，不能向其他服务请求草稿或循环重启', async () => {
  const { waitForEngine } = start(() => assert.fail('unexpected request'))
  for (const status of ['setup', 'incomplete', 'exited', 'failed']) {
    await assert.rejects(() => waitForEngine(false, async () => ({ ...engine, status })),
      error => error.engine.status === status && /Setup-Windows|解压/.test(error.message))
  }
})

test('断线后立即重试，等旧进程退出再启动一次，仍然校验工程目录', async () => {
  for (const outcome of ['ready','exited','wrong-directory']) {
    const calls = []
    const { waitForEngine } = start(async url => {
      assert.equal(url,'/api/system/health')
      if (calls.length < 3 || outcome==='exited') throw new TypeError('offline')
      return Response.json(outcome==='ready' ? health : {ok:true, projects_dir:'X:/Other/projects'})
    })
    const pending = waitForEngine(true, async start => {
      calls.push(start)
      return start ? engine : {...engine,status:'exited'}
    })
    if (outcome === 'ready') assert.equal(await pending,engine)
    else await assert.rejects(pending, outcome==='exited' ? /Setup-Windows/ : /另一份/)
    assert.deepEqual(calls,outcome==='exited' ? [true,false,true,false] : [true,false,true])
  }
})

test('初次启动共享加载，慢速显卡和字体探测不阻塞编辑，迟来的预设不会覆盖编辑', async () => {
  let calls = 0, resolveGPU, resolvePresets
  const { state, useEditorStore } = start(async (url, options) => {
    if (url === '/api/projects' && options.method === 'POST') {
      calls++
      return Response.json(project)
    }
    if (url === '/api/system/info') return new Promise(resolve => { resolveGPU = resolve })
    if (url === '/api/system/fonts') throw new Error('unavailable')
    if (url === '/api/presets') return new Promise(resolve => { resolvePresets = resolve })
    return Response.json([])
  })
  const boot = state().bootstrap()
  assert.equal(boot, state().bootstrap())
  await boot
  assert.equal(state().startup, 'ready')
  assert.equal(state().project.id, 'saved')
  assert.equal(state().systemInfo, null)
  useEditorStore.setState({ userPresets: { glossary_terms: ['新'] } })
  resolveGPU(Response.json({ gpu_name: 'GPU' }))
  resolvePresets(Response.json({ glossary_terms: ['旧'] }))
  await setImmediate()
  assert.deepEqual(state().userPresets.glossary_terms, ['新'])
  assert.equal(state().systemInfo.gpu_name, 'GPU')
  await state().bootstrap()
  assert.equal(calls, 1)
})

test('新建时丢失回执只提示一次，重试先重新列出并打开已创建的草稿', async () => {
  let created = 0
  const { state } = start(async (url, options) => {
    if (url === '/api/projects' && options.method === 'POST') {
      created++
      throw new TypeError('lost response')
    }
    if (url === '/api/projects' && created) return Response.json([project])
    if (url === '/api/projects/saved') return Response.json(project)
    return Response.json([])
  })
  await state().bootstrap()
  assert.equal(state().startup.title, '载入草稿失败')
  assert.equal(created, 1)
  await state().bootstrap()
  assert.equal(state().project.id, 'saved')
  assert.equal(state().startup, 'ready')
  assert.equal(created, 1)
})

test('最近草稿异常时可直接选择其他草稿，列表异常时不创建空白工程', async () => {
  let invalid = true
  const { state } = start(async (url, options) => {
    assert.notEqual(options.method, 'POST')
    if (url === '/api/projects') return Response.json(invalid ? {} : [{ id: 'bad' }, project])
    if (url === '/api/projects/bad') return Response.json({ detail: '草稿有误' }, { status: 400 })
    if (url === '/api/projects/saved') return Response.json(project)
    return Response.json([])
  })
  await state().bootstrap()
  assert.equal(state().startup.title, '载入草稿失败')
  invalid = false
  await state().bootstrap()
  assert.equal(state().startup.message, '草稿有误')
  await state().bootstrap('saved')
  assert.equal(state().project.id, 'saved')
  assert.equal(state().startup, 'ready')
})
