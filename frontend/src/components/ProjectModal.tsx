import React, { useState } from 'react'
import { FolderOpen, History, Plus, Trash2, X } from 'lucide-react'
import { useEditorStore } from '../store/editorStore'
import type { AspectRatio } from '../types'
import { formatShortDur } from '../utils/timeline'

export const ProjectModal: React.FC = () => {
  const {
    projects,
    project,
    projectModalOpen,
    setProjectModalOpen,
    openProject,
    createProject,
    deleteProject,
    restoreBackupForCurrentProject,
  } = useEditorStore()

  const [newName, setNewName] = useState('')
  const [newRatio, setNewRatio] = useState<AspectRatio>('16:9')

  if (!projectModalOpen) return null

  const handleCreate = async () => {
    await createProject(newName.trim() || `Vlog 草稿 ${new Date().toLocaleDateString()}`, newRatio)
    setNewName('')
  }

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="w-full max-w-lg bg-[#181A1F] border border-[#2D313B] rounded-xl shadow-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-[#262930] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FolderOpen className="w-4 h-4 text-[#00D4DA]" />
            <span className="font-semibold text-sm text-white">本地工程草稿箱 (F:\vlogcut-studio\projects)</span>
          </div>
          <button
            onClick={() => setProjectModalOpen(false)}
            className="p-1 rounded hover:bg-[#262A33] text-zinc-400 hover:text-white"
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
                  className={`p-2.5 rounded-lg border flex items-center justify-between cursor-pointer transition ${
                    active
                      ? 'bg-[#00D4DA]/10 border-[#00D4DA]'
                      : 'bg-[#121316] border-[#262930] hover:border-[#3B404E]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-zinc-100 flex items-center gap-2">
                      <span className="truncate">{p.name}</span>
                      <span className="text-[10px] px-1.5 py-0.2 rounded bg-[#23262F] text-zinc-400">
                        {p.aspect_ratio}
                      </span>
                    </div>
                    <div className="text-[10px] text-zinc-500 mt-0.5">
                      {p.asset_count} 个素材 · 时长 {formatShortDur(p.duration)} · 更新于 {p.updated_at}
                    </div>
                  </div>

                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      deleteProject(p.id)
                    }}
                    className="p-1.5 rounded hover:bg-red-500/20 text-zinc-500 hover:text-red-400"
                    title="删除草稿"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              )
            })}
          </div>

          {project && (
            <div className="pt-2 border-t border-[#262930] flex items-center justify-between text-[11px]">
              <span className="text-zinc-500">每次自动保存均保留滚动备份 (`project.backup.json`)</span>
              <button
                onClick={async () => {
                  await restoreBackupForCurrentProject()
                  setProjectModalOpen(false)
                }}
                className="px-2.5 py-1 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-200 flex items-center gap-1"
              >
                <History className="w-3 h-3" />
                <span>恢复当前工程上一份备份</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
