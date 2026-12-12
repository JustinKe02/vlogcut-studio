import { canvasRatios, canvasLabels } from '../utils/canvasAspect'
import React, { useEffect, useState } from 'react'
import { Copy, Film, FolderOpen, HardDrive, History, Plus, Search, Trash2, X } from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import type { AspectRatio, ProjectBackupInfo } from '../types'
import { formatShortDur } from '../utils/timeline'
import { resolveApiUrl } from '../utils/nativeBridge'
import './WorkspaceDialogs.css'

function DraftBackups({ projectId, name, busy, run }: {
  projectId: string; name: string; busy: boolean; run: (action: () => Promise<void>) => void
}) {
  const [backups, setBackups] = useState<ProjectBackupInfo[]>([])
  const [selected, setSelected] = useState('')
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  useEffect(() => {
    let cancelled = false
    api.listBackups(projectId).then(res => {
      if (cancelled) return
      const snapshots = res.backups || []
      setBackups(snapshots)
      setSelected(snapshots[0]?.filename || '')
      setStatus('ready')
    }).catch(() => {
      if (!cancelled) setStatus('error')
    })
    return () => { cancelled = true }
  }, [projectId])

  const restore = () => {
    if (!selected || useEditorStore.getState().project?.id !== projectId) return
    if (!window.confirm('将「' + name + '」恢复到快照「' + selected + '」吗？当前状态会保留在备份列表中。')) return
    run(async () => {
      const store = useEditorStore.getState()
      await store.restoreBackupForCurrentProject(selected)
      store.setProjectModalOpen(false)
    })
  }

  return <div className="vc-draft-backup">
    <div className="vc-backup-title">
      <History size={16} />
      <span className="truncate" title={name}>{name} 的备份</span>
      <span className="shrink-0">{status === 'ready' ? backups.length + ' 份快照' : ''}</span>
    </div>
    <div className="vc-draft-restore">
      <select aria-label="选择历史备份" value={selected} disabled={busy || !backups.length}
        onChange={e => setSelected(e.target.value)}>
        {!backups.length && <option value="">{status === 'loading' ? '正在读取备份…'
          : status === 'error' ? '备份读取失败，请重新打开草稿箱' : '暂无备份，保存工程时自动归档'}</option>}
        {backups.map(b => <option key={b.filename} value={b.filename}>
          {b.updated_at} · {b.filename} ({b.size_kb} KB)
        </option>)}
      </select>
      <button className="vc-btn" disabled={busy || !selected} onClick={restore}>恢复所选快照</button>
    </div>
  </div>
}

export const ProjectModal: React.FC = () => {
  const projects = useEditorStore(s => s.projects)
  const project = useEditorStore(s => s.project)
  const projectsDir = useEditorStore(s => s.systemInfo?.projects_dir)
  const open = useEditorStore(s => s.projectModalOpen)
  const setOpen = useEditorStore(s => s.setProjectModalOpen)
  const [newName, setNewName] = useState('')
  const [newRatio, setNewRatio] = useState<AspectRatio>('16:9')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (!open) setQuery('') }, [open])

  if (!open) return null
  const store = useEditorStore.getState()
  const drafts = projects.filter(p => p.name.toLowerCase().includes(query.trim().toLowerCase()))
  const run = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    try {
      await action()
    } catch (e) {
      store.showToast(e instanceof Error ? e.message : '工程操作失败，请重试', 'error')
    } finally {
      setBusy(false)
    }
  }

  const create = () => run(async () => {
    await store.createProject(newName.trim() || 'Vlog 草稿 ' + new Date().toLocaleDateString(), newRatio)
    if (!useEditorStore.getState().projectModalOpen) setNewName('')
  })

  return <div className="vc-dialog-shade" onKeyDown={e => {
    if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
      e.stopPropagation()
      setOpen(false)
    }
  }}>
    <section className="vc-work-dialog" role="dialog" aria-modal="true" aria-labelledby="vc-draft-title" aria-busy={busy}>
      <header>
        <div className="vc-dialog-title">
          <h2 id="vc-draft-title"><FolderOpen size={19} />本地草稿箱</h2>
          <span>{projects.length} 个工程</span>
        </div>
        <label className="vc-dialog-search">
          <Search size={15} />
          <input type="search" aria-label="搜索草稿" placeholder="搜索草稿" value={query}
            onChange={e => setQuery(e.target.value)} autoFocus />
        </label>
        <button className="vc-btn" aria-label="关闭草稿箱" title="关闭 (Esc)" onClick={() => setOpen(false)}>
          <X size={18} />
        </button>
      </header>

      <div className="vc-draft-create">
        <input value={newName} aria-label="新草稿名称" placeholder="新草稿名称" disabled={busy}
          onChange={e => setNewName(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void create() }} />
        <select aria-label="新草稿画幅" value={newRatio} disabled={busy}
          onChange={e => setNewRatio(e.target.value as AspectRatio)}>
          {canvasRatios.map(r=><option key={r} value={r}>{r} {canvasLabels[r]}</option>)}
        </select>
        <button className="vc-primary" disabled={busy} onClick={create}><Plus size={16} />新建草稿</button>
      </div>

      <div className="vc-draft-list">
        {!drafts.length && <div className="vc-draft-empty">
          {projects.length ? '没有匹配的草稿' : '暂无草稿，可在上方新建'}
          {query && <button className="vc-btn" onClick={() => setQuery('')}>清空搜索</button>}
        </div>}
        {drafts.map(p => {
          const active = project?.id === p.id
          const thumbnail = p.thumbnail_url
          return <div key={p.id} className="vc-draft-row" data-active={active}>
            <button disabled={busy} className="vc-draft-open" title={'打开「' + p.name + '」'}
              aria-current={active ? 'true' : undefined}
              onClick={() => run(async () => {
                await store.openProject(p.id)
                if (useEditorStore.getState().project?.id === p.id) setOpen(false)
              })}>
              <span className="vc-draft-image">
                <Film size={20} />
                {thumbnail?.startsWith('/') && !thumbnail.startsWith('//') &&
                  <img key={thumbnail} loading="lazy" alt="" src={resolveApiUrl(thumbnail)}
                    onError={e => { e.currentTarget.hidden = true }} />}
              </span>
              <span className="min-w-0">
                <span className="vc-draft-title">
                  <strong className="truncate">{p.name}</strong>
                  {active && <em>当前工程</em>}
                </span>
                <span className="vc-draft-meta">{p.aspect_ratio}　·　{p.asset_count} 个素材　·　{formatShortDur(p.duration)}</span>
              </span>
              <time dateTime={p.updated_at} title={'更新于 ' + p.updated_at}>{p.updated_at.replace('T', ' ').slice(0, 16)}</time>
            </button>
            <button disabled={busy} className="vc-btn" title="复制工程副本" aria-label={'复制 ' + p.name}
              onClick={() => run(() => store.duplicateProject(p.id))}><Copy size={16} /></button>
            <button disabled={busy} className="vc-btn vc-delete-draft" title="删除草稿" aria-label={'删除 ' + p.name}
              onClick={() => {
                if (window.confirm('确定要彻底删除工程草稿「' + p.name + '」吗？此操作无法撤销。')) {
                  void run(() => store.deleteProject(p.id))
                }
              }}><Trash2 size={16} /></button>
          </div>
        })}
      </div>
      {project && <DraftBackups key={project.id} projectId={project.id} name={project.name} busy={busy} run={run} />}
      {projectsDir && <div className="vc-draft-path" title={projectsDir}>
        <HardDrive size={14} /><span className="truncate">{projectsDir}</span>
      </div>}
    </section>
  </div>
}
