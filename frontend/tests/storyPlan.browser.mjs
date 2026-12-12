// Run from frontend: node tests/storyPlan.browser.mjs. No project, server or user media.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import postcss from 'postcss'
import tailwindcss from 'tailwindcss'

const frontend = fileURLToPath(new URL('../', import.meta.url))
const ffmpeg = process.env.FFMPEG || [
  resolve(frontend, '../.conda_env/Library/bin/ffmpeg.exe'), resolve(frontend, '../.conda_env/bin/ffmpeg'),
].find(existsSync) || 'ffmpeg'
const executablePath = process.env.CHROME || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome',
].find(existsSync)
const video = execFileSync(ffmpeg, [
  '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=180x240:rate=25:duration=4',
  '-c:v', 'libx264', '-g', '8', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov',
  '-f', 'mp4', 'pipe:1',
])
const bundle = await build({
  stdin: {
    contents: [
      "import { createRoot } from 'react-dom/client'",
      "import { useEditorStore as editor } from './src/store/editorStore'",
      "import { useInspectionStore as inspection } from './src/store/inspectionStore'",
      "import { api } from './src/api/client'",
      "import './src/components/MediaInspection/inspection.css'",
      "import { SelectionBoardPanel } from './src/components/SelectionBoard/SelectionBoardPanel'",
      "Object.assign(window, { editor, inspection, api, render: () => createRoot(document.getElementById('root')).render(<SelectionBoardPanel />) })",
    ].join('\n'),
    resolveDir: frontend, loader: 'tsx',
  },
  outdir: 'browser-test', format: 'iife', platform: 'browser', jsx: 'automatic',
  bundle: true, write: false, define: { 'process.env.NODE_ENV': '"production"' },
})
const indexCss = resolve(frontend, 'src/index.css')
const style = await postcss([tailwindcss({ content: [resolve(frontend, 'src/components/SelectionBoard/*.tsx').replaceAll('\\', '/')] })])
  .process(readFileSync(indexCss, 'utf8'), { from: indexCss })
