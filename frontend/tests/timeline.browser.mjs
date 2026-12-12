// Run from frontend via npm run test:editor. Optional substring filter: npm run test:editor -- drag
// Use CHROME for a custom Chromium path and VLOGCUT_PYTHON for an interpreter with backend dependencies.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const frontend = resolve(fileURLToPath(new URL('../', import.meta.url)))
const root = resolve(frontend, '..')
const localPython = join(root, '.conda_env', process.platform === 'win32' ? 'python.exe' : 'bin/python')
const python =
  process.env.VLOGCUT_PYTHON ||
  (existsSync(localPython) ? localPython : process.platform === 'win32' ? 'python' : 'python3')

// Only use model defaults. No project files, running services or user media are needed.
const fixture = JSON.parse(
  execFileSync(
    python,
    [
      '-B',
      '-c',
      `
import json
from backend.models import ProjectState, MediaAsset, TimelineClip, SubtitleSegment, BgmClip
p = ProjectState(id='editor-lab', name='EDITOR TEST', created_at='2026-01-01', updated_at='2026-01-01', fps=25,
    assets=[MediaAsset(id=k, name=k+'.mp4', source_path='mock-only', duration=4, fps=50, proxy_status='done') for k in 'ABCD'],
    clips=[TimelineClip(id=k, asset_id=k, timeline_start=i*4, source_end=4) for i,k in enumerate('ABC')] +
          [TimelineClip(id='overlay', asset_id='D', track='V2', source_end=2,timeline_start=1)],
    subtitles=[SubtitleSegment(id='sub',text='TEST',source_start=1,source_end=3,timeline_start=1,timeline_end=3)],
    bgm_clips=[BgmClip(id='bgm', name='bgm', file_path='mock-only',audio_url='',duration=3,source_end=3,timeline_start=0.5)])
print(json.dumps(p.model_dump(), ensure_ascii=True))
`,
    ],
    { cwd: root, encoding: 'utf8', windowsHide: true },
  ),
)
process.chdir(frontend)
const tempRoot = resolve(tmpdir())
const tmp = await mkdtemp(join(tempRoot, 'vlogcut-editor-'))
let server
let browser
const errors = []
let failures = 0
let count = 0
try {
  // Disable the development proxy. Also intercept the whole API and WebSocket surface in the browser.
  server = await createServer({
    root: frontend,
    configFile: false,
    cacheDir: join(tmp, 'vite-cache'),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 5193, hmr: false, watch: null, proxy: {} },
  })
  await server.listen()
  const origin = new URL(server.resolvedUrls.local[0]).origin
  if (process.env.CHROME) browser = await chromium.launch({ executablePath: process.env.CHROME })
  else if (existsSync(chromium.executablePath())) browser = await chromium.launch()
  else {
    try {
      browser = await chromium.launch({ channel: 'chrome' })
    } catch {
      browser = await chromium.launch({ channel: 'msedge' })
    }
  }
  const page = await browser.newPage({ viewport: { width: 1728, height: 1230 }, locale: 'zh-CN' })
  page.setDefaultTimeout(3500)
  page.on('pageerror', (error) => {
    if (errors.length < 6) errors.push(String(error.stack || error))
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error' && process.env.VERBOSE) console.error(msg.text().slice(0, 280))
  })
  const apiCalls = []
  await page.routeWebSocket('**/*', () => {})
  await page.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const path = url.pathname
    apiCalls.push(request.method() + ' ' + path)
    if (path === '/api/projects/editor-lab' && request.method() === 'PUT') {
      const revision = Number(url.searchParams.get('expected_revision')) + 1
      return route.fulfill({ json: { ...request.postDataJSON(), revision } })
    }
    const data = {
      '/api/system/info': { gpu_name: 'Test', nvenc_h264: false, projects_dir: 'mock-only' },
      '/api/system/fonts': { fonts: [] },
      '/api/sfx': { items: [] },
      '/api/presets': { glossary_terms: [], video_presets: [], subtitle_presets: [] },
      '/api/projects': [{ id: fixture.id, name: fixture.name }],
      '/api/projects/editor-lab': fixture,
    }
    if (path.endsWith('/extract-audio')) return route.fulfill({ json: { project: fixture, audio_clip: {} } })
    return route.fulfill({ json: data[path] ?? [] })
  })
  await page.goto(origin, { timeout: 30000 })
  await page.waitForSelector('.tl-scroll [data-video-lane="V1"] .tl-clip', { timeout: 18000 })
  await page.evaluate(async () => {
    window.ed = (await import('/src/store/editorStore.ts')).useEditorStore
    window.initial = window.ed.getState()
  })
  // Local generated fixtures only. Every test gets fresh undo stacks and project data.
  const reset = async (override = {}) => {
    assert.ok(await page.evaluate(() => window.ed.getState().flushPendingSave()))
    apiCalls.length = 0
    await page.mouse.move(80, 60)
    await page.evaluate(
      ({ fixture, override }) => {
        document.activeElement?.blur()
        window.ed.setState({
          ...window.initial,
          project: fixture,
          toolMode: 'select',
          previewMode: 'timeline',
          previewFullscreen: false,
          showDisabledClips: false,
          selectedClipId: 'A',
          selectedClipIds: ['A'],
          pxPerSec: 80,
          playhead: 2,
          skimmerTime: null,
          skimmerEnabled: false,
          snapEnabled: false,
          linkEnabled: false,
          magnetEnabled: true,
          trackLocks: {},
          past: [],
          future: [],
          toast: null,
          saveStatus: 'saved',
          ...override,
        })
        document.querySelector('.tl-scroll')?.scrollTo(0, 0)
      },
      { fixture, override },
    )
    await settle()
  }
  const settle = async () =>
    page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)))),
    )
  const snapshot = async () =>
    page.evaluate(() => {
      const s = window.ed.getState()
      return {
        mode: s.previewMode,
        tool: s.toolMode,
        playhead: s.playhead,
        skim: s.skimmerTime,
        enabled: [s.magnetEnabled, s.snapEnabled, s.linkEnabled, s.skimmerEnabled, s.previewFullscreen],
        selection: [s.selectedClipIds, s.selectedSubtitleIds, s.selectedBgmIds],
        main: s.project.clips
          .filter((c) => c.track === 'V1')
          .map((c) => [c.id, c.timeline_start, c.source_start, c.source_end]),
        overlay: s.project.clips
          .filter((c) => c.track === 'V2')
          .map((c) => [c.id, c.timeline_start, c.source_start, c.source_end]),
        subs: s.project.subtitles.map((c) => [c.id, c.timeline_start, c.timeline_end]),
        music: s.project.bgm_clips.map((c) => [c.id, c.timeline_start, c.source_start, c.source_end]),
        range: [s.timelineIn, s.timelineOut],
        source: [s.sourcePlayhead, s.sourceIn, s.sourceOut],
        undo: s.past.length,
        redo: s.future.length,
        toast: s.toast?.text,
      }
    })
  const press = async (key) => {
    await page.keyboard.press(key)
    await settle()
  }
  const point = async (lane, time, y = 0.5) => {
    const r = await page
      .locator(lane === 'ruler' ? '.tl-ruler' : '.tl-scroll [data-track-key="' + lane + '"]')
      .first()
      .boundingBox()
    if (!r) throw new Error('Missing lane ' + lane)
    return [Math.round(r.x + time * 80), Math.round(r.y + r.height * y)]
  }
  const drag = async (from, to, steps = 12) => {
    await page.mouse.move(...from)
    await page.mouse.down()
    await settle()
    await page.mouse.move(...to, { steps })
    await page.mouse.up()
    await settle()
  }
  const dragAsset = async (track, time) => {
    const rect = await page.locator('.vc-thumb').nth(3).boundingBox()
    await drag([rect.x + 20, rect.y + 28], await point(track, time), 25)
  }
  const test = async (name, fn, override) => {
    if (process.argv[2] && !name.includes(process.argv[2])) return
    count++
    try {
      await reset(override)
      await fn()
      console.log('PASS', name)
    } catch (error) {
      failures++
      console.log('FAIL', name, error.message.slice(0, 300), JSON.stringify(await snapshot().catch(() => '')))
      await page.screenshot({ path: join(tmp, 'failed-' + name + '.png') }).catch(() => {})
    }
  }
  assert.ok(apiCalls.includes('GET /api/projects/editor-lab'))
  await test('keys-open-no-implicit-selection', async () => {
    await page.evaluate(() => window.ed.getState().openProject('editor-lab'))
    assert.deepEqual((await snapshot()).selection, [[], [], []])
    await press('Delete')
    assert.equal((await snapshot()).main.length, 3)
    await page.evaluate(() => window.ed.getState().setPlayhead(6))
    await press('Control+b')
    assert.equal((await snapshot()).main.length, 4)
    assert.deepEqual((await snapshot()).main[1], ['B', 4, 0, 2])
  })
  await test('keys-split-undo-redo', async () => {
    await press('Control+b')
    let s = await snapshot()
    assert.equal(s.main.length, 4)
    assert.deepEqual(
      s.main.slice(0, 2).map((row) => row.slice(1)),
      [
        [0, 0, 2],
        [2, 2, 4],
      ],
    )
    assert.equal(s.undo, 1)
    await press('Control+z')
    s = await snapshot()
    assert.equal(s.main.length, 3)
    await press('Control+Shift+z')
    assert.equal((await snapshot()).main.length, 4)
  })
  await test(
    'keys-all-tracks-lock',
    async () => {
      await press('Control+Shift+b')
      let s = await snapshot()
      assert.deepEqual(
        [s.main.length, s.overlay.length, s.subs.length, s.music.length, s.undo],
        [4, 2, 2, 1, 1],
      )
      await press('Control+z')
      assert.equal((await snapshot()).subs.length, 1)
    },
    { trackLocks: { A1: true } },
  )
  await test(
    'keys-wrong-selection',
    async () => {
      await press('q')
      await press('Control+b')
      assert.equal((await snapshot()).undo, 0)
    },
    { selectedClipId: 'B', selectedClipIds: ['B'] },
  )
  await test('keys-clip-trim', async () => {
    await page.mouse.click(...(await point('V2', 1.6)))
    await press('q')
    let s = await snapshot()
    assert.deepEqual(s.overlay[0], ['overlay', 2, 1, 2])
    assert.deepEqual(s.main[0], ['A', 0, 0, 4])
  })
  await test('keys-skim', async () => {
    await press('s')
    await page.mouse.move(...(await point('V1', 1)))
    await settle()
    assert.equal((await snapshot()).skim, 1)
    await press('Control+b')
    assert.equal((await snapshot()).main[0][3], 1)
  })
  await test('keys-options', async () => {
    for (const key of ['p', 'n', 'Backquote', 's', 'Control+Shift+f']) await press(key)
    assert.deepEqual((await snapshot()).enabled, [false, true, true, true, true])
    await press('Escape')
    assert.equal((await snapshot()).enabled[4], false)
    await press('x')
    assert.deepEqual((await snapshot()).range, [0, 4])
    await press('Alt+x')
    assert.deepEqual((await snapshot()).range, [null, null])
  })
  await test('keys-copy-cut-paste', async () => {
    await press('Control+x')
    const cut = await snapshot()
    assert.deepEqual(
      cut.main.map((c) => c[0]),
      ['B', 'C'],
    )
    await press('Home')
    await press('Control+v')
    const pasted = await snapshot()
    assert.deepEqual(
      pasted.main.map((c) => c[1]),
      [0, 4, 8],
    )
    assert.equal(pasted.undo, 2)
    await press('Control+z')
    assert.deepEqual(
      (await snapshot()).main.map((c) => c[0]),
      ['B', 'C'],
    )
  })
  await test('keys-input-and-help', async () => {
    const search = page.getByRole('textbox', { name: '搜索名称或设备' })
    await search.focus()
    await page.keyboard.type('qwpns')
    await press('Delete')
    assert.equal((await snapshot()).undo, 0)
    await search.fill('')
    await search.blur()
    await press('Shift+/')
    const help = page.getByRole('dialog', { name: '快捷键速查' })
    await help.waitFor({ state: 'visible' })
    await help.getByRole('searchbox').fill('Ctrl+X')
    await help.getByText('剪切选中项').waitFor({ state: 'visible' })
    await press('Escape')
  })
  await test('keys-pretrim-enter', async () => {
    await page.locator('.vc-thumb').first().click()
    await press('Delete')
    assert.equal((await snapshot()).mode, 'source')
    assert.equal((await snapshot()).undo, 0)
    await press('ArrowRight')
    assert.equal((await snapshot()).source[0], 0.02)
    await press('Shift+ArrowRight')
    await press('i')
    await press('Shift+ArrowRight')
    await press('o')
    await press('Enter')
    const s = await snapshot()
    assert.equal(s.main.length, 4)
    assert.deepEqual(s.main.at(-1).slice(2), [1.02, 2.02])
  })
  await test('keys-import-dialog', async () => {
    const picker = page.waitForEvent('filechooser')
    await press('Control+i')
    await (await picker).setFiles([])
  })
  await test('drag-reorder-end', async () => {
    await drag(await point('V1', 1.4), await point('V1', 11.5))
    const s = await snapshot()
    assert.deepEqual(
      s.main.map((c) => c[0]),
      ['B', 'C', 'A'],
    )
    assert.equal(s.undo, 1)
    await press('Control+z')
    assert.deepEqual(
      (await snapshot()).main.map((c) => c[0]),
      ['A', 'B', 'C'],
    )
  })
  await test('drag-free-timeline', async () => {
    await press('p')
    await drag(await point('V1', 10), await point('V1', 12.5))
    const s = await snapshot()
    assert.equal(s.main.find((c) => c[0] === 'C')[1], 10.52)
    assert.equal(s.undo, 2)
  })
  await test('drag-cross-video-track', async () => {
    await drag(await point('V1', 6), await point('V2', 8))
    const s = await snapshot()
    assert.deepEqual(
      s.main.map((c) => c[0]),
      ['A', 'C'],
    )
    assert.equal(s.overlay.find((c) => c[0] === 'B')?.[1], 6)
    assert.equal(s.undo, 1)
  })
  await test('drag-marquee-only-overlay', async () => {
    await drag(await point('V2', 3.75), await point('V2', 1.5))
    assert.deepEqual((await snapshot()).selection, [['overlay'], [], []])
  })
  await test('drag-marquee-multitrack', async () => {
    await drag(await point('T1', 3.75), await point('A1', 1.5))
    const s = await snapshot()
    assert.deepEqual(
      s.selection.map((ids) => ids.sort()),
      [['A', 'overlay'], ['sub'], ['bgm']],
    )
  })
  await test('drag-library-insert', async () => {
    await dragAsset('V1', 3.65)
    const s = await snapshot()
    assert.equal(s.main.length, 4)
    assert.deepEqual(
      s.main.map((c) => c[0]).filter((x) => ['A', 'B', 'C'].includes(x)),
      ['A', 'B', 'C'],
    )
    assert.equal(s.main[2][0], 'B')
    assert.equal(s.undo, 1)
  })
  await test('drag-click-empty', async () => {
    await page.mouse.click(...(await point('V2', 5)))
    await settle()
    const s = await snapshot()
    assert.equal(s.playhead, 5)
    assert.deepEqual(s.selection, [[], [], []])
  })
  await test('keys-audio-extract', async () => {
    await press('Control+Shift+s')
    assert.ok(apiCalls.includes('POST /api/projects/editor-lab/clips/A/extract-audio'))
  })
  await test('keys-razor-once', async () => {
    await press('b')
    await page.mouse.click(...(await point('V1', 1.6)))
    await settle()
    const s = await snapshot()
    assert.deepEqual([s.main.length, s.undo, s.main[0][3]], [4, 1, 1.6])
    assert.deepEqual(s.selection[0], [s.main[1][0]])
    await press('Escape')
    assert.equal((await snapshot()).tool, 'select')
  })
  await test('drag-reorder-middle', async () => {
    await drag(await point('V1', 1.4), await point('V1', 7.5))
    const s = await snapshot()
    assert.deepEqual(
      s.main.map((c) => c[0]),
      ['B', 'A', 'C'],
    )
    assert.equal(s.undo, 1)
  })
  await test('drag-edge-ripple', async () => {
    await drag(await point('V1', 3.95, 0.25), await point('V1', 2.95, 0.25))
    const s = await snapshot()
    assert.equal(s.main[0][3], 3)
    assert.equal(s.main[1][1], 3)
    assert.equal(s.undo, 1)
  })
  await test('drag-edge-left-free', async () => {
    await press('p')
    await drag(await point('V1', 4.05, 0.25), await point('V1', 5.05, 0.25))
    const s = await snapshot()
    assert.deepEqual(s.main[1], ['B', 5, 1, 4])
    assert.equal(s.main[2][1], 8)
    assert.equal(s.undo, 2)
  })
  await test(
    'drag-link-reorder',
    async () => {
      await drag(await point('V1', 1.4), await point('V1', 11.5))
      const s = await snapshot()
      assert.deepEqual(
        s.main.map((c) => c[0]),
        ['B', 'C', 'A'],
      )
      assert.equal(s.overlay[0][1], 9)
      assert.equal(s.subs[0][1], 9)
      assert.equal(s.music[0][1], 8.5)
    },
    { linkEnabled: true },
  )
  await test('drag-additive-click', async () => {
    await page.keyboard.down('Control')
    try {
      await page.mouse.click(...(await point('V2', 1.6)))
      await page.mouse.click(...(await point('T1', 1.6)))
      await page.mouse.click(...(await point('A1', 1.6)))
      await settle()
      const s = await snapshot()
      assert.deepEqual(
        s.selection.map((ids) => ids.sort()),
        [['A', 'overlay'], ['sub'], ['bgm']],
      )
      await page.mouse.click(...(await point('V1', 1.6)))
      await settle()
      assert.deepEqual((await snapshot()).selection, [['overlay'], ['sub'], ['bgm']])
    } finally {
      await page.keyboard.up('Control')
    }
  })
  await test(
    'drag-marquee-locked',
    async () => {
      await drag(await point('T1', 3.75), await point('A1', 1.5))
      const s = await snapshot()
      assert.deepEqual(s.selection, [['A'], ['sub'], []])
    },
    { trackLocks: { V2: true, A1: true } },
  )
  await test(
    'drag-track-locked',
    async () => {
      await drag(await point('V1', 6), await point('V1', 11.5))
      const s = await snapshot()
      assert.deepEqual(
        s.main.map((c) => c[0]),
        ['A', 'B', 'C'],
      )
      assert.equal(s.undo, 0)
    },
    { trackLocks: { V1: true } },
  )
  await test(
    'drag-library-lock',
    async () => {
      await dragAsset('V1', 3.65)
      const s = await snapshot()
      assert.deepEqual(
        s.main.map((c) => c[0]),
        ['A', 'B', 'C'],
      )
      assert.equal(s.undo, 0)
    },
    { trackLocks: { V1: true } },
  )
  await test('drag-library-free', async () => {
    await press('p')
    await dragAsset('V1', 13)
    const s = await snapshot()
    assert.equal(s.main.length, 4)
    assert.equal(s.main.at(-1)[1], 13)
    assert.equal(s.undo, 2)
  })
  await test('drag-library-overlay', async () => {
    await dragAsset('V2', 5)
    const s = await snapshot()
    assert.equal(s.overlay.length, 2)
    assert.equal(s.overlay.at(-1)[1], 5)
    assert.equal(s.undo, 1)
  })
  await test(
    'drag-audio-snap',
    async () => {
      await drag(await point('A1', 1.5), await point('A1', 4.95))
      const s = await snapshot()
      assert.equal(s.music[0][1], 4)
      assert.equal(s.undo, 1)
    },
    { snapEnabled: true },
  )
  await test('drag-audio-trim', async () => {
    await drag(await point('A1', 3.45, 0.7), await point('A1', 2.45, 0.7))
    const s = await snapshot()
    assert.deepEqual(s.music[0].slice(2), [0, 2.02])
    assert.equal(s.undo, 1)
  })
  await test('keys-subtitle-select-lock', async () => {
    await page.mouse.click(...(await point('T1', 1.75)))
    await settle()
    assert.deepEqual((await snapshot()).selection, [[], ['sub'], []])
    await page.evaluate(() => window.ed.getState().toggleTrackLock('T1'))
    await press('Delete')
    assert.equal((await snapshot()).subs.length, 1)
  })
  await test('keys-range-focus-reset', async () => {
    await page.locator('.vc-thumb').first().click()
    await press('ArrowRight')
    await page.mouse.click(...(await point('A1', 1.5)))
    await settle()
    assert.equal((await snapshot()).mode, 'timeline')
    await press('Delete')
    const s = await snapshot()
    assert.equal(s.music.length, 0)
    assert.equal(s.main.length, 3)
  })
  await test('keys-copy-higher-track', async () => {
    await press('Control+c')
    await press('Control+v')
    const s = await snapshot()
    assert.deepEqual(
      s.main.map((c) => c[0]),
      ['A', 'B', 'C'],
    )
    const result = await page.evaluate(() => {
      const state = window.ed.getState()
      const selected = state.project.clips.find((c) => c.id === state.selectedClipId)
      return [selected?.track, selected?.timeline_start, selected?.asset_id]
    })
    assert.deepEqual(result, ['V3', 2, 'A'])
    assert.equal(s.undo, 1)
  })
  await test(
    'keys-copy-free-overlay',
    async () => {
      await press('Control+c')
      await press('Control+v')
      const s = await snapshot()
      assert.deepEqual(
        s.main.map((c) => c[0]),
        ['A', 'B', 'C'],
      )
      assert.equal(s.overlay.length, 2)
      assert.equal(s.overlay.at(-1)[1], 4)
    },
    { playhead: 4 },
  )
  await test('drag-magnetic-group', async () => {
    await page.keyboard.down('Control')
    try {
      await page.mouse.click(...(await point('V1', 5.3)))
    } finally {
      await page.keyboard.up('Control')
    }
    await settle()
    await drag(await point('V1', 1.4), await point('V1', 6))
    const s = await snapshot()
    assert.deepEqual(
      s.main.map((c) => c[0]),
      ['C', 'A', 'B'],
    )
    assert.equal(s.enabled[0], true)
    assert.equal(s.undo, 1)
  })
  await test('drag-magnetic-multitrack', async () => {
    await drag(await point('T1', 3.75), await point('A1', 1.5))
    await drag(await point('V1', 1.25), await point('V1', 6.1))
    const s = await snapshot()
    assert.deepEqual(
      s.main.map((c) => c[0]),
      ['B', 'A', 'C'],
    )
    assert.equal(s.enabled[0], true)
    assert.equal(s.overlay[0][1], 5)
    assert.equal(s.subs[0][1], 5)
    assert.equal(s.music[0][1], 4.5)
    assert.equal(s.undo, 1)
  })
  await test('drag-free-roundtrip', async () => {
    await press('p')
    const from = await point('V1', 1.4)
    const to = await point('V1', 3.4)
    await page.mouse.move(...from)
    await page.mouse.down()
    await settle()
    await page.mouse.move(...to, { steps: 8 })
    await page.mouse.move(...from, { steps: 8 })
    await page.mouse.up()
    await settle()
    const s = await snapshot()
    assert.deepEqual(
      s.main.map((c) => c[1]),
      [0, 4, 8],
    )
  })
  await test('drag-magnetic-noop', async () => {
    await drag(await point('V1', 1.4), await point('V1', 1.8))
    const s = await snapshot()
    assert.deepEqual(
      s.main.map((c) => c[1]),
      [0, 4, 8],
    )
    assert.equal(s.undo, 0)
  })
  await test('keys-save', async () => {
    await press('Control+b')
    await press('Control+s')
    await page.waitForFunction(() => window.ed.getState().saveStatus === 'saved')
    const s = await snapshot()
    assert.equal(s.toast, '工程已保存')
  })
  await test('keys-source-cover', async () => {
    await page.locator('.vc-thumb').first().click()
    await press('Shift+ArrowRight')
    await press('i')
    await press('Shift+ArrowRight')
    await press('o')
    await press('Alt+x')
    const s = await snapshot()
    assert.deepEqual(s.source.slice(1), [0, 4])
    assert.deepEqual(s.range, [null, null])
    await press('Escape')
    assert.equal((await snapshot()).mode, 'timeline')
  })
  await test('keys-primary-edit-undo', async () => {
    await press('q')
    let s = await snapshot()
    assert.deepEqual(
      s.main.map((c) => c[1]),
      [0, 2, 6],
    )
    assert.equal(s.playhead, 0)
    await press('Control+z')
    await page.mouse.click(...(await point('ruler', 2)))
    await press('w')
    s = await snapshot()
    assert.deepEqual(s.main[0], ['A', 0, 0, 2])
    assert.deepEqual(
      s.main.map((c) => c[1]),
      [0, 2, 6],
    )
    await press('Control+z')
    assert.deepEqual(
      (await snapshot()).main.map((c) => c[1]),
      [0, 4, 8],
    )
  })
  await test('keys-blank-ruler-dismiss', async () => {
    await page.mouse.click(...(await point('V2', 9)))
    await settle()
    await press('Control+b')
    const s = await snapshot()
    assert.equal(s.main.length, 4)
    assert.deepEqual(s.main[2], ['C', 8, 0, 1])
  })
  await test(
    'keys-delete-link',
    async () => {
      await press('Delete')
      let s = await snapshot()
      assert.deepEqual([s.main.length, s.overlay.length, s.subs.length, s.music.length], [2, 0, 0, 0])
      await press('Control+z')
      s = await snapshot()
      assert.deepEqual([s.main.length, s.overlay.length, s.subs.length, s.music.length], [3, 1, 1, 1])
    },
    { linkEnabled: true },
  )
  await test(
    'keys-locked-source',
    async () => {
      await press('Control+b')
      await press('q')
      await press('Delete')
      const s = await snapshot()
      assert.equal(s.undo, 0)
      assert.equal(s.main.length, 3)
    },
    { trackLocks: { V1: true } },
  )
  await test(
    'keys-delete-link-options',
    async () => {
      await page.getByRole('button', { name: '联动设置' }).click()
      const music = page.getByRole('checkbox', { name: '音乐', exact: true })
      const sound = page.getByRole('checkbox', { name: '音效与分离音频', exact: true })
      await music.uncheck()
      await sound.uncheck()
      assert.equal(await music.isChecked(), false)
      assert.equal(await sound.isChecked(), false)
      await page.mouse.click(...(await point('V1', 1.25)))
      await press('Delete')
      const s = await snapshot()
      assert.deepEqual([s.main.length, s.overlay.length, s.subs.length], [2, 0, 0])
      assert.deepEqual(s.music, [
        ['bgm', 0.5, 0, 3],
        ['sound', 1, 0, 1],
      ])
      await press('Control+z')
      assert.deepEqual(
        (await snapshot()).main.map((c) => c[0]),
        ['A', 'B', 'C'],
      )
    },
    {
      linkEnabled: true,
      project: {
        ...fixture,
        bgm_clips: [
          ...fixture.bgm_clips,
          {
            ...fixture.bgm_clips[0],
            kind: 'sfx',
            track_index: 1,
            id: 'sound',
            timeline_start: 1,
            source_end: 1,
          },
        ],
      },
    },
  )
  await test('drag-alt-copy-video', async () => {
    await page.keyboard.down('Alt')
    try { await drag(await point('V1', 1.5), await point('V2', 5.5)) }
    finally { await page.keyboard.up('Alt') }
    const s = await snapshot()
    assert.deepEqual(s.main.map(c => c[0]), ['A', 'B', 'C'])
    assert.deepEqual(s.overlay.at(-1).slice(1), [4, 0, 4])
    assert.equal(s.undo, 1)
    await press('Control+z')
    assert.equal((await snapshot()).overlay.length, 1)
  })
  await test('menu-paste-to-track', async () => {
    await press('Control+c')
    await page.mouse.click(...await point('V2', 5), { button: 'right' })
    await page.getByRole('button', { name: '粘贴到此处' }).click()
    const s = await snapshot()
    assert.deepEqual(s.overlay.at(-1).slice(1), [5, 0, 4])
    assert.equal(s.undo, 1)
  })
  await test('menu-close-main-gap', async () => {
    await press('p')
    await page.mouse.click(...await point('V1', 6))
    await press('Delete')
    await page.mouse.click(...await point('V1', 6), { button: 'right' })
    await page.getByRole('button', { name: '删除主轨空隙' }).click()
    const s = await snapshot()
    assert.deepEqual(s.main.map(c => c[1]), [0, 4])
    assert.equal(s.enabled[0], false)
    await press('Control+z')
    assert.deepEqual((await snapshot()).main.map(c => c[1]), [0, 8])
  })
  if (!count) throw new Error('No matching editor tests: ' + process.argv[2])
  if (errors.length) console.error(errors)
  console.log('UI cases:', count, 'failures:', failures, 'browser errors:', errors.length)
  if (failures || errors.length) process.exitCode = 1
} catch (error) {
  console.error(error, errors)
  process.exitCode = 1
} finally {
  await browser?.close()
  await server?.close()
  if (process.exitCode) console.error('Editor test artifacts:', tmp)
  else if (dirname(tmp) === tempRoot && basename(tmp).startsWith('vlogcut-editor-')) {
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 })
  }
}
