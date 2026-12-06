import React, { useEffect, useMemo } from 'react'
import {
  AlertTriangle,
  Bot,
  Check,
  CheckSquare,
  Copy,
  Film,
  Filter,
  HelpCircle,
  LayoutGrid,
  Loader2,
  Mic,
  Mountain,
  Package,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Users,
  Utensils,
  X,
} from 'lucide-react'
import { useEditorStore } from '../../store/editorStore'
import {
  type InspectionPreset,
  type InspectionSortBy,
  matchesInspectionPreset,
  useInspectionStore,
  VLOG_MODE_LABELS,
} from '../../store/inspectionStore'
import type { ReviewStatus, VlogMode } from '../../types'
import { InspectionAgentPanel } from '../AgentPanel/InspectionAgentPanel'
import { HighlightReviewPanel } from '../HighlightReview/HighlightReviewPanel'
import { SceneBrowserGrid } from '../SceneBrowser/SceneBrowserGrid'
import { SelectionBoardPanel } from '../SelectionBoard/SelectionBoardPanel'

const PRESET_ITEMS: Array<{
  id: InspectionPreset
  label: string
  icon: React.ReactNode
}> = [
  { id: 'all', label: '全部镜头', icon: <LayoutGrid className="w-3.5 h-3.5" /> },
  { id: 'people', label: '人物镜头', icon: <Users className="w-3.5 h-3.5" /> },
  { id: 'scenery', label: '风景镜头', icon: <Mountain className="w-3.5 h-3.5" /> },
  { id: 'food', label: '美食镜头', icon: <Utensils className="w-3.5 h-3.5" /> },
  { id: 'speech', label: '口播镜头', icon: <Mic className="w-3.5 h-3.5" /> },
  { id: 'high_score', label: '高分镜头', icon: <Sparkles className="w-3.5 h-3.5" /> },
  { id: 'issues', label: '模糊·曝光·抖动异常', icon: <AlertTriangle className="w-3.5 h-3.5" /> },
  { id: 'duplicates', label: '重复候选', icon: <Copy className="w-3.5 h-3.5" /> },
  { id: 'unreviewed', label: '尚未审核', icon: <HelpCircle className="w-3.5 h-3.5" /> },
]

