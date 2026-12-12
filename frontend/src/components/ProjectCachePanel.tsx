import { useState } from 'react'
import { HardDrive, Trash2 } from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import type { CacheScope, CacheStats, CleanupPreview, ProjectCache } from '../types'
import './ProjectCachePanel.css'

function size(mb: number) {
  if (mb >= 1024) return (mb / 1024).toFixed(2) + ' GB'
  if (mb > 0 && mb < 0.1) return '< 0.1 MB'
  return mb.toFixed(1) + ' MB'
}

function readLimit(id: string) {
  try {
    const n = Number(localStorage.getItem('vlogcut.cache-limit-gb.' + id))
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch { return 0 }
}

const used = (p: ProjectCache) => p.proxies_mb + p.thumbs_mb

function Budget({ project, onChange }: { project: ProjectCache; onChange: () => void }) {
  const limit = readLimit(project.id)
  const [value, setValue] = useState(String(limit || ''))
  const [error, setError] = useState('')
  const ratio = limit ? used(project) / (limit * 1024) : 0
  return <div className="vc-space-budget">
    <div>
      <div className="flex justify-between gap-1">
        <span>代理与缩略图 · {size(used(project))}</span>
        <span className={ratio > 1 ? 'text-amber-300' : 'text-zinc-400'}>
          {limit ? (ratio > 1 ? '超出 ' + size(used(project) - limit * 1024) : '已用 ' + Math.round(ratio * 100) + '%') : '未设提醒'}
        </span>
      </div>
      {limit > 0 && <progress aria-label="代理与缩略图预算使用比例" value={Math.min(1, ratio)} max="1" />}
    </div>
    <form onSubmit={e => {
      e.preventDefault()
      try {
        const key = 'vlogcut.cache-limit-gb.' + project.id
        if (Number(value) > 0) localStorage.setItem(key, String(Number(value)))
        else localStorage.removeItem(key)
        setError('')
        onChange()
      } catch { setError('无法保存本机提醒设置') }
    }}>
      <label>预算 <input aria-label="工程缓存预算（GB）" type="number" min="0" max="100000" step="0.1"
        placeholder="不限" value={value} onChange={e => setValue(e.target.value)} /> GB</label>
      <button type="submit" className="vc-btn" disabled={Number(value) === limit}>{Number(value) > 0 ? '保存' : '取消预算'}</button>
    </form>
    {error && <span role="alert">{error}</span>}
  </div>
}

export function ProjectCachePanel({ cache, onChange }: { cache: CacheStats; onChange: (next: CacheStats) => void }) {
  const active = useEditorStore(s => s.project)
  const [id, setId] = useState(active?.id || '')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [pending, setPending] = useState<{ scope: CacheScope; report: CleanupPreview }>()
  const projects = cache.projects || []
  const selected = projects.find(p => p.id === id)
  const stats = selected || cache
  const over = projects.filter(p => readLimit(p.id) > 0 && used(p) > readLimit(p.id) * 1024)
  const isExport = pending?.scope.targets.includes('exports')
  const canClean = id === '*' || Boolean(selected)
  const actions = useEditorStore.getState

  async function preview(exports: boolean) {
    if (busy || !canClean) return
    setBusy(true)
    setPending(undefined)
    setFeedback('')
    try {
      if (!await actions().flushPendingSave() || actions().saveStatus !== 'saved')
        throw new Error('请先保存当前工程，再核对清理范围')
      const scope: CacheScope = { targets: exports ? ['exports'] : ['proxies', 'thumbs'], project_id: selected?.id ?? null }
      const report = await api.previewCleanup(scope)
      setPending({ scope, report })
    } catch (e) {
      setFeedback(e instanceof Error ? e.message : '无法预览清理范围')
    } finally { setBusy(false) }
  }

  async function clean() {
    if (busy || !pending?.report.count) return
    const { report, scope } = pending
    setPending(undefined)
    setBusy(true)
    try {
      if (!await actions().flushPendingSave() || actions().saveStatus !== 'saved')
        throw new Error('当前工程未保存，已停止清理')
      const result = await api.cleanCache(scope, report.token)
      onChange(result.cache)
      const summary = '已清理 ' + result.removed_count + ' 个文件，释放 ' + size(result.freed_mb) +
        (result.failed_count ? '，另有 ' + result.failed_count + ' 个文件未能删除' : '')
      if (!scope.targets.includes('exports') && report.projects.some(p => p.id === actions().project?.id)) {
        try { await actions().reloadCurrentProject() } catch {
          setFeedback(summary + '。工程刷新失败，请重新打开草稿。')
          return
        }
      }
      setFeedback(summary)
    } catch (e) {
      setFeedback(e instanceof Error ? e.message : '清理失败，请重新预览')
    } finally { setBusy(false) }
  }

  return <section className="vc-space" aria-label="工程空间管理" aria-busy={busy}>
    <header>
      <strong><HardDrive size={15} />工程空间管理</strong>
      <span title={cache.models_dir}>共享模型 {size(cache.models_mb)}</span>
    </header>
    <select aria-label="清理范围" value={id} disabled={busy} onChange={e => {
      setId(e.target.value)
      setPending(undefined)
      setFeedback('')
    }}>
      {!selected && id !== '*' && <option value={id} disabled>请选择工程</option>}
      {projects.map(p => <option key={p.id} value={p.id}>
        {p.id === active?.id ? '当前工程 · ' : ''}{p.name} · {p.id.slice(-6)}{over.includes(p) ? ' · 已超预算' : ''}
      </option>)}
      <option value="*">全部工程（{projects.length}）</option>
    </select>
    {over.length > 0 && <small className="text-amber-300">{over.length} 个工程超过缓存预算 · {over.map(p => p.name).join('、')}</small>}
    <div className="vc-space-counts">
      {Object.entries({ '流畅代理': stats.proxies_mb, '缩略图': stats.thumbs_mb, '音轨与波形': stats.audio_mb, '导出文件': stats.exports_mb })
        .map(([key, mb]) => <div key={key}><span>{key}</span><b>{size(mb)}</b></div>)}
    </div>
    {selected && <Budget key={id} project={selected} onChange={() => setFeedback('已更新本机预算 · ' + (readLimit(id) || '不限') + (readLimit(id) ? ' GB' : ''))} />}
    <small>预算只在此处提醒，不自动删除文件。清理前可核对工程、文件示例和预计释放空间。</small>
    <div className="vc-space-actions">
      <button disabled={busy || !canClean} className="vc-btn" onClick={() => void preview(false)}>预览代理与缩略图清理</button>
      <button disabled={busy || !canClean} className="vc-btn" onClick={() => void preview(true)}>预览导出文件清理</button>
      {active && id === active.id && active.assets.some(a => a.proxy_status !== 'done') &&
        <button disabled={busy} className="vc-btn" onClick={() => void actions().rebuildProjectProxies([], false)}>重建缺失代理</button>}
    </div>
    {pending && <div className="vc-space-preview">
      <strong>{isExport ? '历史导出文件' : '代理与缩略图'} · {pending.report.count} 个文件 · 约 {size(pending.report.bytes / 1048576)}</strong>
      {pending.report.protected_count > 0 && <small>另有 {pending.report.protected_count} 项已保护或跳过。</small>}
      <div className="vc-space-list">
        {pending.report.projects.map(p => <div key={p.id}>
          <b>{p.name} · {p.id.slice(-6)} · {p.count} 个文件 · {size(p.bytes / 1048576)}</b>
          {p.examples.map(name => <small key={name}>{name}</small>)}
        </div>)}
      </div>
      {pending.report.count > 0 && <small className="text-amber-300">
        {isExport ? '将永久删除清单中的成品、字幕或素材包等导出文件，无法撤销。' : '清理后预览可能变慢，可在素材库重建代理。'}</small>}
      <div className="vc-space-actions">
        <button className="vc-btn" onClick={() => setPending(undefined)}>取消</button>
        {pending.report.count > 0 && <button className="vc-btn" data-clean-confirm onClick={() => void clean()}>
          <Trash2 size={13} />确认删除 {pending.report.count} 个文件
        </button>}
      </div>
    </div>}
    {(busy || feedback) && <div role="status">{busy ? '正在核对工程文件…' : feedback}</div>}
  </section>
}
