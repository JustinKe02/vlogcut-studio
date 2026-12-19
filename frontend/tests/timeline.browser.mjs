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
  const deliveryRequests = []
  const speechRequests = []
  await page.routeWebSocket('**/*', () => {})
  await page.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const path = url.pathname
    apiCalls.push(request.method() + ' ' + path)
    if (path === '/api/projects/editor-lab/transcribe') {
      speechRequests.push(request.postDataJSON())
      return route.fulfill({ json: {
        id: 'asr-clip', project_id: fixture.id, kind: 'transcribe', status: 'queued',
        title: '识别片段字幕', progress: 0, updated_at: 1,
      } })
    }
    if (path === '/api/system/text-mask') {
      const data = execFileSync(python, ['-B', '-c',
        'from tests.helpers import *\nfrom models import MaskSettings\nfrom services.pen_mask import preview_text\nimport base64\nb,w,h=preview_text(MaskSettings.model_validate_json(sys.stdin.buffer.read()))\nprint(json.dumps(dict(png=base64.b64encode(b).decode(),width=w,height=h)))'],
        {cwd:root, windowsHide:true, input:request.postData(), maxBuffer:4*1024*1024})
      return route.fulfill({ json: JSON.parse(data) })
    }
    if (path.startsWith('/api/projects/editor-lab/export/')) {
      deliveryRequests.push({ path, data:request.postDataJSON() })
      if (path.endsWith('/captions')) return route.fulfill({ json:{
        count:1, missing_translations:0, files:request.postDataJSON().formats.map(format=>({
          format,track_index:0,name:'clip.'+format,count:1,path:'clip.'+format,url:'/api/projects/editor-lab/files/exports/clip.'+format,
        })),
      }})
      const options = request.postDataJSON().options
      if (path.endsWith('/preflight-sequences')) return route.fulfill({ json:
        request.postDataJSON().project.sequences.map(s=>({
          id:s.id, sequence:s.name, aspect:s.aspect_ratio, duration:12,
          dimensions:s.aspect_ratio==='1:1' ? (options.resolution==='4k' ? '2160×2160' : '1080×1080') : '1080×1350',
          estimated_bytes:12000000,temp_bytes:300000,available_bytes:120000000000,
          errors:s.id==='seq_main' ? ['原片缺失，请重连'] : [],warnings:[],
        }))
      })
      if (path.endsWith('/preflight')) return route.fulfill({ json: {
        duration:options.range_start == null ? 12 : options.range_end-options.range_start,
        aspect:'16:9', dimensions:options.resolution === '4k' ? '3840×2160' : '1920×1080', estimated_bytes:12000000,
        temp_bytes:300000, tracks:['V1','T1','A1'], free_gb:120, errors:[], warnings:[],
      }})
      return route.fulfill({ json:{ id:'test-export', kind:'export_mp4', status:'queued', progress:0, title:'导出' }})
    }
    if (path === '/api/projects/editor-lab' && request.method() === 'PUT') {
      const revision = Number(url.searchParams.get('expected_revision')) + 1
      return route.fulfill({ json: { ...request.postDataJSON(), revision } })
    }
    const data = {
      '/api/system/info': { gpu_name: 'Test', nvenc_h264: false, projects_dir: 'mock-only' },
      '/api/system/fonts': { fonts: [] },
      '/api/models/offline-status': { whisper_small_cached: true, whisper_medium_cached: false, whisper_large_cached: false },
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
      deliveryRequests.length = 0
      speechRequests.length = 0
      await fn()
      console.log('PASS', name)
    } catch (error) {
      failures++
      console.log('FAIL', name, error.message.slice(0, 300), JSON.stringify(await snapshot().catch(() => '')))
      await page.screenshot({ path: join(tmp, 'failed-' + name + '.png') }).catch(() => {})
    }
  }
  assert.ok(apiCalls.includes('GET /api/projects/editor-lab'))
  const readGroups = () => page.evaluate(() => window.ed.getState().project.timeline_groups)
  const makeGroup = async () => {
    await page.evaluate(() => window.ed.getState().selectItems([
      { kind: 'clip', id: 'overlay' }, { kind: 'sub', id: 'sub' }, { kind: 'bgm', id: 'bgm' },
    ]))
    await press('Control+g')
    assert.equal((await readGroups())[0].members.length, 3)
    await press('Escape')
  }
  await test('parity-group-select-drag-undo', async () => {
    await makeGroup()
    await page.mouse.click(...await point('T1', 2))
    assert.deepEqual((await snapshot()).selection, [['overlay'], ['sub'], ['bgm']])
    await drag(await point('V2', 1.5), await point('V2', 3.5))
    const a = await snapshot()
    assert.deepEqual([a.overlay[0][1], a.music[0][1], a.subs[0][1]], [3, 2.5, 3])
    await press('Control+z')
    assert.deepEqual((await snapshot()).subs[0], ['sub', 1, 3])
    await press('Control+Shift+g')
    assert.equal((await readGroups()).length, 0)
    await page.mouse.click(...await point('A1', 1.5))
    assert.deepEqual((await snapshot()).selection, [[], [], ['bgm']])
  })
  await test('parity-group-copy-split-lock-delete', async () => {
    await makeGroup()
    await page.mouse.click(...await point('V2', 1.5))
    await press('Control+c')
    await page.evaluate(() => window.ed.getState().setPlayhead(5))
    await press('Control+v')
    const both = await readGroups()
    assert.equal(both.length, 2)
    assert.equal(new Set(both.flatMap(g => g.members.map(r => r.id))).size, 6)
    await press('Delete')
    assert.deepEqual(await readGroups(), [both[0]])
    await page.evaluate(() => window.ed.getState().toggleTrackLock('A1'))
    await page.mouse.click(...await point('V2', 1.5))
    await press('Delete')
    assert.equal((await snapshot()).overlay.length, 1)
    await page.evaluate(() => {
      window.ed.getState().toggleTrackLock('A1')
      window.ed.getState().setPlayhead(2)
    })
    await page.mouse.click(...await point('T1', 1.5))
    await press('Control+b')
    assert.deepEqual((await readGroups()).map(g => g.members.length), [3, 3])
    await press('Delete')
    assert.deepEqual((await snapshot()).subs[0], ['sub', 1, 2])
    assert.equal((await readGroups()).length, 1)
    await press('Control+z')
    assert.equal((await readGroups()).length, 2)
  })
  await test('parity-group-skip-protected-members-and-stale-selection', async () => {
    await makeGroup()
    await page.evaluate(() => {
      window.ed.getState().toggleTrackLock('A1')
      window.ed.getState().selectClip('C')
    })
    await page.mouse.click(...await point('V2',1.5))
    await press('Delete')
    assert.deepEqual((await snapshot()).main.map(c => c[0]),['A','B','C'])
    await page.evaluate(() => window.ed.getState().setPlayhead(2))
    await press('Control+Shift+b')
    const state=await snapshot()
    assert.equal(state.main.length,4)
    assert.equal(state.music.length,1)
    assert.equal(state.subs.length,1)
    assert.equal(state.overlay.length,1)
    assert.equal((await readGroups())[0].members.length,3)
  })
  await test('parity-group-no-selection-and-duplicate',async () => {
    await page.evaluate(() => {
      const items=[{kind:'clip',id:'A'},{kind:'sub',id:'sub'}]
      window.ed.getState().selectItems(items)
      window.ed.getState().groupSelection()
      window.ed.getState().toggleTrackLock('T1')
      window.ed.getState().clearAllSelections()
    })
    await press('Control+b')
    assert.equal((await snapshot()).main.length,3)
    await page.evaluate(() => {
      window.ed.getState().toggleTrackLock('T1')
      window.ed.getState().setPlayhead(1.04)
    })
    await press('Control+b')
    assert.equal((await snapshot()).main.length,3)
    await page.evaluate(() => window.ed.getState().setPlayhead(2))
    await press('Control+b')
    assert.equal((await snapshot()).subs.length,2)
    assert.equal((await readGroups()).length,2)
    await press('Control+z')
    await page.mouse.click(...await point('V1',1.5))
    await press('Control+d')
    assert.equal((await readGroups()).length,2)
    assert.equal((await snapshot()).subs.length,2)
    await press('Control+z')
    assert.equal((await readGroups()).length,1)
  })
  await test('parity-group-recover-disabled-member',async () => {
    await makeGroup()
    await page.mouse.click(...await point('V2',1.5))
    await press('v')
    assert.ok(await page.evaluate(() => window.ed.getState().project.clips.find(c=>c.id==='overlay').disabled))
    await page.mouse.click(...await point('T1',1.4),{button:'right'})
    await page.getByText('恢复组合中停用的视频').click()
    assert.equal((await snapshot()).selection.flat().length,3)
    assert.equal((await readGroups()).length,1)
  })
  await test('parity-group-context-versions', async () => {
    await page.evaluate(() => window.ed.getState().selectItems([{kind:'clip',id:'A'},{kind:'bgm',id:'bgm'}]))
    await page.mouse.click(...await point('A1', 1.4), {button:'right'})
    await page.getByRole('button', {name:/创建组合/}).click()
    const groups = await readGroups()
    assert.equal(groups.length, 1)
    await page.evaluate(() => window.ed.getState().duplicateSequence('seq_main', '9:16'))
    assert.deepEqual(await readGroups(), groups)
    await page.evaluate(() => window.ed.getState().createSequence())
    assert.deepEqual(await readGroups(), [])
    await page.evaluate(() => window.ed.getState().switchSequence('seq_main'))
    assert.deepEqual(await readGroups(), groups)
    await page.mouse.click(...await point('V1', 1.5), {button:'right'})
    await page.getByRole('button', {name:/解除组合/}).click()
    assert.deepEqual(await readGroups(), [])
  })
  await test('parity-profile', async () => {
    await press('Shift+Slash')
    await page.getByLabel('快捷键方案').selectOption('fcp')
    await press('Escape')
    await press('Shift+x')
    assert.deepEqual((await snapshot()).range, [0,4])
    await press('x')
    assert.equal((await snapshot()).main.length, 4)
    await press('[')
    assert.equal((await snapshot()).tool, 'select_backward')
    await press(']')
    assert.equal((await snapshot()).tool, 'select_forward')
    await page.evaluate(() => window.ed.getState().setShortcutProfile('vlogcut'))
  })
  await test('parity-markers-volume-keyframe', async () => {
    await press('m')
    await page.evaluate(() => window.ed.getState().setPlayhead(5))
    await press('Alt+m')
    await press('Alt+Shift+m')
    assert.equal((await snapshot()).playhead, 2)
    await press('Control+.')
    const v = await page.evaluate(() => window.ed.getState().project.clips[0].audio.vocals_volume)
    assert.ok(Math.abs(v - 10**0.005) < .00001)
    await press('Alt+Shift+k')
    assert.equal(await page.evaluate(() => window.ed.getState().project.clips[0].keyframes[0].time), 2)
    await press('Shift+m')
    assert.equal((await snapshot()).playhead, 5)
    await page.locator('[title^="标记 1 ("]').first().dblclick()
    await page.getByLabel('标记名称').fill('Intro')
    await press('Enter')
    assert.equal(await page.evaluate(() => window.ed.getState().project.markers[0].label), 'Intro')
  })
  await test('parity-replace', async () => {
    await page.evaluate(() => window.ed.getState().updateClipTransform('overlay', { rotation: 14 }))
    await page.mouse.click(...await point('V2', 1.7), { button:'right' })
    await page.getByRole('button', {name:'替换片段…'}).click()
    await page.getByLabel('替换素材').selectOption('B')
    await page.getByLabel('素材入点（秒）').fill('3')
    const ok = page.getByRole('dialog').getByRole('button', { name:'确定' })
    assert.ok(await ok.isDisabled())
    await page.getByLabel('素材入点（秒）').fill('1')
    await ok.click()
    const c = await page.evaluate(() => window.ed.getState().project.clips.find(c => c.id === 'overlay'))
    assert.deepEqual([c.asset_id,c.source_start,c.source_end,c.timeline_start,c.transform.rotation], ['B',1,3,1,14])
    await press('Control+z')
    assert.deepEqual((await snapshot()).overlay[0], ['overlay',1,0,2])
  })
  await test('parity-all-gaps', async () => {
    await press('p')
    await page.evaluate(() => window.ed.getState().mutateProject(p => {
      p.clips[0].timeline_start = 0.5
      p.clips[1].timeline_start = 5
      p.clips[2].timeline_start = 10
      return p
    }))
    await page.mouse.click(...await point('V1', 4.75), { button:'right' })
    await page.getByText('消除全部主轨空隙', {exact:true}).click()
    assert.deepEqual((await snapshot()).main.map(c => c[1]), [0,4,8])
    await press('Control+z')
    assert.deepEqual((await snapshot()).main.map(c => c[1]), [0.5,5,10])
  })
  await test('motion-curve-handles-time-and-speed-shortcuts',async()=>{
    const read=()=>page.evaluate(()=>window.ed.getState().project.clips[0].keyframes)
    await page.evaluate(()=>window.ed.getState().setPlayhead(.4))
    await press('Alt+Shift+k')
    await page.evaluate(()=>window.ed.getState().setPlayhead(2.4))
    await press('Alt+Shift+k')
    await press('Alt+k')
    const graph=page.locator('.vc-motion')
    await graph.getByLabel('关键帧属性').selectOption('opacity')
    await graph.getByLabel('关键帧不透明度').fill('42')
    await graph.getByLabel('关键帧不透明度').press('Enter')
    assert.equal((await read())[1].opacity,.42)
    await graph.getByTitle('上一个关键帧').click()
    await graph.getByLabel('关键帧缓动曲线').selectOption('bezier')
    const handle=graph.getByLabel('控制点 1')
    const box=await handle.boundingBox()
    const before=(await snapshot()).undo
    await drag([box.x+5,box.y+5],[box.x+36,box.y-46])
    const first=(await read())[0]
    assert.ok(first.bezier[0]>.33 && first.bezier[1]>.3)
    assert.equal((await snapshot()).undo,before+1)
    if (process.env.VLOGCUT_MOTION_SCREENSHOT)
      await graph.screenshot({path:process.env.VLOGCUT_MOTION_SCREENSHOT})
    const point=graph.getByLabel('第 1 个画面关键帧')
    await point.press('ArrowRight')
    assert.ok(Math.abs((await read())[0].time-.44)<.00001)
    await page.evaluate(()=>window.ed.getState().undo())
    assert.equal((await read())[0].time,.4)
    await page.evaluate(()=>document.activeElement?.blur())
    await press('Shift+b')
    assert.equal(await page.getByRole('button',{name:'曲线变速',exact:true}).getAttribute('aria-pressed'),'true')
    await page.evaluate(()=>window.ed.getState().updateClipSpeed('A',2))
    assert.deepEqual((await read()).map(k=>k.time),[.2,1.2])
  })
  await test('motion-adjacent-frames-mask-transform-and-volume',async()=>{
    const frames=await page.evaluate(()=>{
      const get=window.ed.getState
      get().mutateProject(p=>({...p,fps:60}))
      get().updateClipMask('A',{type:'circle'})
      for (const n of [3,4,5,4]) {
        get().setPlayhead(n/60)
        get().addMaskKeyframeAtPlayhead('A')
        get().addKeyframeAtPlayhead('A')
        get().addBgmVolumeKeyframe('bgm',n/60,.8)
      }
      get().updateClipTransform('A',{scale:1.4})
      get().updateClipMask('A',{center_x:.6})
      const p=get().project
      return [p.clips[0].keyframes,p.clips[0].mask.keyframes,p.bgm_clips[0].volume_keyframes]
    })
    for(const kfs of frames) assert.deepEqual(kfs.map(k=>Math.round(k.time*60)),[3,4,5])
    assert.equal(frames[0][1].scale,1.4)
    assert.equal(frames[1][1].center_x,.6)
  })
  await test('music-fit-edit-repeated-beats-and-cut', async () => {
    await page.evaluate(()=>window.ed.getState().selectBgm('bgm'))
    const music=()=>page.evaluate(()=>window.ed.getState().project.bgm_clips[0])
    await page.getByRole('button',{name:'适配画面时长'}).click()
    await page.locator('[data-loop-trail="bgm"]').waitFor()
    assert.equal((await music()).loop,true)
    await page.getByLabel('节拍速度 BPM').fill('120')
    await page.getByRole('button',{name:'按 BPM 排列'}).click()
    assert.deepEqual((await music()).beat_markers,[0,.5,1,1.5,2,2.5])
    await page.evaluate(()=>window.ed.getState().setPlayhead(8))
    await page.getByRole('button',{name:'移除此处节拍'}).click()
    assert.deepEqual((await music()).beat_markers,[0,.5,1,2,2.5])
    await page.getByRole('button',{name:'在此打点'}).click()
    assert.deepEqual((await music()).beat_markers,[0,.5,1,1.5,2,2.5])
    await page.evaluate(()=>{
      const s=window.ed.getState()
      s.selectClip('C')
      window.ed.getState().autoBeatCutClips('bgm',2,'selected')
    })
    const cuts=await page.evaluate(()=>window.ed.getState().project.clips.filter(c=>c.asset_id==='C').map(c=>c.timeline_start))
    assert.deepEqual(cuts,[8,8.52,9.52,10.52,11.52])
    await page.evaluate(()=>window.ed.getState().undo())
    assert.equal(await page.evaluate(()=>window.ed.getState().project.clips.length),4)
  })
  await test('music-fit-trim-and-lock-undo', async () => {
    await page.evaluate(()=>{
      const s=window.ed.getState()
      s.updateBgm('bgm',{source_start:2,source_end:32,duration:32,speed:2,loop:true})
      window.ed.getState().selectBgm('bgm')
    })
    const fit=page.getByRole('button',{name:'适配画面时长'})
    await fit.click()
    const read=()=>page.evaluate(()=>{
      const b=window.ed.getState().project.bgm_clips[0]
      return [b.source_start,b.source_end,b.timeline_start,b.loop]
    })
    assert.deepEqual(await read(),[2,25,.5,false])
    await page.evaluate(()=>window.ed.getState().undo())
    assert.deepEqual(await read(),[2,32,.5,true])
    await page.evaluate(()=>window.ed.setState({trackLocks:{A1:true}}))
    assert.ok(await fit.isDisabled())
  })
  await test('captions-webvtt-and-track-range', async () => {
    await page.evaluate(()=>{
      const state=window.ed.getState()
      state.setLeftTab('subtitle')
      state.setTimelineIn(4)
      state.setTimelineOut(5.5)
    })
    const input=page.locator('input[accept=".srt,.vtt"]')
    const file = {name:'trip.vtt',mimeType:'text/vtt',buffer:Buffer.from(
      'WEBVTT\n\n1\n00:04.000 --> 00:06.000 position:50%\n<c.a>回家</c>\nGo home')}
    await input.setInputFiles(file)
    await page.waitForFunction(()=>window.ed.getState().project.subtitles.length===2)
    const sub=await page.evaluate(()=>window.ed.getState().project.subtitles[1])
    assert.deepEqual([sub.text,sub.secondary_text,sub.track_index,sub.timeline_end],['回家','Go home',0,6])
    await page.getByRole('button',{name:'字幕质检'}).click()
    for(const name of ['VTT','TXT','LRC']) await page.getByRole('button',{name,exact:true}).click()
    await page.getByLabel('字幕文件语言').selectOption('both')
    await page.getByLabel('字幕文件轨道').selectOption('split')
    await page.getByLabel('仅导出 I/O 选区').check()
    await page.getByRole('button',{name:'导出 SRT / VTT / TXT / LRC'}).click()
    await page.getByRole('link',{name:'下载 T1 VTT'}).waitFor()
    assert.deepEqual(deliveryRequests.at(-1),{path:'/api/projects/editor-lab/export/captions',data:{
      language:'both',formats:['srt','vtt','txt','lrc'],track_index:null,split_tracks:true,
      include_hidden:false,range_start:4,range_end:5.5,
    }})
    await page.evaluate(()=>window.ed.setState({trackLocks:{T1:true}}))
    await input.setInputFiles(file)
    await settle()
    assert.equal(await page.evaluate(()=>window.ed.getState().project.subtitles.length),2)
  })
  await test('captions-merge-ordered-on-same-track', async () => {
    const merged=await page.evaluate(()=>{
      const state=window.ed.getState()
      state.importSrtToTrack('00:03.000 --> 00:03.500\n保留',1)
      state.importSrtToTrack('00:05.000 --> 00:06.000\n晚',0)
      state.importSrtToTrack('00:03.500 --> 00:04.000\n早\nEarly',0)
      state.mergeSubtitleWithNext('sub')
      return window.ed.getState().project.subtitles.map(s=>[s.track_index,s.text,s.timeline_end])
    })
    assert.deepEqual(merged,[[0,'TEST 早',4],[1,'保留',3.5],[0,'晚',6]])
  })
  await test('versions-multi-aspect-undo-and-subset-export', async () => {
    await page.getByRole('button',{name:'另建多个画幅版本'}).click()
    const modal = page.getByRole('dialog',{name:'另建多个画幅版本'})
    const confirm = modal.getByRole('button',{name:'确定'})
    assert.ok(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'version dialog should wrap its text')
    assert.ok(await confirm.isDisabled())
    assert.equal(await modal.getByRole('button',{name:/^另建 /}).count(),7)
    for (const ratio of ['1:1','4:5']) await modal.getByLabel('另建 '+ratio,{exact:true}).click()
    await modal.getByLabel('新版本画面适配').selectOption('cover')
    await confirm.click()
    await settle()
    const read = () => page.evaluate(()=>window.ed.getState().project)
    const p = await read()
    assert.equal(p.aspect_ratio,'1:1')
    assert.deepEqual(p.sequences.map(s=>s.aspect_ratio),['16:9','1:1','4:5'])
    assert.equal(p.sequences[0].clips[0].transform.fit_mode,fixture.clips[0].transform.fit_mode)
    assert.equal(p.sequences[2].subtitle_style.pos_y,.78)
    assert.ok(p.clips.filter(c=>c.track==='V1').every(c=>c.transform.fit_mode==='cover'))
    assert.deepEqual(p.clips.find(c=>c.track==='V2').transform,fixture.clips.find(c=>c.track==='V2').transform)
    const box = await page.locator('.vc-picture').boundingBox()
    assert.ok(Math.abs(box.width - box.height) < 1.5)
    assert.equal((await snapshot()).undo,1)
    await press('Control+z')
    assert.equal((await read()).aspect_ratio,'16:9')
    await page.evaluate(()=>window.ed.getState().redo())
    assert.deepEqual((await read()).sequences.map(s=>s.id),p.sequences.map(s=>s.id))
    await press('Control+e')
    const dialog = page.locator('.vc-export-dialog')
    await dialog.getByRole('button',{name:'分享 1080P'}).click()
    const list = dialog.locator('.vc-export-versions')
    await list.locator('summary').click()
    await list.getByText(/1080×1080/).waitFor()
    const batch = dialog.getByRole('button',{name:/批量导出所选/})
    assert.ok(await batch.isDisabled())
    await list.getByText('清空选择').click()
    assert.ok(await batch.isDisabled())
    await list.getByText('仅选可导出').click()
    assert.match(await list.innerText(), /24.00 MB/)
    assert.ok(await batch.isEnabled())
    await list.getByLabel('导出版本 '+p.sequences[2].name).uncheck()
    await dialog.getByRole('button',{name:'留存 4K'}).click()
    assert.ok(await batch.isDisabled())
    await list.getByText(/2160×2160/).waitFor()
    assert.match(await list.innerText(), /12.00 MB/)
    if (process.env.VLOGCUT_VERSIONS_SCREENSHOT) await dialog.screenshot({path:process.env.VLOGCUT_VERSIONS_SCREENSHOT})
    await list.locator('summary').click()
    assert.match(await batch.innerText(),/所选 1 个序列/)
    await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/export/batch-sequences')),batch.click()])
    const req = deliveryRequests.at(-1).data
    assert.deepEqual(req.sequence_ids,[p.sequences[1].id])
    assert.equal(req.export_opts.resolution,'4k')
    assert.equal(req.export_opts.range_start,null)
    await dialog.getByLabel('关闭导出窗口').click()
  })
  await test('delivery-selected-preflight-submit', async () => {
    await page.evaluate(() => { window.ed.getState().setTimelineIn(.6); window.ed.getState().setTimelineOut(1.4) })
    await page.mouse.click(...await point('V1',6), {button:'right'})
    await page.getByText('导出所选片段范围…', { exact:true }).click()
    const dialog = page.locator('.vc-export-dialog')
    assert.ok(await dialog.getByLabel('仅导出所选片段范围').isChecked())
    await dialog.getByRole('button', {name:'留存 4K'}).click()
    const sizes = await dialog.getByLabel('导出分辨率').locator('option').allTextContents()
    assert.ok(sizes.includes('4K · 2160P') && !sizes.some(s => s.includes('8K')))
    assert.equal(await dialog.getByLabel('导出分辨率').inputValue(), '4k')
    await dialog.getByLabel('导出帧率').selectOption('59.94')
    await dialog.locator('.vc-export-advanced > summary').click()
    await dialog.getByLabel('视频码率').selectOption('vbr')
    await dialog.getByLabel('目标视频码率').fill('20')
    await dialog.getByText(/请输入 100 到/).waitFor()
    const submit = dialog.locator('.vc-export-footer .vc-primary')
    assert.match(await submit.innerText(),/导出所选片段/)
    assert.ok(await submit.isDisabled())
    await dialog.getByLabel('目标视频码率').fill('42000')
    await dialog.getByLabel('音频采样率').selectOption('44100')
    await dialog.getByLabel('音频质量').selectOption('320k')
    await dialog.getByLabel('网络播放优化').uncheck()
    await dialog.getByText(/预计成片/).waitFor()
    if (process.env.VLOGCUT_EXPORT_SCREENSHOT) await dialog.screenshot({path:process.env.VLOGCUT_EXPORT_SCREENSHOT})
    await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/export/mp4')), submit.click()])
    await settle()
    const req = deliveryRequests.at(-1)
    assert.ok(req.path.endsWith('/export/mp4'))
    assert.deepEqual(deliveryRequests.at(-2).data.options, req.data)
    const o = req.data
    assert.deepEqual([o.range_start,o.range_end,o.fps,o.resolution,o.audio_bitrate,o.audio_sample_rate,o.bitrate_mode,o.video_bitrate_kbps,o.fast_start],
      [4,8,59.94,'4k','320k',44100,'vbr',42000,false])
    await dialog.getByLabel('关闭导出窗口').click()
    assert.deepEqual((await snapshot()).range,[.6,1.4])
    await press('Control+e')
    assert.ok(!await dialog.getByLabel('仅导出 I/O 选区').isChecked())
    await dialog.getByLabel('关闭导出窗口').click()
  })
  await test('delivery-formats-and-batch', async () => {
    await page.evaluate(() => window.ed.getState().duplicateSequence('seq_main', '9:16'))
    await press('Control+e')
    const dialog = page.locator('.vc-export-dialog')
    const fmt = name => dialog.getByRole('button', {name,exact:true}).click()
    await fmt('MOV')
    await dialog.locator('.vc-export-advanced > summary').click()
    await dialog.getByLabel('音频质量').selectOption('pcm')
    await dialog.getByLabel('视频编码').selectOption('prores')
    assert.equal(await dialog.getByLabel('色彩位深').inputValue(), '10')
    await fmt('MP4')
    assert.equal(await dialog.getByLabel('视频编码').inputValue(),'auto')
    assert.notEqual(await dialog.getByLabel('音频质量').inputValue(),'pcm')
    await dialog.getByLabel('导出帧率').selectOption('120')
    await fmt('MXF')
    assert.equal(await dialog.getByLabel('导出帧率').inputValue(), '60')
    await fmt('MP3')
    await dialog.getByLabel('音频质量').selectOption('128k')
    await dialog.getByLabel('音频采样率').selectOption('44100')
    await dialog.getByText(/预计成片/).waitFor()
    await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/export/batch-sequences')),
      dialog.getByRole('button', {name:/批量导出全部/}).click()])
    await settle()
    const req = deliveryRequests.at(-1)
    assert.ok(req.path.endsWith('/export/batch-sequences'))
    assert.equal(req.data.sequence_ids.length, 2)
    const o = req.data.export_opts
    assert.deepEqual(deliveryRequests.at(-2).data.options,o)
    assert.equal(o.audio_bitrate,'128k')
    assert.equal(o.export_format,'mp3')
    assert.equal(o.audio_sample_rate,44100)
    await dialog.getByLabel('关闭导出窗口').click()
  })
  const monitorView = () => page.evaluate(() => window.ed.getState().monitorView)
  await test('view-guides-zoom-pan-and-clean-history', async () => {
    const picture = page.locator('.vc-picture')
    await press('Control+Alt+r')
    const top = await page.locator('.vc-ruler-x').boundingBox()
    const left = await page.locator('.vc-ruler-y').boundingBox()
    const fit = await picture.boundingBox()
    const px = fit.x + fit.width*.27, py = fit.y + fit.height*.64
    await drag([px,top.y+3],[px,py],10)
    await drag([left.x+4,py],[px,py],10)
    const view = await monitorView()
    assert.ok(view.guides && view.rulers)
    assert.equal(view.lines.length,2)
    assert.ok(Math.abs(view.lines[0].position-.64)<.004 && view.lines[0].axis === 'y')
    assert.ok(Math.abs(view.lines[1].position-.27)<.004 && view.lines[1].axis === 'x')
    await press('Control+;')
    assert.equal(await page.locator('[data-guide-axis]').count(),0)
    await press('Control+;')
    await press('Alt+Shift+Equal')
    assert.equal((await monitorView()).scale,1.25)
    const enlarged = await picture.boundingBox()
    assert.ok(Math.abs(enlarged.width/fit.width-1.25)<.001)
    const gx = await page.locator('[data-guide-axis=x]').boundingBox()
    assert.ok(Math.abs((gx.x+gx.width/2-enlarged.x)/enlarged.width-.27)<.004)
    await page.mouse.move(fit.x+fit.width/2,fit.y+fit.height/2)
    await page.mouse.down({button:'middle'})
    await page.mouse.move(fit.x+fit.width*.58,fit.y+fit.height*.45,{steps:5})
    await page.mouse.up({button:'middle'})
    const panned=await picture.boundingBox()
    assert.ok(Math.abs(panned.x-enlarged.x-.08*fit.width)<2)
    assert.ok(Math.abs(panned.y-enlarged.y+.05*fit.height)<2)
    await press('Alt+Shift+Minus')
    assert.equal((await monitorView()).scale,1)
    assert.equal((await monitorView()).panX,0)
    await press('Alt+Shift+Equal')
    await press('Alt+Shift+z')
    assert.equal((await monitorView()).scale,1)
    const line=page.locator('[data-guide-axis=x]')
    await line.dblclick()
    assert.equal((await monitorView()).lines.length,1)
    await page.getByLabel('预览缩放、标尺与参考线').click()
    const menu=page.getByRole('menu',{name:'预览辅助'})
    await menu.getByText('三分网格').click()
    await menu.getByText('画面和标题安全区').click()
    await menu.getByText('居中参考线').click()
    assert.equal(await page.locator('.vc-view-overlay i').count(),3)
    assert.equal((await monitorView()).lines.length,2)
    if(process.env.VLOGCUT_VIEW_SCREENSHOT) await page.locator('.vc-monitor').screenshot({path:process.env.VLOGCUT_VIEW_SCREENSHOT})
    await menu.getByText('锁定参考线').click()
    assert.ok(await menu.getByText('清除参考线').isDisabled())
    await press('Escape')
    assert.ok(!(await menu.isVisible()))
    assert.equal((await snapshot()).undo,0)
    assert.equal(await page.evaluate(() => window.ed.getState().saveStatus),'saved')
    assert.deepEqual((await snapshot()).selection,[['A'],[],[]])
  })
  await test('view-snap-anchor-and-alt-bypass',async () => {
    const cases = await page.evaluate(async () => {
      const { initialView, snapPosition, zoomed } = await import('/src/utils/monitorView.ts')
      const v={...initialView(),guides:true,grid:true,safeArea:true,lines:[{axis:'y',position:.43}]}
      const p=zoomed(v,1,{x:.75,y:.12})
      return [snapPosition(.44,'y',600,v,false),snapPosition(.44,'x',600,v,false),snapPosition(.44,'y',600,v,true),
        snapPosition(.34,'x',600,v,false),snapPosition(.097,'y',600,v,false),p.panX+.25*p.scale,p.panY-.38*p.scale]
    })
    assert.deepEqual(cases,[.43,.44,.44,1/3,.1,.25,-.38])
  })
  for (const track of ['V1', 'V2']) await test('motion-canvas-keyframe-drag-'+track, async () => {
    await page.evaluate(track => {
      const img=document.createElement('canvas')
      img.width=512;img.height=288
      const ctx=img.getContext('2d')
      ctx.fillStyle='red';ctx.fillRect(0,0,512,288)
      const p=structuredClone(window.ed.getState().project)
      Object.assign(p.assets[0],{media_type:'image',image_url:img.toDataURL(),width:512,height:288})
      p.clips=p.clips.slice(0,1);p.subtitles=[];p.bgm_clips=[];p.magnet_enabled=false
      Object.assign(p.clips[0],{timeline_start:1,track,keyframes:[
        {id:'k0',time:0,pos_x:0,pos_y:0,rotation:0,scale:1,opacity:1,easing:'linear'},
        {id:'k2',time:2,pos_x:.4,pos_y:.2,rotation:60,scale:1.6,opacity:1,easing:'linear'},
      ]})
      window.ed.setState({project:p,playhead:2,magnetEnabled:false})
    },track)
    const read=()=>page.evaluate(()=>window.ed.getState().project.clips[0].keyframes)
    const endpoints=await read()
    const knob=page.locator('[title^="左右拖动自由旋转画面"]')
    const scale=page.locator('[title^="拖动缩放当前画面（"]')
    const resetButton=page.locator('[title="重置画布位置与缩放"]')
    await knob.waitFor()
    await resetButton.waitFor()
    const pic=await page.locator('.vc-picture').boundingBox()
    const mid=[pic.x+pic.width/2,pic.y+pic.height/2]
    const knobRect=await knob.boundingBox()
    const kx=knobRect.x+knobRect.width/2,ky=knobRect.y+knobRect.height/2
    await page.mouse.move(kx,ky)
    await page.mouse.down()
    await settle()
    assert.match(await knob.innerText(),/30\.0°/)
    await page.mouse.move(kx+30,ky,{steps:5})
    await page.mouse.up()
    await settle()
    const near=(a,b,eps=.01)=>assert.ok(Math.abs(a-b)<eps, a+' vs '+b)
    const keys=await read()
    assert.equal(keys.length,3)
    near(keys[1].time,1)
    near(keys[1].rotation,30+Math.atan2(30,mid[1]-ky)*180/Math.PI,1.5)
    await drag(mid,[mid[0]+pic.width*.05,mid[1]])
    const moved=(await read())[1]
    near(moved.pos_x,.3)
    near(moved.pos_y,.1)
    const scaleRect=await scale.boundingBox()
    const sx=scaleRect.x+scaleRect.width/2,sy=scaleRect.y+scaleRect.height/2
    await drag([sx,sy],[sx+20,sy])
    const scaled=(await read())[1]
    near(scaled.scale,1.3+20/Math.max(120,pic.width*.7))
    await resetButton.click()
    await settle()
    const reset=await read()
    assert.equal(reset.length,3)
    assert.deepEqual([reset[0],reset[2]],endpoints)
    assert.deepEqual([reset[1].rotation,reset[1].scale,reset[1].pos_x,reset[1].pos_y],[0,1,0,0])
    assert.equal(await resetButton.count(),0)
  })
  await test('effects-region-drag-key-split-and-cover', async () => {
    await page.evaluate(() => {
      const img=document.createElement('canvas')
      img.width=512;img.height=288
      const ctx=img.getContext('2d')
      for(let y=0;y<288;y+=4) for(let x=0;x<512;x+=4) {
        ctx.fillStyle=((x+y)%8) ? 'rgb(215,140,70)' : 'rgb(45,15,10)'
        ctx.fillRect(x,y,4,4)
      }
      const p=structuredClone(window.ed.getState().project)
      Object.assign(p.assets[0],{media_type:'image',image_url:img.toDataURL(),width:512,height:288})
      p.clips=p.clips.slice(0,1);p.subtitles=[];p.bgm_clips=[]
      window.ed.setState({project:p,playhead:0,leftTab:'effects'})
    })
    const panel=page.locator('.vc-effects')
    await panel.getByRole('button',{name:'局部马赛克',exact:true}).click()
    const preview=page.locator('.vc-effects-frame')
    const box=page.locator('.vc-effect-box')
    const picture=await page.locator('.vc-picture').boundingBox()
    await page.waitForFunction(()=> {
      const c=document.querySelector('.vc-effects-frame')
      return c && !c.hidden && c.width!==300 && c.getContext('2d').getImageData(c.width/2,c.height/2,1,1).data[3]===255
    })
    const read=()=>page.evaluate(()=>window.ed.getState().project.effect_clips)
    const move=async x => {
      const r=await box.boundingBox()
      const y=r.y+r.height/2
      await drag([r.x+r.width/2,y],[picture.x+picture.width*x,y],8)
      await settle()
    }
    const sample=async()=> preview.evaluate(c=>{
      const ctx=c.getContext('2d')
      return [.25,.5,.75].map(x=>{
        const data=ctx.getImageData(x*c.width-45,c.height/2-45,90,90).data
        let s=0,s2=0
        for(let i=0;i<data.length;i+=4) { s+=data[i];s2+=data[i]**2 }
        return Math.sqrt(Math.max(0,s2/8100-(s/8100)**2))
      })
    })
    const before=await sample()
    assert.ok(before[1]<22 && before[0]>40,'initial texture '+before)
    await move(.25)
    assert.equal((await snapshot()).undo,2)
    await page.getByRole('button',{name:/添加位置关键帧/}).click()
    await page.evaluate(()=>window.ed.getState().setPlayhead(2))
    await settle()
    await move(.75)
    const [effect]=await read()
    assert.equal(effect.region.keyframes.length,2)
    assert.ok(Math.abs(effect.region.keyframes[1].pos_x-.75)<.005)
    const after=await sample()
    assert.ok(after[2]<22 && after[0]>40,'after drag '+after)
    if(process.env.VLOGCUT_REGION_SCREENSHOT) await page.locator('.vc-monitor').screenshot({path:process.env.VLOGCUT_REGION_SCREENSHOT})
    await page.evaluate(()=>window.ed.getState().setPlayhead(1))
    await settle()
    const mid=await sample()
    assert.ok(mid[1]<22 && mid[2]>40,'middle texture '+mid)
    await press('Control+b')
    const [left,right]=await read()
    assert.equal(left.duration,1)
    assert.equal(right.timeline_start,1)
    assert.ok(Math.abs(left.region.keyframes[1].pos_x-.5)<.006)
    assert.deepEqual(right.region.keyframes.map(k=>k.time),[0,1])
    assert.equal(right.region.keyframes[0].pos_x,left.region.keyframes[1].pos_x)
    await press('Control+z')
    await page.getByRole('button',{name:'做封面',exact:true}).click()
    const result=await page.evaluate(async()=>{
      const img=new Image()
      img.src=window.ed.getState().coverFrameDataUrl
      await img.decode()
      const c=document.createElement('canvas')
      c.width=img.width;c.height=img.height
      const ctx=c.getContext('2d')
      ctx.drawImage(img,0,0)
      const pixels=ctx.getImageData(915,495,90,90).data
      let sum=0,sq=0
      for(let i=0;i<pixels.length;i+=4) {sum+=pixels[i];sq+=pixels[i]**2}
      window.ed.getState().closeCoverMaker()
      return Math.sqrt(Math.max(0,sq/8100-(sum/8100)**2))
    })
    assert.ok(result<22,'cover texture '+result)
  })
  await test('effects-transition-batch-filter-undo', async () => {
    await page.evaluate(() => window.ed.getState().setLeftTab('effects'))
    const panel = page.locator('.vc-effects')
    await panel.getByRole('button',{name:/^转场/}).click()
    assert.equal(await panel.locator('.vc-tr-grid article').count(),28)
    assert.ok(await panel.locator('article').first().evaluate(el => el.querySelector('b').getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom), 'name cropped')
    if (process.env.VLOGCUT_TRANSITION_SCREENSHOT) await panel.screenshot({path:process.env.VLOGCUT_TRANSITION_SCREENSHOT})
    await panel.getByLabel('搜索效果').fill('向上推拉')
    assert.equal(await panel.locator('article').count(),1)
    await panel.getByLabel('收藏向上推拉').click()
    await panel.getByLabel('搜索效果').fill('')
    await panel.getByRole('button',{name:'收藏',exact:true}).click()
    assert.equal(await panel.locator('article').count(),1)
    await panel.getByLabel('转场应用范围').selectOption('all')
    await panel.getByLabel('向上推拉',{exact:true}).click()
    assert.deepEqual((await snapshot()).main.map(c => c[1]),[0,3.5,7])
    assert.equal((await snapshot()).undo,1)
    await page.evaluate(() => window.ed.getState().setPlayhead(3.75))
    await page.locator('[data-transition="slideup"]').waitFor()
    assert.deepEqual(await page.evaluate(() => window.ed.getState().project.clips.map(c => c.transition_in.type)),
      ['none','slideup','slideup','none'])
    await press('Control+z')
    assert.deepEqual((await snapshot()).main.map(c => c[1]),[0,4,8])
    await page.evaluate(() => window.ed.getState().toggleTrackLock('V1'))
    await panel.getByLabel('向上推拉',{exact:true}).click()
    assert.equal((await snapshot()).undo,0)
    await panel.getByLabel('取消收藏向上推拉').click()
  })
  await test('effects-transition-seam-gap-duration',async () => {
    const clip = await page.locator('[data-seam="B"]')
    await clip.click()
    const editor = page.getByRole('dialog',{name:'片段接缝转场'})
    await editor.getByRole('button',{name:'左右拉开',exact:true}).click()
    const slider = editor.getByRole('slider')
    const bounds = await slider.boundingBox()
    await drag([bounds.x+40,bounds.y+4],[bounds.x+bounds.width-3,bounds.y+4],15)
    assert.equal((await snapshot()).undo,2)
    assert.equal((await snapshot()).main[1][1],2.2)
    assert.match(await editor.innerText(),/实际 1.80/)
    await editor.getByRole('button',{name:'应用到全部接缝'}).click()
    assert.deepEqual((await snapshot()).main.map(c=>c[1]),[0,2.2,4.4])
    await page.mouse.click(20,10)
    await page.evaluate(() => {
      const state = window.ed.getState()
      state.undo()
      state.undo()
    })
    assert.deepEqual((await snapshot()).main.map(c=>c[1]),[0,3.6,7.6])
    await page.evaluate(() => {
      const state = window.ed.getState()
      state.mutateProject(p => ({...p, magnet_enabled:false, clips:p.clips.map(c => c.id === 'C' ? {...c,timeline_start:9.6} : c)}))
      window.ed.getState().updateClipTransition('all', {type:'wipeup',duration:1})
    })
    const status = await snapshot()
    assert.deepEqual(status.main.map(c=>c[1]),[0,3,9])
    assert.equal(await page.evaluate(() => window.ed.getState().project.clips[2].transition_in.type), 'none')
  }, {magnetEnabled:false,project:{...fixture,magnet_enabled:false}})
  await test('effects-transition-alpha-and-cover', async () => {
    const result = await page.evaluate(async () => {
      const {transitionFrame} = await import('/src/utils/transitions.ts')
      const {captureComposite} = await import('/src/components/coverComposite.ts')
      const canvas = document.createElement('canvas')
      canvas.width=160;canvas.height=90
      const ctx=canvas.getContext('2d',{willReadFrequently:true})
      const out={}
      for(const type of ['wipeleft','wiperight','wipeup','wipedown','wipetl','smoothright','vertopen','horzclose','circleopen','circleclose','slideup']){
        ctx.fillStyle='white'
        ctx.fillRect(0,0,160,90)
        const image = new Image()
        image.src = await captureComposite([{canvas,role:'main'}],'16:9',transitionFrame(type,.5),[],0)
        await image.decode()
        ctx.drawImage(image,0,0,160,90)
        const samples=[[10,45],[150,45],[80,4],[80,85],[80,45],[5,5],[145,78]]
        out[type]=samples.map(([x,y])=>ctx.getImageData(x,y,1,1).data[0])
      }
      return out
    })
    for(const [name,side,other] of [['wipeleft',1,0],['wiperight',0,1],['wipeup',3,2],['wipedown',2,3],['vertopen',4,1],['horzclose',3,4],
        ['circleopen',4,5],['circleclose',5,4],['smoothright',0,1],['slideup',3,2],['wipetl',6,5]]){
      assert.ok(result[name][side]>235 && result[name][other]<20,name+' '+result[name])
    }
  })
  await test('effects-text-coverage-in-browser', async () => {
    await page.evaluate(() => window.ed.getState().setInspectorTab('video'))
    await page.locator('.inspector-disclosure').filter({hasText:/^蒙版$/}).click()
    await page.locator('.inspector-section').filter({hasText:'钢笔'}).getByRole('button', {name:'文字',exact:true}).click()
    await page.getByLabel('文字蒙版内容').fill('出发')
    await page.locator('[data-text-mask="出发"]').first().waitFor({ timeout:15000 })
    // Isolate the compositing layer and measure the actual CSS mask after Chromium paints it.
    const style = await page.addStyleTag({ content:
      '[data-text-mask="出发"] {background:white!important;z-index:99999!important} [data-text-mask] > * {visibility:hidden!important} ' +
      '.vc-picture > :not(:has([data-text-mask="出发"])) {visibility:hidden!important} ' +
      'div:has(> [data-text-mask="出发"]) {background:black!important} div:has(> [data-text-mask="出发"]) > :not([data-text-mask]) {visibility:hidden!important}' })
    try {
      const layer = page.locator('[data-text-mask="出发"]').first()
      const coverage = async () => {
        const img = await layer.screenshot()
        return page.evaluate(async src => {
          const source = new Image()
          source.src='data:image/png;base64,'+src
          await source.decode()
          const canvas=document.createElement('canvas')
          canvas.width=source.width; canvas.height=source.height
          const ctx=canvas.getContext('2d')
          ctx.drawImage(source,0,0)
          const data=ctx.getImageData(0,0,canvas.width,canvas.height).data
          let sum=0
          for(let i=0;i<data.length;i+=4) sum+=data[i]/255
          return sum*4/data.length
        },img.toString('base64'))
      }
      const cover = () => page.evaluate(async () => {
        const { captureComposite } = await import('/src/components/coverComposite.ts')
        const { transitionFrame } = await import('/src/utils/transitions.ts')
        const clip = window.ed.getState().project.clips[0]
        const canvas = document.createElement('canvas')
        canvas.width = 320; canvas.height = 180
        const ctx = canvas.getContext('2d')
        ctx.fillStyle = '#fff'
        ctx.fillRect(0,0,320,180)
        const img = new Image()
        img.src = await captureComposite([{canvas, role:'main', hit:{clip,clipLocalTime:0}}], '16:9', transitionFrame(), [], 0)
        await img.decode()
        ctx.drawImage(img,0,0,320,180)
        const rgba = ctx.getImageData(0,0,320,180).data
        let sum = 0
        for (let i=0;i<rgba.length;i+=4) sum += rgba[i]/255
        return sum*4/rgba.length
      })
      const plain = await coverage()
      const plainCover = await cover()
      assert.ok(Math.abs(plain - plainCover)<.015, 'cover ' + plainCover + ' preview ' + plain)
      assert.ok(plain>.015 && plain<.5, 'coverage '+plain)
      await page.evaluate(() => window.ed.getState().updateClipMask('A',{invert:true}))
      await settle()
      assert.ok(Math.abs(plain + await coverage() - 1)<.025)
      assert.ok(Math.abs(plainCover + await cover() - 1)<.01)
      await page.evaluate(() => window.ed.getState().updateClipMask('A', {type:'pen', invert:false, feather:0,
        points:[[.1,.2],[.6,.2],[.6,.8],[.1,.8]].map(([x,y]) => ({x,y,dx:0,dy:0}))}))
      assert.ok(Math.abs(.30 - await cover()) < .005)
      await page.evaluate(() => window.ed.getState().updateClipMask('A',{invert:true}))
      assert.ok(Math.abs(.70 - await cover()) < .005)
    } finally { await style.evaluate(el => el.remove()) }
  })
  await test('effects-gl-color-and-precise-rgb', async () => {
    const output = await page.evaluate(async () => {
      const { WebGLLutRenderer } = await import('/src/utils/webglLut.ts')
      const canvas = document.createElement('canvas')
      const renderer = new WebGLLutRenderer(canvas)
      const source = document.createElement('canvas')
      source.width = 96
      source.height = 32
      const ctx = source.getContext('2d')
      for (const [i,c] of ['red','#00ff00','#808080'].entries()) {
        ctx.fillStyle = c
        ctx.fillRect(i*32,0,32,32)
      }
      const image = new Image()
      image.src = source.toDataURL()
      await image.decode()
      const gl = canvas.getContext('webgl')
      if (!gl) throw new Error('WebGL unavailable in test browser')
      const read = (patch) => {
        renderer.renderFrame(image, { ...window.ed.getState().project.clips[0].color, ...patch }, false, false, .5)
        const pixels = new Uint8Array(96*4)
        gl.readPixels(0,16,96,1,gl.RGBA,gl.UNSIGNED_BYTE,pixels)
        return [16,48,80].map(x => Array.from(pixels.slice(4*x,4*x+3)))
      }
      const v = [read({}), read({selective_curves:{hue_sat:[{x:0,y:0},{x:.2,y:.5},{x:.8,y:.5}]}}),
        read({tone_curve_r:[{x:0,y:0},{x:.4,y:.4},{x:.5,y:.95},{x:.6,y:.6},{x:1,y:1}]}),read({})]
      renderer.dispose()
      return v
    })
    assert.ok(output[0][0][0] >= 250, JSON.stringify(output))
    assert.ok(output[1][0].every(x => Math.abs(x-128)<5), JSON.stringify(output))
    assert.deepEqual(output[1].slice(1), output[0].slice(1))
    assert.ok(output[2][2][0] > 225)
    assert.deepEqual(output[3], output[0])
  })
  await test('effects-selective-drag-reset', async () => {
    await page.evaluate(() => window.ed.getState().setInspectorTab('color'))
    const editor = page.getByLabel('分色曲线控制点')
    await editor.scrollIntoViewIfNeeded()
    const r = await editor.boundingBox()
    const at = (x,y) => [r.x+r.width*x/260, r.y+r.height*y/130]
    await drag(at(90,60), at(90,88))
    const get = () => page.evaluate(() => window.ed.getState().project.clips[0].color.selective_curves)
    assert.ok((await get()).hue_sat[2].y < .3)
    await press('Control+z')
    assert.deepEqual(await get(), {})
    await press('Control+y')
    await page.getByLabel('重置当前分色曲线').click()
    assert.deepEqual(await get(), {})
  })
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
  await test('drag-playhead-line-on-empty-and-cross-track', async () => {
    await page.mouse.move(...await point('T1', 5))
    await page.mouse.down()
    try {
      await settle()
      assert.equal((await snapshot()).playhead, 5)
      await page.mouse.move(...await point('V2', 6.4), { steps: 5 })
      await settle()
      const during = await snapshot()
      assert.deepEqual([during.playhead, during.skim, during.mode], [6.4, null, 'timeline'])
      await page.mouse.move(...await point('A1', 1.6), { steps: 6 })
      await settle()
      assert.equal((await snapshot()).playhead, 1.6)
    } finally { await page.mouse.up() }
    await page.mouse.move(...await point('V1', 8))
    await settle()
    const after = await snapshot()
    assert.deepEqual([after.playhead, after.skim, after.undo], [1.6, 8, 0])
  }, { playhead: 5, skimmerEnabled: true, previewMode: 'source', sourcePreviewAssetId: 'A' })
  await test('drag-playhead-through-clips', async () => {
    const before = await snapshot()
    for (const lane of ['V1', 'V2', 'A1', 'T1']) {
      await drag(await point(lane, 2), await point(lane, 2.8))
      assert.deepEqual(await snapshot(), { ...before, playhead: 2.8 }, lane)
      await page.evaluate(() => window.ed.getState().setPlayhead(2))
    }
  }, { trackLocks: { A1: true } })
  await test('drag-playhead-click-through', async () => {
    for (const [lane, tab] of [['A1', 'audio'], ['T1', 'subtitle'], ['V1', 'video']]) {
      await page.mouse.click(...await point(lane, 2))
      await settle()
      assert.equal(await page.evaluate(() => window.ed.getState().inspectorTab), tab)
    }
    assert.equal((await snapshot()).playhead, 2)
  })
  await test('drag-playhead-zoom-scroll-and-bounds', async () => {
    const scroll = page.locator('.tl-scroll')
    await scroll.evaluate(el => { el.scrollLeft = 600 })
    await settle()
    const left = (await scroll.boundingBox()).x
    const [, y] = await point('V2', 0)
    const [, rulerY] = await point('ruler', 0)
    await drag([left + 200, y], [left + 401, y])
    assert.equal((await snapshot()).playhead, 5)
    await drag([left + 403, y], [left + 600, rulerY])
    assert.equal((await snapshot()).playhead, 6)
    await scroll.evaluate(el => { el.scrollLeft = 0 })
    await drag([left + 100, rulerY], [left - 20, y])
    assert.equal((await snapshot()).playhead, 0)
  }, { playhead: 4, pxPerSec: 200 })
  await test('drag-playhead-outside-and-back', async () => {
    const [x] = await point('A1', 8)
    await page.mouse.move(...await point('A1', 5))
    await page.mouse.down()
    try {
      await page.mouse.move(x, 50, { steps: 4 })
      await settle()
      assert.equal((await snapshot()).playhead, 8)
      await page.mouse.move(...await point('V1', 3))
    } finally { await page.mouse.up() }
    await settle()
    assert.equal((await snapshot()).playhead, 3)
  }, { playhead: 5 })
  await test('drag-marquee-only-overlay', async () => {
    await drag(await point('V2', 3.75), await point('V2', 1.5))
    assert.deepEqual((await snapshot()).selection, [['overlay'], [], []])
    assert.equal((await snapshot()).playhead, 2)
  })
  await test('drag-marquee-additive', async () => {
    await page.keyboard.down('Control')
    try { await drag(await point('V2', 3.75), await point('V2', 1.5)) }
    finally { await page.keyboard.up('Control') }
    const s = await snapshot()
    assert.deepEqual(s.selection, [['A', 'overlay'], [], []])
    assert.equal(s.playhead, 2)
  })
  await test('drag-marquee-multitrack', async () => {
    await page.mouse.move(...await point('T1', 3.75))
    await page.mouse.down()
    try {
      await settle()
      assert.equal((await snapshot()).playhead, 2)
      await page.mouse.move(...await point('A1', 1.5), { steps: 10 })
      await settle()
      assert.equal(await page.locator('.tl-marquee').count(), 1)
      assert.equal((await snapshot()).playhead, 2)
    } finally { await page.mouse.up() }
    await settle()
    const s = await snapshot()
    assert.deepEqual([s.playhead, s.undo], [2, 0])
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
  const clipMenu = page.getByRole('group', { name: '视频片段菜单' })
  const menuButton = name => clipMenu.getByRole('button', { name, exact: true })
  const rightClickClip = async (lane = 'V1', time = 6) => {
    await page.mouse.click(...await point(lane, time), { button: 'right' })
    await clipMenu.waitFor()
  }
  const openSpeechPanel = async () => {
    await page.locator('button[title="文本"]').first().click()
    const tab = page.getByRole('button', { name: '转写与停顿' })
    if (await tab.getAttribute('aria-expanded') !== 'true') await tab.click()
  }
  const submitSpeech = async (button = menuButton('识别字幕')) => {
    await button.click()
    await page.waitForFunction(() => window.ed.getState().tasks.some(t => t.id === 'asr-clip'))
    assert.equal(speechRequests.length, 1)
    return speechRequests[0]
  }
  const assertSpeechBatch = (request, clipIds, assetIds) => {
    assert.equal(request.clip_id, undefined)
    assert.deepEqual(request.clip_ids?.slice().sort(), clipIds)
    assert.deepEqual(request.asset_ids.slice().sort(), assetIds)
  }
  await test('menu-speech-clip-only', async () => {
    await rightClickClip('V2', 1.6)
    assert.deepEqual(await submitSpeech(), {
      asset_ids: ['D'], clip_id: 'overlay', model_size: 'small', language: 'zh',
      min_silence_sec: 0.65, detect_silence: true,
    })
    assert.equal((await snapshot()).undo, 0)
    assert.ok(!await clipMenu.isVisible())
  })
  await test('menu-speech-select-all', async () => {
    await press('Control+a')
    const selected = (await snapshot()).selection
    assert.deepEqual(selected[0].slice().sort(), ['A', 'B', 'C', 'overlay'])
    await rightClickClip('V1', 6)
    const hint = await menuButton('识别字幕').innerText()
    assertSpeechBatch(await submitSpeech(), ['A', 'B', 'C', 'overlay'], ['A', 'B', 'C', 'D'])
    assert.match(hint, /4\s*段/)
    assert.deepEqual((await snapshot()).selection, selected)
  })
  await test('menu-speech-marquee-reused-source', async () => {
    await drag(await point('T1', 3.75), await point('A1', 1.5))
    assert.deepEqual((await snapshot()).selection.map(ids => ids.sort()), [['A', 'overlay'], ['sub'], ['bgm']])
    await rightClickClip('V2', 1.6)
    assertSpeechBatch(await submitSpeech(), ['A', 'overlay'], ['A'])
  }, { project: { ...fixture, clips: fixture.clips.map(c => c.id === 'overlay' ? { ...c, asset_id: 'A' } : c) } })
  await test('menu-speech-outside-selection', async () => {
    await drag(await point('T1', 3.75), await point('A1', 1.5))
    assert.deepEqual((await snapshot()).selection[0].sort(), ['A', 'overlay'])
    await rightClickClip('V1', 6)
    const request = await submitSpeech()
    assert.deepEqual([request.clip_id, request.clip_ids, request.asset_ids], ['B', undefined, ['B']])
  })
  const mixedSpeechSelection = {
    selectedClipId: 'B', selectedClipIds: ['B', 'A', 'C', 'overlay', 'disabled', 'compound'],
    project: {
      ...fixture,
      assets: fixture.assets.map(a => a.id === 'B' ? { ...a, has_audio: false } :
        a.id === 'C' ? { ...a, media_type: 'image' } : a),
      clips: [...fixture.clips,
        { ...fixture.clips[0], id: 'disabled', timeline_start: 12, disabled: true },
        { ...fixture.clips[0], id: 'compound', timeline_start: 16, is_compound: true }],
    },
  }
  await test('menu-speech-selected-silent-clip', async () => {
    await rightClickClip('V1', 6)
    const hint = await menuButton('识别字幕').innerText()
    assertSpeechBatch(await submitSpeech(), ['A', 'overlay'], ['A', 'D'])
    assert.match(hint, /2\s*段/)
  }, mixedSpeechSelection)
  await test('menu-speech-single-audible-in-selection', async () => {
    await rightClickClip('V1', 6)
    const request = await submitSpeech()
    assert.deepEqual([request.clip_id, request.clip_ids, request.asset_ids], ['A', undefined, ['A']])
  }, { ...mixedSpeechSelection, selectedClipIds: ['B', 'A', 'C'] })
  await test('menu-speech-panel-mixed-selection', async () => {
    await openSpeechPanel()
    const submit = page.getByRole('button', { name: '识别所选片段' })
    assert.ok(await submit.isEnabled())
    assert.match(await page.locator('.vc-script').innerText(), /已选\s*6\s*段视频，可识别\s*2\s*段/)
    assertSpeechBatch(await submitSpeech(submit), ['A', 'overlay'], ['A', 'D'])
  }, mixedSpeechSelection)
  await test('menu-speech-panel-whole-assets', async () => {
    await press('Control+a')
    await openSpeechPanel()
    const request = await submitSpeech(page.getByRole('button', { name: '识别全部素材' }))
    assert.equal(request.clip_id, undefined)
    assert.equal(request.clip_ids, undefined)
    assert.deepEqual(request.asset_ids.slice().sort(), ['A', 'B', 'C', 'D'])
  }, { project: { ...fixture, clips: fixture.clips.filter(c => c.track === 'V1') } })
  await test('menu-speech-silent-clip', async () => {
    await page.evaluate(() => {
      const project = structuredClone(window.ed.getState().project)
      project.assets.find(a => a.id === 'B').has_audio = false
      window.ed.setState({ project })
    })
    await rightClickClip()
    assert.ok(await menuButton('识别字幕').isDisabled())
    assert.match(await clipMenu.innerText(), /无可识别音轨/)
    await press('Escape')
    assert.ok(!await clipMenu.isVisible())
    assert.equal(speechRequests.length, 0)
  })
  await test('menu-speech-settings-shared', async () => {
    await openSpeechPanel()
    const model = page.getByLabel('识别模型')
    const language = page.getByLabel('语音识别语言')
    try {
      await model.selectOption('medium')
      await page.getByRole('button', { name:'识别所选片段' }).click()
      await page.waitForFunction(() => window.ed.getState().toast?.text.includes('Medium 未就绪'))
      assert.equal(speechRequests.length, 0)
      await model.selectOption('auto')
      await language.selectOption('en')
      await rightClickClip()
      const request = await submitSpeech()
      assert.deepEqual([request.language, request.clip_id, request.model_size], ['en', 'B', 'small'])
    } finally {
      await model.selectOption('auto')
      await language.selectOption('zh')
    }
  })
  for (const [mode, large, autoLabel, expected] of [
    ['auto', true, 'Large-v3 Turbo', 'large-v3-turbo'],
    ['auto', false, 'Medium', 'medium'],
    ['small', true, 'Large-v3 Turbo', 'small'],
  ]) {
    await test('menu-speech-model-' + expected, async () => {
      const path = '**/api/models/offline-status*'
      const cached = route => route.fulfill({ json: {
        whisper_small_cached: true, whisper_medium_cached: true, whisper_large_cached: large,
      } })
      await page.route(path, cached)
      const model = page.getByLabel('识别模型')
      try {
        await openSpeechPanel()
        await page.waitForFunction(label => document.querySelector('select[aria-label="识别模型"] option[value="auto"]')
          ?.textContent.includes(label), autoLabel)
        await model.selectOption(mode)
        const request = await submitSpeech(page.getByRole('button', { name: '识别所选片段' }))
        assert.equal(request.model_size, expected)
      } finally {
        await page.unroute(path, cached)
        await model.selectOption('auto')
      }
    })
  }
  await test('menu-speech-glossary-compact', async () => {
    const size = page.viewportSize()
    try {
      await page.setViewportSize({ width: 1100, height: 750 })
      await openSpeechPanel()
      const controls = page.locator('.vc-script-tabs').locator('..')
      const fits = () => controls.evaluate(el => el.scrollWidth <= el.clientWidth + 1)
      assert.ok(await fits())
      await page.getByRole('button', { name: '个人词库' }).click()
      assert.ok(await page.getByLabel('人名、地名和品牌名').isVisible())
      assert.ok(await page.getByRole('button', { name: '保存词库' }).isEnabled())
      assert.ok(await fits())
    } finally {
      await page.setViewportSize(size)
    }
  })
  await test('menu-speech-model-qwen3-asr', async () => {
    const path = '**/api/models/offline-status*'
    const cached = route => route.fulfill({ json: {
      qwen3_asr_cached: true, sensevoice_cached: true, whisper_large_cached: true, whisper_small_cached: true,
    } })
    await page.route(path, cached)
    const model = page.getByLabel('识别模型')
    const language = page.getByLabel('语音识别语言')
    try {
      await openSpeechPanel()
      await page.waitForFunction(() => document.querySelector('select[aria-label="识别模型"] option[value="auto"]')
        ?.textContent.includes('Qwen3-ASR'))
      const request = await submitSpeech(page.getByRole('button', { name: '识别所选片段' }))
      assert.equal(request.model_size, 'qwen3-asr')
    } finally {
      await page.unroute(path, cached)
      await model.selectOption('auto')
      await language.selectOption('zh')
    }
  })
  await test('menu-speech-timeline-and-options', async () => {
    await openSpeechPanel()
    const clearBox = page.getByLabel('清空已有字幕')
    const denoiseBox = page.getByLabel('户外降噪')
    const fillersBox = page.getByLabel('去口头禅')
    const punctSel = page.getByLabel('字幕标点风格')
    const biSel = page.getByLabel('同时生成双语')
    try {
      await clearBox.check()
      await denoiseBox.check()
      await fillersBox.check()
      await punctSel.selectOption('none')
      await biSel.selectOption('en')
      const request = await submitSpeech(page.getByRole('button', { name: /识别当前时间线/ }))
      assertSpeechBatch(request, ['A', 'B', 'C', 'overlay'], ['A', 'B', 'C', 'D'])
      assert.equal(request.clear_existing, true)
      assert.equal(request.clear_scope, 'timeline')
      assert.equal(request.denoise, true)
      assert.equal(request.remove_fillers, true)
      assert.equal(request.punctuation_mode, 'none')
      assert.equal(request.bilingual_target, 'en')
    } finally {
      if (await clearBox.isChecked()) await clearBox.uncheck()
      if (await denoiseBox.isChecked()) await denoiseBox.uncheck()
      if (await fillersBox.isChecked()) await fillersBox.uncheck()
      await punctSel.selectOption('clean')
      await biSel.selectOption('')
    }
  })
  await test('ui-script-match-panel', async () => {
    const matchRequests = []
    const path = '**/api/projects/*/subtitles/match-script'
    const handler = async route => {
      matchRequests.push(route.request().postDataJSON())
      await route.fulfill({ json: {
        mode: 'preview',
        items: [{
          text: '今天出门坐地铁去上班', start: 0.5, end: 2.3, confidence: 0.95, origin: 'matched',
          words: [{ word: '今天', start: 0.5, end: 0.9 }, { word: '出门', start: 0.9, end: 1.4 }],
        }],
        matched_count: 1, total_count: 1, match_ratio: 1,
      } })
    }
    await page.route(path, handler)
    try {
      await page.locator('button[title="字幕"]').first().click()
      await page.locator('.vc-sub-tabs').getByRole('button', { name: '文稿匹配' }).click()
      await page.locator('textarea[placeholder*="粘贴完整口播文稿"]').fill('今天出门坐地铁去上班。')
      await page.getByRole('button', { name: '智能匹配预览' }).click()
      await page.getByRole('button', { name: /写入 T\d+ 字幕轨/ }).waitFor()
      assert.equal(matchRequests.length, 1)
      assert.equal(matchRequests[0].script_text, '今天出门坐地铁去上班。')
      assert.equal(matchRequests[0].retranscribe, false)
      await page.getByRole('button', { name: /写入 T\d+ 字幕轨/ }).click()
      const texts = await page.evaluate(() => window.ed.getState().project.subtitles.map(s => s.text))
      assert.ok(texts.includes('今天出门坐地铁去上班'))
      await press('Control+z')
      const afterUndo = await page.evaluate(() => window.ed.getState().project.subtitles.map(s => s.text))
      assert.ok(!afterUndo.includes('今天出门坐地铁去上班'))
    } finally {
      await page.unroute(path, handler)
    }
  })
  await test('menu-clip-video-audio-tracks', async () => {
    const readClip = () => page.evaluate(() => window.ed.getState().project.clips.find(c => c.id === 'B'))
    await rightClickClip()
    await menuButton('画面').click()
    await menuButton('顺时针旋转 90°').click()
    assert.equal((await readClip()).transform.rotation, 90)
    await rightClickClip()
    await menuButton('音频').click()
    await menuButton('开启人声增强').click()
    assert.equal((await readClip()).audio.voice_enhance, true)
    await rightClickClip()
    await menuButton('轨道').click()
    await menuButton('将片段设为入出点范围').click()
    assert.deepEqual((await snapshot()).range, [4, 8])
    await rightClickClip()
    await menuButton('画面').click()
    await menuButton('2×').click()
    assert.equal((await readClip()).speed, 2)
    await press('Control+z')
    assert.equal((await readClip()).speed, 1)
    await rightClickClip()
    await menuButton('轨道').click()
    await menuButton('移至新建视频轨 (V3)').click()
    assert.equal((await readClip()).track, 'V3')
  })
  await test('menu-clip-click-position', async () => {
    await rightClickClip()
    await menuButton('在此处添加标记').click()
    assert.equal(await page.evaluate(() => window.ed.getState().project.markers.at(-1).time), 6)
    await rightClickClip('V1', 5)
    await menuButton('在此处添加字幕').click()
    assert.deepEqual((await snapshot()).subs.at(-1).slice(1), [5, 8])
    await rightClickClip('V1', 7)
    await menuButton('预览原素材对应片段').click()
    const s = await snapshot()
    assert.deepEqual([s.mode, s.source], ['source', [3, 0, 4]])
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
  await test('multicam-monitor', async () => {
    const ffmpeg = process.env.FFMPEG || [
      join(root, '.conda_env/Library/bin/ffmpeg.exe'), join(root, '.conda_env/bin/ffmpeg'),
    ].find(existsSync) || 'ffmpeg'
    const videos = [...'ABCDEFGHI'].map((_, i) => execFileSync(ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=224x126:rate=25:duration=10',
      '-f', 'lavfi', '-i', 'sine=duration=10', '-vf', 'hue=h=' + (i * 39), '-c:v', 'libx264',
      '-crf', '30', '-g', '8', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
    ], { windowsHide: true, maxBuffer: 4000000 }).toString('base64'))
    await page.route('**/sound/sync-group', async route => {
      const { secondary_ids: ids } = route.request().postDataJSON()
      await route.fulfill({ contentType: 'application/x-ndjson', body: ids.map((id, i) => JSON.stringify({
        id, sync: { first: (i+1)/4, last: 10, rate: 1, offset: -(i+1)/4,
          correlation: 0.75, residual_ms: 1, anchors: 6 },
      })).join('\n') })
    })
    await page.setViewportSize({ width: 1100, height: 700 })
    await page.evaluate(videos => {
      const { project: p } = window.ed.getState()
      const assets = videos.map((s, i) => {
        const id = 'ABCDEFGHI'[i]
        return { ...p.assets[0], id, duration: 10, name: 'Cam ' + id + '.mp4',
          proxy_url: URL.createObjectURL(new Blob([Uint8Array.from(atob(s), c => c.charCodeAt(0))], { type: 'video/mp4' })) }
      })
      window.ed.setState({ project: { ...p, assets, clips: [{ ...p.clips[0], source_start: 1,
        source_end: 9, speed: 1.25 }], subtitles: [], bgm_clips: [] }, leftTab: 'audio' })
    }, videos)
    await page.getByText('多机位 ·', { exact: false }).first().click()
    await page.getByRole('button', { name: '全选', exact: true }).first().click()
    await page.getByRole('button', { name: /分析共同波形/ }).click()
    await page.getByRole('button', { name: /打开多机位监看 · 9 路/ }).click()
    const monitor = page.getByRole('dialog', { name: '多机位监看' })
    const pick = name => monitor.getByRole('button', { name: '切到机位 ' + name })
    await page.waitForFunction(() => {
      const views = Array.from(document.querySelectorAll('.vc-cameras video'))
      return views.length === 9 && views.every((v,i) => v.muted && v.readyState >= 2 &&
        Math.abs(v.currentTime - (3.5 - i/4)) < 0.025 && !v.seeking)
    }, undefined, { timeout: 12000 })
    if (process.env.VLOGCUT_MONITOR_SCREENSHOT) {
      // Seek completion may precede compositing the decoded frames.
      await settle()
      await page.screenshot({ path: process.env.VLOGCUT_MONITOR_SCREENSHOT })
    }
    assert.ok(await monitor.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight))
    await pick('B').click()
    assert.equal((await snapshot()).overlay.length, 1)
    await press('9')
    assert.equal(await pick('I').getAttribute('aria-pressed'), 'true')
    assert.deepEqual((await snapshot()).overlay[0].slice(1), [2, 1.5, 7])
    await press('Control+z')
    assert.equal(await pick('B').getAttribute('aria-pressed'), 'true')
    await press('Control+Shift+z')
    assert.equal(await pick('I').getAttribute('aria-pressed'), 'true')
    await press('ArrowRight')
    assert.equal((await snapshot()).playhead, 2.04)
    await press('Space')
    await page.waitForFunction(() => window.ed.getState().playhead > 2.32)
    await press('3')
    assert.ok(await page.evaluate(() => window.ed.getState().isPlaying), 'cut stopped the transport')
    const cutTime = (await snapshot()).playhead
    await page.waitForFunction(t => window.ed.getState().playhead > t + 0.25, cutTime)
    await press('Space')
    assert.equal(await pick('C').getAttribute('aria-pressed'), 'true')
    assert.ok(await page.evaluate(() => window.ed.getState().project.clips.slice(1).every(c =>
      c.track === 'V2' && c.sync_master_id === 'A' && !c.overlay_audio_enabled)))
    await press('1')
    assert.equal(await pick('A').getAttribute('aria-pressed'), 'true')
    assert.deepEqual((await snapshot()).main, [['A', 0, 1, 9]])
    await monitor.getByRole('slider').press('Home')
    await settle()
    assert.ok(await pick('I').isDisabled())
    await monitor.locator('.vc-camera-tile').last().getByRole('button', { name: /定位至/ }).click()
    assert.equal((await snapshot()).playhead, 0.8)
    await press('Escape')
    await monitor.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.vc-cameras video').count(), 0)
    const previous = await snapshot()
    // Keep the real UI and handlers but simulate an unbuilt proxy and a
    // locked V2. Neither a click nor a numeric shortcut may add a cut.
    await page.evaluate(() => {
      const { project } = window.ed.getState()
      window.urls = project.assets.map(a => a.proxy_url)
      window.ed.setState({ project: { ...project,
        assets: project.assets.map(a => a.id === 'B' ? { ...a, proxy_url: null } : a) } })
    })
    await page.getByRole('button', { name: /打开多机位监看/ }).click()
    await monitor.getByText('缺少代理，请在素材库重建').waitFor()
    assert.ok(await pick('B').isDisabled())
    await press('2')
    assert.deepEqual((await snapshot()).overlay, previous.overlay)
    await page.waitForFunction(() => !document.querySelector('button[aria-label="切到机位 C"]').disabled)
    await page.evaluate(() => {
      const { project } = window.ed.getState()
      window.ed.setState({ trackLocks: { V2: true }, project: { ...project, track_locks: { V2: true } } })
    })
    await monitor.getByText('请先解锁并显示 V2 轨道').waitFor()
    assert.ok(await pick('C').isDisabled())
    await press('3')
    assert.deepEqual((await snapshot()).overlay, previous.overlay)
    await press('Escape')
    await monitor.waitFor({ state: 'detached' })
    await page.evaluate(() => window.urls.forEach(url => URL.revokeObjectURL(url)))
  })
  await test('ui-caption-inheritance-and-overlay-selection', async () => {
    await page.evaluate(()=>window.ed.getState().selectSubtitle('sub'))
    const size = page.getByLabel('字幕字号',{exact:true})
    assert.equal(await size.inputValue(),'60')
    for (const input of [size, page.getByLabel('字幕垂直位置',{exact:true})]) {
      assert.ok(await input.evaluate(el=>el.offsetWidth >= 60 && el.scrollWidth <= el.clientWidth))
    }
    await size.fill('96')
    await size.press('Enter')
    assert.deepEqual(await page.evaluate(()=>{
      const p=window.ed.getState().project
      return [p.subtitle_style.font_size,p.subtitle_track_styles.T1.font_size,p.subtitles[0].style_override.font_size]
    }),[40,60,96])
    await page.evaluate(()=>window.ed.getState().addTextOverlay('chapter_title'))
    await page.evaluate(()=>window.ed.getState().selectSubtitle('sub'))
    await page.locator('[data-item-kind="ov"]').first().click()
    await page.getByLabel('主标题',{exact:true}).fill('沿着湖边走')
    assert.equal(await page.locator('.inspector-subtitles').count(),0)
    assert.deepEqual(await page.evaluate(()=>{
      const p=window.ed.getState().project
      return [p.text_overlays[0].text,p.subtitles[0].text]
    }),['沿着湖边走','TEST'])
  },{project:{...fixture,subtitle_style:{...fixture.subtitle_style,font_size:40},subtitle_track_styles:{T1:{font_size:60}}}})

  await test('ui-track-lock-and-undo', async () => {
    const lock = page.getByLabel('锁定 A2',{exact:true})
    const menu = page.getByLabel('A2 轨道选项',{exact:true})
    await lock.click()
    assert.ok(await menu.isDisabled())
    assert.equal((await snapshot()).music.length,1)
    await lock.click()
    await menu.click()
    await page.getByRole('button',{name:'移除 A2 及 1 个片段'}).click()
    assert.equal((await snapshot()).music.length,0)
    assert.equal(await page.locator('.tl-heading.tl-audio').count(),1)
    await page.locator('.vc-toast-undo').click()
    assert.equal((await snapshot()).music.length,1)
    assert.equal(await page.locator('.tl-heading.tl-audio').count(),2)
  },{project:{...fixture,bgm_clips:[{...fixture.bgm_clips[0],track_index:1}]}})

  await test('ui-transcript-standalone-and-linked', async () => {
    const original = (await snapshot()).main
    await page.getByRole('button',{name:'隐藏字幕',exact:true}).click()
    assert.deepEqual((await snapshot()).main,original)
    assert.ok(await page.evaluate(()=>window.ed.getState().project.subtitles[0].deleted))
    await page.locator('.vc-toast-undo').click()
    const cut = page.getByRole('button',{name:'剪除音画',exact:true})
    assert.match(await cut.innerText(),/2\.0s/)
    await cut.click()
    assert.deepEqual((await snapshot()).main,original)
    assert.match(await page.locator('.studio-toast').innerText(),/已锁定/)
    await page.evaluate(()=>window.ed.getState().toggleTrackLock('V1'))
    await cut.click()
    assert.ok(await page.evaluate(()=>window.ed.getState().project.clips.some(c=>c.disabled)))
    await page.locator('.vc-toast-undo').click()
    assert.deepEqual((await snapshot()).main,original)
  },{leftTab:'transcript',trackLocks:{V1:true},project:{...fixture,track_locks:{V1:true},subtitles:[
    ...fixture.subtitles,{...fixture.subtitles[0],id:'spoken',asset_id:'A',timeline_start:null,timeline_end:null},
  ]}})

  await test('ui-export-range-and-keyboard-focus', async () => {
    const button=page.locator('.vc-header .vc-export')
    await button.click()
    const dialog=page.locator('.vc-export-dialog')
    await dialog.getByText(/预计成片/).waitFor()
    assert.ok(await dialog.evaluate(el=>el.contains(document.activeElement)))
    assert.ok(await dialog.getByLabel('整条时间线',{exact:true}).isChecked())
    assert.match(await dialog.locator('.vc-export-footer').innerText(),/12 秒/)
    assert.equal(deliveryRequests.at(-1).data.options.range_start,null)
    await dialog.getByLabel('仅导出 I/O 选区',{exact:true}).check()
    await dialog.getByText(/预计成片/).waitFor()
    assert.match(await dialog.locator('.vc-export-footer').innerText(),/仅选区 · 2 秒/)
    assert.equal(await dialog.locator('.vc-range-ruler').getAttribute('aria-label'),'导出范围 00:01 至 00:03')
    const o=deliveryRequests.at(-1).data.options
    assert.deepEqual([o.range_start,o.range_end],[1,3])
    await dialog.getByLabel('输出目录',{exact:true}).press('Escape')
    await dialog.waitFor({state:'hidden'})
    assert.ok(await button.evaluate(el=>el===document.activeElement))
  },{timelineIn:1,timelineOut:3})

  await test('ui-workspace-and-toolbar-widths', async () => {
    for (const [width,height] of [[1100,700],[1280,720],[1366,768],[1440,900],[1920,1080]]) {
      await page.setViewportSize({width,height})
      await settle()
      for(const sel of ['.vc-header','.vc-monitor-bar','.tl-toolbar','.vc-import']) {
        assert.ok(await page.locator(sel).first().evaluate(el=>el.scrollWidth<=el.clientWidth+1),sel+' at '+width)
      }
    }
    assert.ok(await page.locator('.vc-lut-state').isDisabled())
    const button=page.getByLabel('工作区布局与显示')
    const choose=async name=>{
      await button.click()
      await page.locator('.vc-layout-pop').getByRole('button',{name,exact:true}).click()
    }
    const left=page.getByRole('separator',{name:'素材栏宽度'})
    await left.press('ArrowLeft')
    const saved=await left.getAttribute('aria-valuenow')
    await choose('专注预览')
    assert.ok(await page.locator('.vc-library').isHidden())
    assert.ok(await page.locator('.vc-settings').isHidden())
    await choose('专注调色')
    await page.getByText('重置本组',{exact:true}).first().waitFor()
    await choose('专注字幕')
    await page.getByLabel('字幕正文',{exact:true}).waitFor()
    await choose('标准剪辑')
    assert.equal(await left.getAttribute('aria-valuenow'),saved)
    await choose('紧凑')
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('vlogcut.workspace.v2')||'{}').density==='compact')
    assert.equal(await page.locator('.studio-app').getAttribute('data-density'),'compact')
    await page.locator('.vc-layout-pop').getByText('舒适',{exact:true}).click()
    await page.keyboard.press('Escape')
    await left.press('Home')
  })
  await test('ui-fit-long-video', async () => {
    await page.locator('.tl-scroll').evaluate(el=>{el.scrollLeft=600})
    await press('Shift+z')
    await settle()
    const [width,scroll,scale]=await page.evaluate(()=>{
      const el=document.querySelector('.tl-scroll')
      return [el.clientWidth,el.scrollLeft,window.ed.getState().pxPerSec]
    })
    assert.equal(scroll,0)
    assert.ok(scale>0 && scale*300<=width)
  },{project:{...fixture,clips:[{...fixture.clips[0],source_end:300}],assets:[{...fixture.assets[0],duration:300}],subtitles:[],bgm_clips:[]}})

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