export const MediaInspectionWorkspace: React.FC = () => {
  const project = useEditorStore((s) => s.project)
  const tasks = useEditorStore((s) => s.tasks)
  const openExportModal = useEditorStore((s) => s.openExportModal)
  const projectId = project?.id || ''

  const workspaceMode = useInspectionStore((s) => s.workspaceMode)
  const activeInspectTab = useInspectionStore((s) => s.activeInspectTab)
  const loadedProjectId = useInspectionStore((s) => s.loadedProjectId)
  const allSegments = useInspectionStore((s) => s.allSegments)
  const segments = useInspectionStore((s) => s.segments)
  const selectedBatchIds = useInspectionStore((s) => s.selectedBatchIds)
  const duplicates = useInspectionStore((s) => s.duplicates)
  const searchQuery = useInspectionStore((s) => s.searchQuery)
  const searchActive = useInspectionStore((s) => s.searchActive)
  const filters = useInspectionStore((s) => s.filters)
  const vlogMode = useInspectionStore((s) => s.vlogMode)
  const isRunning = useInspectionStore((s) => s.isRunning)
  const loading = useInspectionStore((s) => s.loading)
  const showAgentDrawer = useInspectionStore((s) => s.showAgentDrawer)

  const setActiveInspectTab = useInspectionStore((s) => s.setActiveInspectTab)
  const setShowAgentDrawer = useInspectionStore((s) => s.setShowAgentDrawer)
  const setWorkspaceMode = useInspectionStore((s) => s.setWorkspaceMode)
  const setVlogMode = useInspectionStore((s) => s.setVlogMode)
  const setSearchQuery = useInspectionStore((s) => s.setSearchQuery)
  const clearSearch = useInspectionStore((s) => s.clearSearch)
  const loadInspectionData = useInspectionStore((s) => s.loadInspectionData)
  const startInspection = useInspectionStore((s) => s.startInspection)
  const applyFilter = useInspectionStore((s) => s.applyFilter)
  const runSearch = useInspectionStore((s) => s.runSearch)
  const selectSegment = useInspectionStore((s) => s.selectSegment)
  const setSelectedBatchIds = useInspectionStore((s) => s.setSelectedBatchIds)
  const clearBatchSelect = useInspectionStore((s) => s.clearBatchSelect)
  const batchSetStatus = useInspectionStore((s) => s.batchSetStatus)
  const setSegmentStatus = useInspectionStore((s) => s.setSegmentStatus)
  const toggleFavorite = useInspectionStore((s) => s.toggleFavorite)
  const undoLastCommand = useInspectionStore((s) => s.undoLastCommand)
  const rescore = useInspectionStore((s) => s.rescore)
  const removeAssetsFromProject = useInspectionStore((s) => s.removeAssetsFromProject)

  // Detect active background inspection task
  const activeInspectTask = useMemo(
    () =>
      tasks.find(
        (t) =>
          t.kind === 'inspection' &&
          (!projectId || t.project_id === projectId) &&
          (t.status === 'running' || t.status === 'queued'),
      ) || null,
    [tasks, projectId],
  )
  const inspectingNow = isRunning || Boolean(activeInspectTask)

  // Load inspection data when project opens/changes in inspect mode
  useEffect(() => {
    if (workspaceMode === 'inspect' && projectId && loadedProjectId !== projectId) {
      void loadInspectionData(projectId)
    }
  }, [workspaceMode, projectId, loadedProjectId, loadInspectionData])

  // Preset & Status counts computed live from allSegments
  const presetCounts = useMemo(() => {
    const map: Record<InspectionPreset, number> = {
      all: allSegments.length,
      people: 0,
      scenery: 0,
      food: 0,
      speech: 0,
      high_score: 0,
      issues: 0,
      duplicates: 0,
      unreviewed: 0,
    }
    for (const seg of allSegments) {
      if (matchesInspectionPreset(seg, 'people')) map.people++
      if (matchesInspectionPreset(seg, 'scenery')) map.scenery++
      if (matchesInspectionPreset(seg, 'food')) map.food++
      if (matchesInspectionPreset(seg, 'speech')) map.speech++
      if (matchesInspectionPreset(seg, 'high_score')) map.high_score++
      if (matchesInspectionPreset(seg, 'issues')) map.issues++
      if (matchesInspectionPreset(seg, 'duplicates')) map.duplicates++
      if (matchesInspectionPreset(seg, 'unreviewed')) map.unreviewed++
    }
    return map
  }, [allSegments])

  const statusCounts = useMemo(() => {
    const counts: Record<ReviewStatus, number> = {
      KEEP: 0,
      MAYBE: 0,
      REJECT: 0,
      UNREVIEWED: 0,
    }
    for (const seg of allSegments) {
      counts[seg.review_status] = (counts[seg.review_status] || 0) + 1
    }
    return counts
  }, [allSegments])

  // Assets whose ALL segments are marked REJECT (safe to one-click remove from project)
  const fullyRejectedAssetIds = useMemo(() => {
    const byAsset = new Map<string, ReviewStatus[]>()
    for (const seg of allSegments) {
      const list = byAsset.get(seg.asset_id) || []
      list.push(seg.review_status)
      byAsset.set(seg.asset_id, list)
    }
    const ids: string[] = []
    byAsset.forEach((statuses, aid) => {
      if (statuses.length > 0 && statuses.every((st) => st === 'REJECT')) {
        ids.push(aid)
      }
    })
    return ids
  }, [allSegments])

  const selectedBatchAssetIds = useMemo(() => {
    const idSet = new Set(selectedBatchIds)
    const assetsSet = new Set<string>()
    for (const seg of allSegments) {
      if (idSet.has(seg.segment_id)) {
        assetsSet.add(seg.asset_id)
      }
    }
    return Array.from(assetsSet)
  }, [selectedBatchIds, allSegments])

  // Inspection-mode Keyboard Shortcuts
  useEffect(() => {
    if (workspaceMode !== 'inspect') return

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const isEditingText =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      if (isEditingText) return

      const ed = useEditorStore.getState()
      const anyModalOpen = Boolean(
        ed.cropModalClipId ||
          ed.exportModalOpen ||
          ed.projectModalOpen ||
          ed.shortcutsModalOpen ||
          ed.cacheModalOpen ||
          ed.coverModalOpen,
      )
      if (anyModalOpen) return

      const pid = ed.project?.id
      if (!pid) return

      const st = useInspectionStore.getState()
      const key = e.key.toLowerCase()
      const mod = e.ctrlKey || e.metaKey

      // Ctrl/Cmd + Z -> UNDO ProjectCommand
      if (mod && key === 'z') {
        e.preventDefault()
        void st.undoLastCommand(pid)
        return
      }
      if (mod || e.altKey) return

      const visibleIds = st.searchActive
        ? st.searchHits.map((h) => h.segment_id)
        : st.segments.map((s) => s.segment_id)

      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        if (!visibleIds.length) return
        e.preventDefault()
        const curIdx = st.selectedSegmentId ? visibleIds.indexOf(st.selectedSegmentId) : -1
        const nextIdx =
          e.key === 'ArrowRight'
            ? curIdx < 0
              ? 0
              : Math.min(visibleIds.length - 1, curIdx + 1)
            : curIdx <= 0
              ? 0
              : curIdx - 1
        void st.selectSegment(pid, visibleIds[nextIdx])
        return
      }

      if (!st.selectedSegmentId) return

      if (key === '1' || key === 'k') {
        e.preventDefault()
        void st.setSegmentStatus(pid, st.selectedSegmentId, 'KEEP')
      } else if (key === '2' || key === 'm') {
        e.preventDefault()
        void st.setSegmentStatus(pid, st.selectedSegmentId, 'MAYBE')
      } else if (key === '3' || key === 'x') {
        e.preventDefault()
        void st.setSegmentStatus(pid, st.selectedSegmentId, 'REJECT')
      } else if (key === 'f') {
        e.preventDefault()
        void st.toggleFavorite(pid, st.selectedSegmentId)
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [workspaceMode, setSegmentStatus, toggleFavorite, undoLastCommand, selectSegment])

  const hasAssets = (project?.assets?.length ?? 0) > 0
  const hasSegments = allSegments.length > 0

  const handleModeChange = (mode: VlogMode) => {
    setVlogMode(mode)
    if (projectId && hasSegments) {
      void rescore(projectId, mode)
    }
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#0D0E10] overflow-hidden">
      {/* Top Sub-Header */}
      <div className="px-3.5 py-2 bg-[#14161B] border-b border-[#242833] flex flex-wrap items-center justify-between gap-2.5 shrink-0">
        {/* Left: Start / Re-run Inspection + Vlog Mode */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => projectId && void startInspection(projectId, hasSegments)}
            disabled={inspectingNow || !hasAssets}
            className="px-3 py-1.5 rounded-lg bg-gradient-to-r from-[#00D4DA] to-emerald-400 hover:brightness-110 disabled:opacity-50 text-[#090B0E] font-bold text-xs flex items-center gap-1.5 shadow-sm shadow-cyan-500/20 transition"
            title={hasAssets ? '运行本地镜头切分、内容理解、画质检测、去重与五维精彩评分' : '请先在工程中导入素材'}
          >
            {inspectingNow ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : hasSegments ? (
              <RefreshCw className="w-3.5 h-3.5" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" />
            )}
            <span>
              {inspectingNow
                ? activeInspectTask
                  ? `AI 初检中 ${Math.round(activeInspectTask.progress)}%`
                  : 'AI 初检启动中...'
                : hasSegments
                  ? '重新初检'
                  : '开始 AI 素材初检'}
            </span>
          </button>

          <select
            value={vlogMode}
            onChange={(e) => handleModeChange(e.target.value as VlogMode)}
            className="bg-[#1B1E26] border border-[#2C313E] hover:border-[#3D4456] rounded-lg px-2.5 py-1.5 text-xs text-zinc-100 outline-none"
            title="切换 Vlog 评分与排序模式"
          >
            {(Object.keys(VLOG_MODE_LABELS) as VlogMode[]).map((m) => (
              <option key={m} value={m}>
                模式：{VLOG_MODE_LABELS[m]}
              </option>
            ))}
          </select>

          {/* Sub-view Switcher */}
          <div className="flex items-center bg-[#101217] p-0.5 rounded-lg border border-[#262A35]">
            <button
              onClick={() => setActiveInspectTab('browser')}
              className={`px-2.5 py-1 rounded-md text-xs font-medium transition flex items-center gap-1.5 ${
                activeInspectTab === 'browser'
                  ? 'bg-[#242936] text-[#00D4DA]'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <LayoutGrid className="w-3.5 h-3.5" />
              <span>镜头浏览</span>
              <span className="text-[10px] font-mono opacity-80">{allSegments.length}</span>
            </button>
            <button
              onClick={() => setActiveInspectTab('highlights')}
              className={`px-2.5 py-1 rounded-md text-xs font-medium transition flex items-center gap-1.5 ${
                activeInspectTab === 'highlights'
                  ? 'bg-[#242936] text-[#00D4DA]'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>精彩评分与去重</span>
              {duplicates.length > 0 && (
                <span className="px-1 rounded bg-amber-500/20 text-amber-300 text-[10px] font-mono">
                  {duplicates.length}组
                </span>
              )}
            </button>
            <button
              onClick={() => setActiveInspectTab('selection')}
              className={`px-2.5 py-1 rounded-md text-xs font-medium transition flex items-center gap-1.5 ${
                activeInspectTab === 'selection'
                  ? 'bg-[#242936] text-[#00D4DA]'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Package className="w-3.5 h-3.5" />
              <span>精选素材板</span>
              <span className="px-1 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-mono">
                {statusCounts.KEEP}
              </span>
            </button>
          </div>
        </div>

        {/* Right: Natural Language Search + AI Assistant Drawer + Quick Export Package */}
        <div className="flex items-center gap-2 flex-1 justify-end min-w-[260px]">
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (projectId) {
                setActiveInspectTab('browser')
                void runSearch(projectId, searchQuery)
              }
            }}
            className="relative flex-1 max-w-xs"
          >
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜镜头：如 海边日落 / 人物说话 / 美食..."
              className="w-full bg-[#0F1116] border border-[#2B303D] focus:border-[#00D4DA] rounded-lg pl-8 pr-7 py-1.5 text-xs text-zinc-100 placeholder-zinc-500 outline-none"
            />
            {(searchQuery || searchActive) && (
              <button
                type="button"
                onClick={clearSearch}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </form>

          <button
            onClick={() => setShowAgentDrawer(!showAgentDrawer)}
            className={`px-2.5 py-1.5 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition shrink-0 ${
              showAgentDrawer
                ? 'bg-[#00D4DA]/20 border-[#00D4DA] text-[#00D4DA]'
                : 'bg-[#1B1E26] border-[#2C313E] text-zinc-200 hover:border-[#00D4DA]/50'
            }`}
          >
            <Bot className="w-3.5 h-3.5" />
            <span>AI 初检助手</span>
          </button>

          <button
            onClick={() => openExportModal('package')}
            className="px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-200 font-semibold text-xs flex items-center gap-1.5 transition shrink-0"
          >
            <Package className="w-3.5 h-3.5" />
            <span>导出精选素材包</span>
          </button>
        </div>
      </div>

      {/* Main Content Shell */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left Filter Sidebar (shown on SceneBrowser tab) */}
        {activeInspectTab === 'browser' && (
          <aside className="w-56 shrink-0 bg-[#121318] border-r border-[#242730] flex flex-col min-h-0 overflow-y-auto p-3 space-y-4">
            {/* Smart Preset Filters */}
            <div className="space-y-1">
              <div className="px-1.5 pb-1 text-[10.5px] font-semibold text-zinc-400 flex items-center gap-1.5">
                <Filter className="w-3 h-3 text-[#00D4DA]" />
                <span>智能镜头筛选</span>
              </div>
              {PRESET_ITEMS.map((item) => {
                const active = filters.preset === item.id && !searchActive
                const count = presetCounts[item.id]
                return (
                  <button
                    key={item.id}
                    onClick={() => {
                      if (searchActive) clearSearch()
                      applyFilter({ preset: item.id })
                    }}
                    className={`w-full px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between transition ${
                      active
                        ? 'bg-[#00D4DA]/15 border border-[#00D4DA]/50 text-[#00D4DA] font-medium'
                        : 'border border-transparent text-zinc-300 hover:bg-[#1C1F28] hover:text-white'
                    }`}
                  >
                    <span className="flex items-center gap-2 truncate">
                      {item.icon}
                      <span className="truncate">{item.label}</span>
                    </span>
                    <span
                      className={`text-[10px] font-mono px-1.5 py-0.2 rounded ${
                        active ? 'bg-[#00D4DA]/20 text-[#00D4DA]' : 'bg-[#1D202A] text-zinc-400'
                      }`}
                    >
                      {count}
                    </span>
                  </button>
                )
              })}
            </div>

            {/* Review Status Filter */}
            <div className="space-y-1.5 pt-2 border-t border-[#232630]">
              <div className="px-1 text-[10.5px] font-semibold text-zinc-400">按审核状态</div>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    { id: 'ALL', label: '全部', count: allSegments.length, cls: 'text-zinc-200' },
                    { id: 'KEEP', label: '保留', count: statusCounts.KEEP, cls: 'text-emerald-300' },
                    { id: 'MAYBE', label: '待定', count: statusCounts.MAYBE, cls: 'text-amber-300' },
                    { id: 'REJECT', label: '排除', count: statusCounts.REJECT, cls: 'text-rose-300' },
                  ] as const
                ).map((st) => {
                  const active = filters.reviewStatus === st.id
                  return (
                    <button
                      key={st.id}
                      onClick={() => applyFilter({ reviewStatus: st.id })}
                      className={`px-2 py-1 rounded-md border text-[11px] flex items-center justify-between transition ${
                        active
                          ? 'bg-[#232836] border-[#00D4DA]/60 font-semibold'
                          : 'bg-[#171921] border-[#262A35] hover:border-[#373D4E]'
                      } ${st.cls}`}
                    >
                      <span>{st.label}</span>
                      <span className="font-mono text-[10px]">{st.count}</span>
                    </button>
                  )
                })}
              </div>
              {fullyRejectedAssetIds.length > 0 && (
                <button
                  onClick={() => {
                    const ok = window.confirm(
                      `确定从当前工程移除 ${fullyRejectedAssetIds.length} 个已全部标为「排除」的素材吗？\n\n仅从工程与时间轴中移除，绝不会删除电脑硬盘中的原始文件。`,
                    )
                    if (ok) {
                      void removeAssetsFromProject(projectId, fullyRejectedAssetIds)
                    }
                  }}
                  className="w-full py-1.5 px-2 rounded-md bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/35 text-rose-300 text-[11px] font-medium flex items-center justify-center gap-1 transition"
                  title="一键从工程移除所有片段均已标记为「排除」的素材（硬盘原片不删除）"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>移除已排除素材 ({fullyRejectedAssetIds.length})</span>
                </button>
              )}
            </div>

            {/* Sort Selector */}
            <div className="space-y-1.5 pt-2 border-t border-[#232630]">
              <div className="px-1 text-[10.5px] font-semibold text-zinc-400">排序方式</div>
              <select
                value={filters.sortBy}
                onChange={(e) => applyFilter({ sortBy: e.target.value as InspectionSortBy })}
                className="w-full bg-[#171921] border border-[#2A2E3B] rounded-md px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-[#00D4DA]"
              >
                <option value="capture_time">按拍摄时间</option>
                <option value="score">按精彩评分（高→低）</option>
                <option value="quality">按技术质量（高→低）</option>
              </select>
            </div>

            {/* Batch Action Toolbar when multiple cards are selected */}
            <div className="space-y-1.5 pt-2 border-t border-[#232630]">
              <div className="flex items-center justify-between px-1">
                <span className="text-[10.5px] font-semibold text-zinc-400 flex items-center gap-1">
                  <CheckSquare className="w-3 h-3 text-[#00D4DA]" />
                  批量选择 ({selectedBatchIds.length})
                </span>
                <button
                  onClick={() => {
                    if (selectedBatchIds.length === segments.length && segments.length > 0) {
                      clearBatchSelect()
                    } else {
                      setSelectedBatchIds(segments.map((s) => s.segment_id))
                    }
                  }}
                  className="text-[10px] text-[#00D4DA] hover:underline"
                >
                  {selectedBatchIds.length === segments.length && segments.length > 0
                    ? '取消全选'
                    : '全选当前'}
                </button>
              </div>

              {selectedBatchIds.length > 0 && (
                <div className="rounded-lg bg-[#171B24] border border-[#00D4DA]/40 p-2 space-y-1.5">
                  <div className="grid grid-cols-3 gap-1">
                    <button
                      onClick={() => void batchSetStatus(projectId, selectedBatchIds, 'KEEP')}
                      className="py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-200 text-[10.5px] font-medium flex items-center justify-center gap-0.5"
                    >
                      <Check className="w-3 h-3" />
                      保留
                    </button>
                    <button
                      onClick={() => void batchSetStatus(projectId, selectedBatchIds, 'MAYBE')}
                      className="py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/50 text-amber-200 text-[10.5px] font-medium"
                    >
                      待定
                    </button>
                    <button
                      onClick={() => void batchSetStatus(projectId, selectedBatchIds, 'REJECT')}
                      className="py-1 rounded bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/50 text-rose-200 text-[10.5px] font-medium"
                    >
                      排除
                    </button>
                  </div>
                  <button
                    onClick={() => {
                      const ok = window.confirm(
                        `确定将选中的 ${selectedBatchAssetIds.length} 个素材从当前工程移除吗？\n\n将一并移除其初检镜头和时间轴片段，绝不会删除电脑硬盘中的原始文件。`,
                      )
                      if (ok) {
                        void removeAssetsFromProject(projectId, selectedBatchAssetIds)
                      }
                    }}
                    className="w-full py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 text-rose-300 text-[10.5px] font-medium flex items-center justify-center gap-1 transition"
                    title="从当前工程中移除所选镜头对应的导入素材（硬盘原片保留）"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>移除所选素材 ({selectedBatchAssetIds.length})</span>
                  </button>
                  <button
                    onClick={clearBatchSelect}
                    className="w-full py-1 rounded bg-[#212531] hover:bg-[#2B3040] text-[10px] text-zinc-400"
                  >
                    清空勾选
                  </button>
                </div>
              )}
            </div>

            {/* Keyboard Shortcuts Cheat Strip */}
            <div className="mt-auto pt-3 border-t border-[#232630] text-[10px] text-zinc-500 space-y-1">
              <div className="font-semibold text-zinc-400">初检快捷键</div>
              <div className="flex flex-wrap gap-x-2 gap-y-0.5 leading-relaxed">
                <span>
                  <kbd className="px-1 rounded bg-[#1E222D] text-emerald-300 font-mono">1/K</kbd> 保留
                </span>
                <span>
                  <kbd className="px-1 rounded bg-[#1E222D] text-amber-300 font-mono">2/M</kbd> 待定
                </span>
                <span>
                  <kbd className="px-1 rounded bg-[#1E222D] text-rose-300 font-mono">3/X</kbd> 排除
                </span>
                <span>
                  <kbd className="px-1 rounded bg-[#1E222D] text-amber-200 font-mono">F</kbd> 收藏
                </span>
                <span>
                  <kbd className="px-1 rounded bg-[#1E222D] text-zinc-300 font-mono">←/→</kbd> 切换
                </span>
                <span>
                  <kbd className="px-1 rounded bg-[#1E222D] text-cyan-300 font-mono">Ctrl+Z</kbd> 撤销
                </span>
              </div>
            </div>
          </aside>
        )}

        {/* Center Main View */}
        <div className="flex-1 min-w-0 flex flex-col min-h-0 overflow-hidden">
          {!hasAssets ? (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
              <div className="w-14 h-14 rounded-2xl bg-[#181B23] border border-[#2A2F3E] flex items-center justify-center">
                <Film className="w-7 h-7 text-[#00D4DA]" />
              </div>
              <h2 className="text-base font-semibold text-white">当前工程尚未导入原始素材</h2>
              <p className="text-xs text-zinc-400 max-w-md leading-relaxed">
                请先导入当天拍摄的视频与照片，再回到「素材初检」一键完成镜头切分、内容理解、画质筛查、重复检测与精选素材包导出。
              </p>
              <button
                onClick={() => setWorkspaceMode('edit')}
                className="px-4 py-2 rounded-lg bg-[#00D4DA] hover:bg-[#22E5EA] text-[#090B0E] font-semibold text-xs transition"
              >
                前往时间轴素材库导入素材
              </button>
            </div>
          ) : !hasSegments && !loading ? (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
              <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-[#00D4DA]/20 to-emerald-500/20 border border-[#00D4DA]/40 flex items-center justify-center">
                <Sparkles className="w-7 h-7 text-[#00D4DA]" />
              </div>
              <h2 className="text-base font-semibold text-white">
                已就绪 {project?.assets.length} 个本地素材，开始 AI 初检
              </h2>
              <p className="text-xs text-zinc-400 max-w-lg leading-relaxed">
                全程在本地离线完成：自动切分镜头、采样关键帧、识别场景/人物/美食/口播标签、检测模糊/过曝/抖动、合并重复连拍，并生成可解释的五维精彩评分（绝不修改或删除原片）。
              </p>
              <button
                onClick={() => projectId && void startInspection(projectId, false)}
                disabled={inspectingNow}
                className="px-5 py-2.5 rounded-lg bg-gradient-to-r from-[#00D4DA] to-emerald-400 hover:brightness-110 disabled:opacity-50 text-[#090B0E] font-bold text-xs flex items-center gap-2 shadow-lg shadow-cyan-500/20 transition"
              >
                {inspectingNow ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Sparkles className="w-4 h-4" />
                )}
                <span>{inspectingNow ? '正在后台分析素材...' : '一键开始 AI 素材初检'}</span>
              </button>
            </div>
          ) : (
            <>
              {activeInspectTab === 'browser' && <SceneBrowserGrid />}
              {activeInspectTab === 'highlights' && <HighlightReviewPanel />}
              {activeInspectTab === 'selection' && <SelectionBoardPanel />}
            </>
          )}
        </div>

        {/* Collapsible Right AI Inspection Assistant Drawer */}
        {showAgentDrawer && <InspectionAgentPanel />}
      </div>
    </div>
  )
}
