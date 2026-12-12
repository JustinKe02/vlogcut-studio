import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const result = await build({
  entryPoints: [fileURLToPath(new URL('../src/utils/desktopClose.ts', import.meta.url))],
  format: 'esm', platform: 'browser', bundle: true, write: false,
})
const { installDesktopCloseGuard, requestDesktopClose } =
  await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))

// Use the installed Tauri JS API. Only the native IPC endpoints are simulated.
function desktop(t, prepare, pending = false) {
  let listener
  const errors = []
  const replies = []
  globalThis.window = {
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => { listener = undefined } },
    __TAURI_INTERNALS__: {
      transformCallback: fn => fn,
      async invoke(command, args) {
        switch (command) {
          case 'plugin:event|listen':
            assert.equal(args.event, 'vlogcut:close-requested')
            assert.equal(args.target.label, 'main')
            listener = args.handler
            return 1
          case 'plugin:event|unlisten': return
          case 'pending_desktop_close': return pending
          case 'request_desktop_close':
            pending = true
            void listener?.()
            return
          case 'resolve_desktop_close':
            assert.ok(pending)
            pending = false
            replies.push(args.approved)
            return
          default: assert.fail(command)
        }
      },
    },
  }
  const dispose = installDesktopCloseGuard(prepare, err => errors.push(err))
  t.after(() => {
    dispose()
    delete globalThis.window
  })
  return { replies, errors, dispose }
}

test('关闭时等待保存回执，重复点击只保存一次', async t => {
  let finish
  let runs = 0
  const { replies, errors } = desktop(t, () => {
    runs++
    return new Promise(resolve => { finish = resolve })
  })
  await setImmediate()
  await requestDesktopClose()
  await requestDesktopClose()
  assert.equal(runs, 1)
  assert.deepEqual(replies, [])
  finish(true)
  await setImmediate()
  await requestDesktopClose()
  assert.deepEqual(replies, [true])
  assert.deepEqual(errors, [])
})

test('启动期间请求关闭可在就绪后处理，取消或保存失败后仍能重试', async t => {
  let runs = 0
  const { replies, errors } = desktop(t, async () => {
    if (++runs === 1) return false
    if (runs === 2) throw new Error('写盘失败')
    return true
  }, true)
  await setImmediate()
  assert.deepEqual(replies, [false])
  await requestDesktopClose()
  await setImmediate()
  assert.equal(errors[0]?.message, '写盘失败')
  assert.deepEqual(replies, [false, false])
  await requestDesktopClose()
  await setImmediate()
  assert.deepEqual(replies, [false, false, true])
})

test('卸载后延迟到达的保存结果不能关闭窗口', async t => {
  let finish
  const { dispose, replies } = desktop(t, () => new Promise(resolve => { finish = resolve }))
  await setImmediate()
  await requestDesktopClose()
  dispose()
  finish(true)
  await setImmediate()
  assert.deepEqual(replies, [])
})

test('浏览器环境不触发桌面保存或关闭', async () => {
  const dispose = installDesktopCloseGuard(assert.fail, assert.fail)
  await requestDesktopClose()
  dispose()
})
