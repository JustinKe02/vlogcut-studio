import React, { useEffect, useState } from 'react'
import { Copy, FolderOpen, History, Plus, Trash2, X } from 'lucide-react'
import { api } from '../api/client'
import { useEditorStore } from '../store/editorStore'
import type { AspectRatio, ProjectBackupInfo } from '../types'
import { formatShortDur } from '../utils/timeline'

export const ProjectModal: React.FC = () => {
  const projects = useEditorStore((s) => s.projects)
  const project = useEditorStore((s) => s.project)
  const systemInfo = useEditorStore((s) => s.systemInfo)
  const projectModalOpen = useEditorStore((s) => s.projectModalOpen)
  const setProjectModalOpen = useEditorStore((s) => s.setProjectModalOpen)
  const openProject = useEditorStore((s) => s.openProject)
  const createProject = useEditorStore((s) => s.createProject)
  const duplicateProject = useEditorStore((s) => s.duplicateProject)
  const deleteProject = useEditorStore((s) => s.deleteProject)
  const restoreBackupForCurrentProject = useEditorStore((s) => s.restoreBackupForCurrentProject)

  const [newName, setNewName] = useState('')
  const [newRatio, setNewRatio] = useState<AspectRatio>('16:9')
  const [backups, setBackups] = useState<ProjectBackupInfo[]>([])
  const [selectedBackup, setSelectedBackup] = useState('')

  useEffect(() => {
    if (!projectModalOpen || !project) {
      setBackups([])
      setSelectedBackup('')
      return
    }
    let cancelled = false
    api
      .listBackups(project.id)
      .then((res) => {
        if (cancelled) return
        const list = res.backups || []
        setBackups(list)
        setSelectedBackup(list[0]?.filename || '')
      })
      .catch(() => {
        if (!cancelled) {
          setBackups([])
          setSelectedBackup('')
        }
      })
    return () => {
      cancelled = true
    }
  }, [projectModalOpen, project?.id])

  if (!projectModalOpen) return null

  const handleCreate = async () => {
    await createProject(newName.trim() || `Vlog 草稿 ${new Date().toLocaleDateString()}`, newRatio)
    setNewName('')
  }

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="w-full max-w-xl bg-[#181A1F] border border-[#2D313B] rounded-xl shadow-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-[#262930] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <FolderOpen className="w-4 h-4 text-[#00D4DA] shrink-0" />
            <span className="font-semibold text-sm text-white truncate">
              本地工程草稿箱
              {systemInfo?.projects_dir ? ` (${systemInfo.projects_dir})` : ''}
            </span>
          </div>
          <button
            onClick={() => setProjectModalOpen(false)}
            className="p-1 rounded hover:bg-[#262A33] text-zinc-400 hover:text-white shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-4">
          {/* Create New Project Row */}
          <div className="flex gap-2">
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleCreate()
              }}
              placeholder="输入新 Vlog 草稿名称..."
              className="flex-1 bg-[#121316] border border-[#2D313B] focus:border-[#00D4DA] rounded-md px-2.5 py-1.5 text-xs text-zinc-100 outline-none"
            />
            <select
              value={newRatio}
              onChange={(e) => setNewRatio(e.target.value as AspectRatio)}
              className="bg-[#121316] border border-[#2D313B] rounded-md px-2 py-1.5 text-xs text-zinc-200"
            >
              <option value="16:9">16:9 横屏</option>
              <option value="9:16">9:16 竖屏</option>
              <option value="4:3">4:3</option>
            </select>
            <button
              onClick={handleCreate}
              className="px-3 py-1.5 rounded-md bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] font-semibold text-xs flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>新建</span>
            </button>
          </div>

          {/* Existing Projects */}
          <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
            {projects.map((p) => {
              const active = project?.id === p.id
              return (
                <div
                  key={p.id}
                  onClick={async () => {
                    await openProject(p.id)
                    setProjectModalOpen(false)
                  }}
                  className={`p-2.5 rounded-lg border flex items-center justify-between gap-2 cursor-pointer transition ${
                    active
                      ? 'bg-[#00D4DA]/10 border-[#00D4DA]'
                      : 'bg-[#121316] border-[#262930] hover:border-[#3B404E]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-zinc-100 flex items-center gap-2">
                      <span className="truncate">{p.name}</span>
                      <span className="text-[10px] px-1.5 py-0.2 rounded bg-[#23262F] text-zinc-400 shrink-0">
                        {p.aspect_ratio}
                      </span>
                    </div>
                    <div className="text-[10px] text-zinc-500 mt-0.5">
                      {p.asset_count} 个素材 · 时长 {formatShortDur(p.duration)} · 更新于 {p.updated_at}
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        duplicateProject(p.id)
                      }}
                      className="p-1.5 rounded hover:bg-[#262B36] text-zinc-400 hover:text-[#00D4DA]"
                      title="复制工程副本"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        if (window.confirm(`确定要彻底删除工程草稿「${p.name}」吗？此操作无法撤销。`)) {
                          deleteProject(p.id)
                        }
                      }}
                      className="p-1.5 rounded hover:bg-red-500/20 text-zinc-500 hover:text-red-400"
                      title="删除草稿"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>

          {project && (
            <div className="pt-3 border-t border-[#262930] space-y-2 text-[11px]">
              <div className="flex items-center justify-between">
                <span className="text-zinc-300 font-medium flex items-center gap-1.5">
                  <History className="w-3.5 h-3.5 text-amber-300" />
                  <span>当前工程多代滚动备份 ({backups.length} 份快照)</span>
                </span>
                <span className="text-[10px] text-zinc-500">每次保存自动滚动归档</span>
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={selectedBackup}
                  onChange={(e) => setSelectedBackup(e.target.value)}
                  disabled={backups.length === 0}
                  className="flex-1 bg-[#121316] border border-[#2D313B] rounded-md px-2 py-1.5 text-[11px] font-mono text-zinc-200 disabled:opacity-50"
                >
                  {backups.length === 0 ? (
                    <option value="">暂无历史备份快照</option>
                  ) : (
                    backups.map((b) => (
                      <option key={b.filename} value={b.filename}>
                        {b.updated_at} · {b.filename} ({b.size_kb} KB)
                      </option>
                    ))
                  )}
                </select>
                <button
                  disabled={backups.length === 0}
                  onClick={async () => {
                    if (
                      !window.confirm(
                        `确定将当前工程恢复到快照「${selectedBackup || '上一份备份'}」吗？当前未恢复前的状态仍会保留在备份列表。`,
                      )
                    ) {
                      return
                    }
                    await restoreBackupForCurrentProject(selectedBackup || undefined)
                    setProjectModalOpen(false)
                  }}
                  className="px-2.5 py-1.5 rounded bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-40 border border-amber-500/40 text-amber-200 flex items-center gap-1 shrink-0"
                >
                  <History className="w-3 h-3" />
                  <span>恢复所选快照</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
