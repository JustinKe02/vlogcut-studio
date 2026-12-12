import React, { useEffect, useMemo } from 'react'
import {
  AlertTriangle,
  Bot,
  ChevronDown,
  Copy,
  FolderCheck,
  Keyboard,
  HelpCircle,
  LayoutGrid,
  Loader2,
  Mic,
  Mountain,
  Package,
  RefreshCw,
  SlidersHorizontal,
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
import { InspectionIntro } from './InspectionIntro'
import './inspection.css'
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
  { id: 'issues', label: '画质异常', icon: <AlertTriangle className="w-3.5 h-3.5" /> },
  { id: 'duplicates', label: '重复候选', icon: <Copy className="w-3.5 h-3.5" /> },
  { id: 'unreviewed', label: '未审核', icon: <HelpCircle className="w-3.5 h-3.5" /> },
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
  const searchHits = useInspectionStore((s) => s.searchHits)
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
      // Two-up comparison and the selection board do not share the browser's active card.
      if (st.activeInspectTab !== 'browser') return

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

  const resultIds = useMemo(
    () => (searchActive ? searchHits : segments).map(item => item.segment_id),
    [searchActive, searchHits, segments],
  )
  const allChecked = useMemo(() => {
    const selected = new Set(selectedBatchIds)
    return resultIds.length > 0 && resultIds.every(id => selected.has(id))
  }, [selectedBatchIds, resultIds])
  const tabs = [
    { id: 'browser', label: '镜头浏览', icon: LayoutGrid, count: allSegments.length },
    { id: 'highlights', label: '评分与去重', icon: Sparkles, count: duplicates.length ? `${duplicates.length} 组` : null },
    { id: 'selection', label: '精选与 AI 粗剪', icon: FolderCheck, count: statusCounts.KEEP },
  ] as const
  const modeSelector = (
    <label className="inspect-select" title="设置初检评分模式">
      <SlidersHorizontal />
      <select
        value={vlogMode}
        aria-label="初检评分模式"
        onChange={e => handleModeChange(e.target.value as VlogMode)}
      >
        {(Object.keys(VLOG_MODE_LABELS) as VlogMode[]).map(m => (
          <option key={m} value={m}>{VLOG_MODE_LABELS[m]}</option>
        ))}
      </select>
      <ChevronDown />
    </label>
  )
  const showResults = hasAssets && hasSegments
  const filtered = filters.preset !== 'all' || filters.reviewStatus !== 'ALL' || searchActive
  const resetFilter = () => {
    clearSearch()
    applyFilter({ preset: 'all', reviewStatus: 'ALL' })
  }

  return (
    <div className="inspection-workspace">
      <header className="inspection-header">
        <nav className="inspection-tabs" aria-label="素材初检视图">
          {tabs.map(({ id, label, icon: Icon, count }) => (
            <button key={id} aria-pressed={activeInspectTab === id} onClick={() => setActiveInspectTab(id)}>
              <Icon />{label}
              {showResults && count != null && <span className="inspect-count">{count}</span>}
            </button>
          ))}
        </nav>
        <form
          className="inspection-search"
          onSubmit={e => {
            e.preventDefault()
            if (!projectId) return
            setActiveInspectTab('browser')
            void runSearch(projectId, searchQuery)
          }}
        >
          <Search />
          <input
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            aria-label="搜索镜头"
            placeholder="搜索镜头，如海边日落"
          />
          {(searchQuery || searchActive) && (
            <button type="button" aria-label="清除搜索" onClick={clearSearch}><X /></button>
          )}
        </form>
        {showResults && (
          <div className="inspection-run">
            {modeSelector}
            <button
              className="inspect-button"
              onClick={() => projectId && void startInspection(projectId, true)}
              disabled={inspectingNow}
              title="重新初检所有本机素材"
            >
              {inspectingNow ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {inspectingNow
                ? activeInspectTask ? `初检 ${Math.round(activeInspectTask.progress)}%` : '启动中…'
                : '重新初检'}
            </button>
          </div>
        )}
        <button className="inspect-button" aria-pressed={showAgentDrawer} title="AI 初检助手"
          onClick={() => setShowAgentDrawer(!showAgentDrawer)}>
          <Bot />初检助手
        </button>
        <button className="inspect-button" title="导出精选素材包 (Ctrl+E)" onClick={() => openExportModal('package')}>
          <Package />导出素材包
        </button>
      </header>

      <div className="inspection-body">
        {showResults && activeInspectTab === 'browser' && (
          <aside className="inspection-filters" aria-label="镜头筛选">
            <div className="inspection-filter-group">
              <div className="inspection-group-title">
                <h3>镜头分类</h3>
                {filtered && <button onClick={resetFilter}>重置</button>}
              </div>
              {PRESET_ITEMS.map((item, idx) => (
                <React.Fragment key={item.id}>
                  {idx === 5 && <h3 className="inspection-group-title inspection-subheading">快速筛选</h3>}
                  <button
                    className="inspect-filter"
                    title={item.id === 'issues' ? '模糊、曝光或抖动异常' : item.label}
                    aria-pressed={filters.preset === item.id && !searchActive}
                    onClick={() => {
                      if (searchActive) clearSearch()
                      applyFilter({ preset: item.id })
                    }}
                  >
                    {item.icon}{item.label}<span className="inspect-count">{presetCounts[item.id]}</span>
                  </button>
                </React.Fragment>
              ))}
            </div>
            <div className="inspection-filter-group">
              <h3 className="inspection-group-title">审核状态</h3>
              <div className="inspection-review">
                {([
                  { id: 'ALL', label: '全部', count: allSegments.length },
                  { id: 'KEEP', label: '保留', count: statusCounts.KEEP },
                  { id: 'MAYBE', label: '待定', count: statusCounts.MAYBE },
                  { id: 'REJECT', label: '排除', count: statusCounts.REJECT },
                ] as const).map(st => (
                  <button key={st.id} className="inspect-filter"
                    aria-pressed={filters.reviewStatus === st.id && !searchActive}
                    onClick={() => {
                      if (searchActive) clearSearch()
                      applyFilter({ reviewStatus: st.id })
                    }}>
                    {st.label}<span className="inspect-count">{st.count}</span>
                  </button>
                ))}
              </div>
              {fullyRejectedAssetIds.length > 0 && (
                <button
                  className="inspect-button inspect-danger"
                  onClick={() => {
                    const ok = window.confirm(
                      `确定从当前工程移除 ${fullyRejectedAssetIds.length} 个已全部标为「排除」的素材吗？\n\n仅从工程与时间轴中移除，保留硬盘中的原始文件。`,
                    )
                    if (ok) void removeAssetsFromProject(projectId, fullyRejectedAssetIds)
                  }}
                  title="移除所有片段均已排除的素材，保留原片"
                >
                  <Trash2 />移除已排除素材 ({fullyRejectedAssetIds.length})
                </button>
              )}
            </div>
            <details className="inspection-keys">
              <summary><Keyboard />初检快捷键<ChevronDown /></summary>
              {[['1 / K', '保留'], ['2 / M', '待定'], ['3 / X', '排除'], ['F', '收藏'],
                ['← / →', '切换'], ['Ctrl+Z', '撤销']].map(([key, label]) => (
                <div key={key}>{label}<kbd>{key}</kbd></div>
              ))}
            </details>
          </aside>
        )}

        <div className="inspection-content">
          {!showResults ? (
            <InspectionIntro
              tab={activeInspectTab}
              assetCount={project?.assets.length || 0}
              loading={loading}
              running={inspectingNow}
              progress={activeInspectTask?.progress}
              mode={modeSelector}
              onImport={() => {
                useEditorStore.getState().setLeftTab('media')
                setWorkspaceMode('edit')
              }}
              onInspect={() => projectId && void startInspection(projectId, false)}
            />
          ) : (
            <>
              {activeInspectTab === 'browser' && (
                <>
                  <div className="inspection-tools">
                    <label>
                      <input type="checkbox" checked={allChecked}
                        ref={el => { if (el) el.indeterminate = !allChecked && selectedBatchIds.length > 0 }}
                        disabled={!resultIds.length && !selectedBatchIds.length}
                        onChange={() => allChecked ? clearBatchSelect() : setSelectedBatchIds(resultIds)} />
                      {selectedBatchIds.length ? `已选 ${selectedBatchIds.length} 个` : `全选 · ${resultIds.length} 个镜头`}
                    </label>
                    <button
                      className="inspect-button"
                      disabled={inspectingNow || !(selectedBatchIds.length || resultIds.length)}
                      title="本地 Qwen3-VL 按时间顺序查看关键帧，生成可搜索的描述。优先分析勾选的镜头，未勾选时分析当前筛选结果。"
                      onClick={() => void startInspection(projectId, false, selectedBatchIds.length ? selectedBatchIds : resultIds)}
                    >
                      <Sparkles />深度看片 · {selectedBatchIds.length || resultIds.length}
                    </button>
                    {selectedBatchIds.length > 0 && (
                      <div className="inspection-batch">
                        {([['KEEP', '保留'], ['MAYBE', '待定'], ['REJECT', '排除']] as const).map(([status, label]) => (
                          <button key={status} className="inspect-button"
                            onClick={() => void batchSetStatus(projectId, selectedBatchIds, status)}>{label}</button>
                        ))}
                        <button className="inspect-button inspect-danger"
                          onClick={() => {
                            const ok = window.confirm(
                              `确定将选中的 ${selectedBatchAssetIds.length} 个素材从当前工程移除吗？\n\n将一并移除其初检镜头和时间轴片段，保留硬盘中的原始文件。`,
                            )
                            if (ok) void removeAssetsFromProject(projectId, selectedBatchAssetIds)
                          }}
                          title="从工程中移除所选镜头对应的素材，保留原片"
                        >
                          <Trash2 />移除素材 ({selectedBatchAssetIds.length})
                        </button>
                        <button className="inspect-button inspect-quiet" onClick={clearBatchSelect}>取消选择</button>
                      </div>
                    )}
                    {!searchActive && (
                      <label className="inspect-select">
                        <select
                          value={filters.sortBy}
                          aria-label="镜头排序"
                          onChange={e => applyFilter({ sortBy: e.target.value as InspectionSortBy })}
                        >
                          <option value="capture_time">按拍摄时间</option>
                          <option value="score">精彩评分从高到低</option>
                          <option value="quality">技术质量从高到低</option>
                        </select>
                        <ChevronDown />
                      </label>
                    )}
                  </div>
                  <SceneBrowserGrid />
                </>
              )}
              {activeInspectTab === 'highlights' && <HighlightReviewPanel />}
              {activeInspectTab === 'selection' && <SelectionBoardPanel />}
            </>
          )}
        </div>
        {showAgentDrawer && <InspectionAgentPanel />}
      </div>
    </div>
  )
}
