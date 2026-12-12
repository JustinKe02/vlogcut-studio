// Run via python -m tests.desktop.personal_flow after building the desktop UI.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'

const [origin, id] = process.argv.slice(2)
assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/)
assert.match(id,/^proj_[\w-]+$/)
const projectUrl = origin+'/api/projects/'+id
const artifacts = process.env.VLOGCUT_FLOW_ARTIFACTS
if (artifacts) mkdirSync(artifacts,{recursive:true})
const browser = process.env.CHROME ? await chromium.launch({executablePath:process.env.CHROME})
  : existsSync(chromium.executablePath()) ? await chromium.launch()
  : await chromium.launch({channel:'chrome'}).catch(()=>chromium.launch({channel:'msedge'}))
const page = await browser.newPage({viewport:{width:1600,height:1000},locale:'zh-CN'})
page.setDefaultTimeout(12000)
const failures=[]
page.on('pageerror',e=>failures.push(e.message))
page.on('response',r=>{
  if (r.status()>=400 && r.url().startsWith(origin+'/api/')) failures.push([r.status(),new URL(r.url()).pathname])
})
const shot=async name=>{
  if (artifacts) await page.screenshot({path:join(artifacts,name+'.png')})
}
const get=async url=>(await page.request.get(url)).json()
const checkLayout=async ()=>{
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  // The inner track canvas can be taller than its vertically scrollable viewport.
  const issues=await page.evaluate(()=>Array.from(document.querySelectorAll(
    '.vc-export-footer .vc-primary,.vc-primary.vc-export,.vc-timeline,.vc-effects,.vc-export-dialog'
  )).filter(el=>{
    const r=el.getBoundingClientRect()
    return r.width && (r.left<-1 || r.right>innerWidth+1 || r.top<-1 || r.bottom>innerHeight+1)
  }).map(el=>el.className))
  assert.deepEqual(issues,[])
}
const waitForEditor=async()=>{
  await page.locator('.tl-scroll [data-video-lane="V1"] .tl-clip').first().waitFor({timeout:35000})
  await page.locator('[data-loop-trail="beat"]').waitFor()
}
try {
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort())
  const p=await get(projectUrl)
  assert.equal(p.id,id)
  assert.equal(p.name,'海边一日')
  await page.goto(origin,{waitUntil:'domcontentloaded'})
  await waitForEditor()
  await page.locator('button[title="特效"]').first().click()
  const panel=page.locator('.vc-effects')
  await panel.getByRole('button',{name:/^转场/}).click()
  await panel.getByLabel('转场应用范围').selectOption('all')
  await panel.getByLabel('向上推拉',{exact:true}).click()
  await checkLayout()
  await shot('01-transitions')
  await panel.getByRole('button',{name:/^画面特效/}).click()
  await panel.getByLabel('区域聚光',{exact:true}).click()
  await page.locator('button[title="字幕"]').first().click()
  await page.locator('input[accept=".srt,.vtt"]').setInputFiles({
    name:'海边.vtt',mimeType:'text/vtt',
    buffer:Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.500\n新的一天\nA new day\n\n00:02.200 --> 00:04.500\n穿过小镇\nThrough town'),
  })
  await page.getByRole('button',{name:'字幕质检'}).click()
  await page.getByLabel('字幕文件语言').selectOption('both')
  await page.getByRole('button',{name:'VTT',exact:true}).click()
  await page.getByRole('button',{name:'导出 SRT / VTT',exact:true}).click()
  await page.getByRole('link',{name:'下载 VTT',exact:true}).waitFor()
  const draft=await get(projectUrl)
  assert.equal(draft.subtitles.length,2)
  assert.equal(draft.effect_clips[0].effect_type,'spotlight')
  assert.equal(draft.clips[2].timeline_start,3)
  await shot('02-captions')
  await page.reload({waitUntil:'domcontentloaded'})
  await waitForEditor()
  await page.locator('button[title="特效"]').first().click()
  await page.locator('.vc-effects').waitFor()
  await shot('03-reloaded')
  await page.locator('button.vc-export').click()
  const dialog=page.locator('.vc-export-dialog')
  assert.equal(await dialog.getByLabel('导出分辨率').inputValue(),'1080p')
  await dialog.getByRole('button',{name:'留存 4K'}).click()
  await dialog.getByText(/3840×2160/).first().waitFor()
  await checkLayout()
  await shot('04-delivery')
  for (const [width,height] of [[1366,768],[1280,720]]) {
    await page.setViewportSize({width,height})
    await checkLayout()
    await shot('04-delivery-'+width)
  }
  await page.setViewportSize({width:1600,height:1000})
  await dialog.getByLabel('导出分辨率').selectOption('1080p')
  await dialog.getByText(/1920×1080/).first().waitFor()
  const exportResponse=endpoint=>page.waitForResponse(r=>{
    const url=new URL(r.url())
    return url.origin+url.pathname===projectUrl+'/export/'+endpoint && url.searchParams.has('expected_revision') &&
      r.request().method()==='POST'
  })
  const queued=exportResponse('mp4')
  await dialog.locator('.vc-export-footer .vc-primary').click()
  const job=await (await queued).json()
  assert.ok(job.id,JSON.stringify(job))
  let result
  const deadline=Date.now()+100000
  while (Date.now()<deadline) {
    result=await get(origin+'/api/tasks/'+job.id)
    if (!['running','queued'].includes(result.status)) break
    await new Promise(resolve=>setTimeout(resolve,250))
  }
  assert.equal(result.status,'done',result.error||result.message)
  await dialog.getByText('上次导出完成',{exact:true}).waitFor()
  await shot('05-delivered')
  await dialog.getByLabel('关闭导出窗口').click()
  await page.getByLabel('另建多个画幅版本').click()
  const versions=page.getByRole('dialog',{name:'另建多个画幅版本'})
  for (const ratio of ['1:1','4:5']) await versions.getByLabel('另建 '+ratio,{exact:true}).click()
  await versions.getByLabel('新版本画面适配').selectOption('cover')
  assert.ok(await versions.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  await shot('06-versions')
  await versions.getByRole('button',{name:'确定'}).click()
  await page.locator('button.vc-export').click()
  await dialog.getByRole('button',{name:'留存 4K'}).click()
  const list=dialog.locator('.vc-export-versions')
  await list.locator('summary').click()
  await list.getByText(/2160×2700/).waitFor()
  await list.getByText(/2160×2160/).waitFor()
  await list.getByText(/3840×2160/).waitFor()
  await list.getByRole('checkbox').first().uncheck()
  await list.scrollIntoViewIfNeeded()
  await shot('07-batch-check')
  await page.setViewportSize({width:1280,height:720})
  await dialog.getByLabel('导出分辨率').selectOption('480p')
  await list.getByText(/480×600/).waitFor()
  await list.scrollIntoViewIfNeeded()
  await checkLayout()
  await shot('07-batch-small')
  const batchQueued=exportResponse('batch-sequences')
  await dialog.getByRole('button',{name:/批量导出所选 2 个序列/}).click()
  const batch=await (await batchQueued).json()
  assert.ok(batch.id,JSON.stringify(batch))
  await dialog.getByText('已批量导出 2 个序列',{exact:true}).waitFor({timeout:90000})
  const batchResult=await get(origin+'/api/tasks/'+batch.id)
  assert.equal(batchResult.status,'done')
  assert.deepEqual(batchResult.result.outputs.map(out=>out.verified.resolution),['480×480','480×600'])
  await page.reload({waitUntil:'domcontentloaded'})
  await waitForEditor()
  await checkLayout()
  await shot('08-versions-reloaded')
  assert.deepEqual(failures,[])
  console.log('PASS editor, captions, web socket, 4K preflight, small screens, verified delivery',result.result.verified)
} catch(error) {
  await shot('failure')
  console.error('page failures',failures,await page.locator('body').innerText().then(t=>t.slice(-1150)))
  throw error
} finally {
  await page.close()
  await browser.close()
}