const browser = await chromium.launch({ executablePath, headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 1230, height: 910 } })
  const errors = []
  page.on('pageerror', e => { errors.push(e.message); console.error(e.message) })
  await page.route('**/*', route => { errors.push(route.request().url()); return route.abort() })
  await page.setContent('<body class="inspection-workspace"><div id="root" class="inspection-content"></div></body>')
  await page.addStyleTag({ content: style.css })
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.css')).text })
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js')).text })
  await page.evaluate(encoded => {
    const { editor, inspection, api } = window
    const thumbnail_url = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="180" height="240"><rect width="180" height="240" fill="#1d6e66"/><circle fill="#a6e1b9" cx="90" cy="120" r="52"/></svg>')
    const proxy_url = URL.createObjectURL(new Blob([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], { type: 'video/mp4' }))
    editor.setState({
      project: { id: 'demo', revision: 3, active_sequence_id: 'main', aspect_ratio: '16:9',
        assets: [{ id: 'asset', media_type: 'video', proxy_url, thumbnail_url }] },
      flushPendingSave: async () => true, reloadCurrentProject: async () => {},
      showToast: (message, type) => { if (type === 'error') throw new Error(message) },
    })
    inspection.setState({
      loadedProjectId: 'demo', refreshSelection: async () => {}, loadInspectionData: async () => {},
      allSegments: ['a', 'b', 'c'].map(segment_id => ({ segment_id, review_status: 'KEEP' })),
    })
    api.listMusic = async () => [{ id: 'a'.repeat(64), name: 'Test track', duration: 90, bpm: 100 }]
    api.generateEditPlan = async (id, req) => {
      window.request = req
      const clips = [[0.4, 1], [1.2, 2.9], [3.1, 3.8]].map(([start, end], i) => ({
        order: i, asset_id: 'asset', asset_name: '素材 ' + (i + 1) + '.mp4', segment_id: 'abc'[i], track: 'V1',
        role: ['opener', 'body', 'ending'][i], audio_policy: 'keep_original', thumbnail_url,
        source_start: start, source_end: end, timeline_start: [0, 0.4, 1.9][i], timeline_end: [0.6, 2.1, 2.6][i],
        transition_in: i ? 'dissolve' : 'none', transition_duration: i ? 0.2 : 0,
        subtitle_ids: i === 1 && req.auto_subtitles ? ['talk'] : [],
        generated_subtitles: i === 1 && req.auto_subtitles ?
          [{ id: 'talk', source_start: start, source_end: end, text: '准备下班' }] : [],
        reason: ['林荫道骑行', '穿过隧道', '夜骑'][i],
      }))
      return {
        plan_id: 'snapshot', project_id: id, sequence_name: req.sequence_name, clips,
        estimated_duration_sec: 2.6, warnings: [], explanation: '按主题编排',
        project_settings: { story_mode: req.story_mode, auto_subtitles: req.auto_subtitles, target_aspect: req.target_aspect, analysis_count: 3, deep_count: 2 },
      }
    }
    api.executeProjectCommand = async (id, cmd) => {
      window.submitted = cmd
      return { ok: true, projectId: id, dry_run: false, newRevision: 4 }
    }
    window.render()
  }, video.toString('base64'))
  page.setDefaultTimeout(5000)
  const button = name => page.getByRole('button', { name, exact: true })
  const click = name => button(name).click()
  await click('通勤')
  await page.getByLabel('画幅筛选').selectOption('9:16')
  await click('生成粗剪方案')
  await button('从此顺播').waitFor()
  const req = await page.evaluate(() => window.request)
  assert.match(req.story_brief, /林荫道骑行/)
  assert.ok(req.story_mode && !req.avoid_sensitive && req.refine_moments && req.action_lut)
  assert.equal(req.duration_mode, 'content')
  assert.equal(req.music_id, 'auto')
  assert.equal(req.auto_subtitles, true)
  await page.getByText(/本机识别 1 条/).waitFor()
  await page.getByLabel('自动识别对白').uncheck()
  assert.equal(await button('应用到新时间轴').count(), 0)
  await page.getByLabel('自动识别对白').check()
  assert.ok(!req.story_brief.includes('避开'))
  assert.equal(req.target_aspect, '9:16')
  assert.equal(await page.locator('.rc-row img').count(), 3)
  for (const width of [1230, 770, 410]) {
    await page.setViewportSize({ width, height: 910 })
    const sizes = await page.locator('.rc-planner').evaluate(el => {
      const frame = el.querySelector('.rc-frame')
      return [el.scrollWidth - el.clientWidth, frame.clientWidth / frame.clientHeight,
        getComputedStyle(frame.firstElementChild).objectFit]
    })
    assert.ok(sizes[0] <= 1, 'unexpected overflow at ' + width)
    assert.ok(Math.abs(sizes[1] - 9 / 16) < 0.01, 'wrong crop at ' + width + ' ' + sizes)
    assert.equal(sizes[2], 'cover')
  }
  await page.setViewportSize({ width: 1230, height: 910 })
  if (process.env.STORY_SCREENSHOT) {
    const jpeg = await page.locator('.rc-planner').screenshot({ type: 'jpeg', quality: 75 })
    console.log('JPEG ' + jpeg.toString('base64'))
  }
  await click('从此顺播')
  await page.waitForFunction(() => {
    const player = document.querySelector('.rc-screen video')
    return player && !player.paused && player.currentTime >= 0.4 && player.currentTime < 1
  })
  await page.waitForFunction(() => {
    const player = document.querySelector('.rc-screen video')
    return document.querySelectorAll('.rc-row')[1].dataset.active === 'true' &&
      player && !player.paused && player.currentTime >= 1.2 && player.currentTime < 2.9
  })
  await page.locator('.rc-caption', { hasText: '准备下班' }).waitFor()
  await click('停止')
  assert.equal(await page.locator('.rc-screen video').count(), 0)
  await click('从第 1 镜顺播')
  await click('下一镜')
  await click('停止')
  assert.equal(await page.locator('.rc-row[data-active=true] strong').innerText().then(text => text.includes('素材 2')), true)
  await click('移除第 2 镜')
  assert.equal(await page.locator('.rc-row').count(), 2)
  await page.getByText(/本机识别 0 条/).waitFor()
  await click('还原方案')
  assert.equal(await page.locator('.rc-row').count(), 3)
  await click('下移第 1 镜')
  await click('上移第 3 镜')
  await click('移除第 2 镜')
  await page.getByLabel('主题、顺序和想避开的内容').fill('改成旅行')
  assert.equal(await button('应用到新时间轴').count(), 0)
  await click('还原设置')
  await click('应用到新时间轴')
  const cmd = await page.evaluate(() => window.submitted)
  assert.deepEqual(cmd.payload.edit_plan.selected_segments, ['b', 'a'])
  assert.deepEqual(cmd.payload.edit_plan.subtitle_references, ['talk'])
  assert.equal(cmd.payload.edit_plan.clips[0].generated_subtitles[0].text, '准备下班')
  assert.equal(cmd.payload.edit_plan.estimated_duration_sec, 2.1)
  assert.equal(cmd.expectedRevision, 3)
  assert.ok(cmd.payload.create_new_sequence)
  await click('常规粗剪')
  await click('生成粗剪方案')
  await button('从此顺播').waitFor()
  assert.equal(await page.locator('.rc-frame img').evaluate(el => getComputedStyle(el).objectFit), 'contain')
  assert.equal(await page.evaluate(() => window.request.story_mode), false)
  assert.equal(await page.evaluate(() => window.request.auto_subtitles), false)
  assert.deepEqual(errors, [])
  console.log('PASS story planner, 3 layouts, proxy range playback, draft edits, new sequence, regular mode')
} finally {
  await browser.close()
}
