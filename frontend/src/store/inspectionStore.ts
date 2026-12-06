import { create } from 'zustand'
import { api } from '../api/client'
import type {
  AdjustSegmentBoundaryRequest,
  AgentIntentResponse,
  DuplicateGroup,
  EditPlan,
  GenerateEditPlanRequest,
  InspectionSummary,
  ProjectCommandLogEntry,
  ReviewStatus,
  SceneSegment,
  ScoreWeights,
  SegmentDetail,
  SegmentSearchHit,
  SelectionSummary,
  TalkCutCandidate,
  VlogMode,
} from '../types'
import { useEditorStore } from './editorStore'

export type WorkspaceMode = 'inspect' | 'edit'
export type InspectTab = 'browser' | 'highlights' | 'selection'
export type InspectionPreset =
  | 'all'
  | 'people'
  | 'scenery'
  | 'food'
  | 'speech'
  | 'high_score'
  | 'issues'
  | 'duplicates'
  | 'unreviewed'
export type InspectionSortBy = 'capture_time' | 'score' | 'quality'

export interface InspectionFilters {
  preset: InspectionPreset
  reviewStatus: ReviewStatus | 'ALL'
  sortBy: InspectionSortBy
}

export const DEFAULT_SCORE_WEIGHTS: ScoreWeights = {
  quality: 0.2,
  content: 0.25,
  visual: 0.2,
  audio: 0.15,
  editing_fit: 0.2,
}

export const VLOG_MODE_LABELS: Record<VlogMode, string> = {
  mixed: '混合模式',
  daily: '日常记录',
  travel: '旅行',
  walk: '走拍',
  talking_head: '口播',
  food: '美食',
}

export const VLOG_MODE_DEFAULT_WEIGHTS: Record<VlogMode, ScoreWeights> = {
  mixed: { quality: 0.2, content: 0.25, visual: 0.2, audio: 0.15, editing_fit: 0.2 },
  daily: { quality: 0.18, content: 0.28, visual: 0.18, audio: 0.18, editing_fit: 0.18 },
  travel: { quality: 0.22, content: 0.22, visual: 0.28, audio: 0.1, editing_fit: 0.18 },
  walk: { quality: 0.16, content: 0.22, visual: 0.26, audio: 0.18, editing_fit: 0.18 },
  talking_head: { quality: 0.18, content: 0.3, visual: 0.12, audio: 0.25, editing_fit: 0.15 },
  food: { quality: 0.22, content: 0.26, visual: 0.28, audio: 0.08, editing_fit: 0.16 },
}

function segmentTextBlob(seg: SceneSegment): string {
  return [
    seg.scene_type,
    seg.summary,
    seg.transcript_snippet,
    ...(seg.subjects || []),
    ...(seg.actions || []),
    ...(seg.tags || []),
  ]
    .join(' ')
    .toLowerCase()
}

export function matchesInspectionPreset(seg: SceneSegment, preset: InspectionPreset): boolean {
  if (preset === 'all') return true
  const blob = segmentTextBlob(seg)
  switch (preset) {
    case 'people':
      return /人|人物|自拍|合照|互动|交谈|说话|微笑|肖像|person|people|portrait|human|face|couple|friend/.test(
        blob,
      )
    case 'scenery':
      return /风景|自然|山|海|海边|日落|日出|天空|城市|建筑|街道|公园|户外|室外|scenery|landscape|nature|beach|sea|sunset|sky|mountain|city|street|outdoor/.test(
        blob,
      )
    case 'food':
      return /美食|食物|吃饭|餐厅|咖啡|奶茶|甜品|菜|料理|探店|烹饪|food|meal|eat|dining|restaurant|coffee|cafe|drink|dish|cook/.test(
        blob,
      )
    case 'speech':
      return Boolean(seg.has_speech || (seg.transcript_snippet && seg.transcript_snippet.trim().length > 0))
    case 'high_score':
      return (seg.score?.overall ?? 0) >= 72
    case 'issues':
      return (seg.quality?.issues?.length ?? 0) > 0
    case 'duplicates':
      return Boolean(seg.duplicate_group_id)
    case 'unreviewed':
      return seg.review_status === 'UNREVIEWED'
    default:
      return true
  }
}

export function filterAndSortSegments(
  allSegments: SceneSegment[],
  filters: InspectionFilters,
): SceneSegment[] {
  const filtered = allSegments.filter((seg) => {
    if (!matchesInspectionPreset(seg, filters.preset)) return false
    if (filters.reviewStatus !== 'ALL' && seg.review_status !== filters.reviewStatus) return false
    return true
  })

  const sorted = [...filtered]
  if (filters.sortBy === 'score') {
    sorted.sort((a, b) => (b.score?.overall ?? 0) - (a.score?.overall ?? 0))
  } else if (filters.sortBy === 'quality') {
    sorted.sort((a, b) => (b.score?.quality ?? 0) - (a.score?.quality ?? 0))
  } else {
    sorted.sort((a, b) => {
      const tCmp = (a.capture_time || '').localeCompare(b.capture_time || '')
      if (tCmp !== 0) return tCmp
      const aCmp = a.asset_id.localeCompare(b.asset_id)
      if (aCmp !== 0) return aCmp
      return a.source_start - b.source_start
    })
  }
  return sorted
}

function syncProjectRevision(projectId: string, newRevision?: number | null) {
  if (typeof newRevision !== 'number') return
  const cur = useEditorStore.getState().project
  if (cur && cur.id === projectId) {
    useEditorStore.setState({ project: { ...cur, revision: newRevision } })
  }
}

function getExpectedRevision(projectId: string, override?: number | null): number | undefined {
  if (typeof override === 'number') return override
  const cur = useEditorStore.getState().project
  if (cur && cur.id === projectId && typeof cur.revision === 'number') {
    return cur.revision
  }
  return undefined
}

interface InspectionStore {
  workspaceMode: WorkspaceMode
  activeInspectTab: InspectTab
  loadedProjectId: string | null

  summary: InspectionSummary | null
  allSegments: SceneSegment[]
  segments: SceneSegment[]
  selectedSegmentId: string | null
  selectedSegmentDetail: SegmentDetail | null
  selectedBatchIds: string[]
  duplicates: DuplicateGroup[]
  talkCuts: TalkCutCandidate[]
  selection: SelectionSummary | null

  searchQuery: string
  searchHits: SegmentSearchHit[]
  searchActive: boolean

  filters: InspectionFilters
  vlogMode: VlogMode
  weights: ScoreWeights

  editPlan: EditPlan | null
  commandLogs: ProjectCommandLogEntry[]
  agentIntentResult: AgentIntentResponse | null

  isRunning: boolean
  loading: boolean
  detailLoading: boolean
  planningLoading: boolean
  agentLoading: boolean
  error: string | null
  showAgentDrawer: boolean

  // UI controls
  setWorkspaceMode: (mode: WorkspaceMode) => void
  setActiveInspectTab: (tab: InspectTab) => void
  setShowAgentDrawer: (open: boolean) => void
  setVlogMode: (mode: VlogMode) => void
  setWeights: (weights: ScoreWeights) => void
  setSearchQuery: (query: string) => void
  clearSearch: () => void
  toggleBatchSelect: (segmentId: string) => void
  setSelectedBatchIds: (ids: string[]) => void
  clearBatchSelect: () => void
  clearEditPlan: () => void
  clearAgentIntent: () => void
  resetForProject: (projectId: string | null) => void

  // Data & API actions
  loadInspectionData: (projectId: string, opts?: { silent?: boolean }) => Promise<void>
  startInspection: (projectId: string, force?: boolean) => Promise<void>
  applyFilter: (patch: Partial<InspectionFilters>) => void
  selectSegment: (projectId: string, segmentId: string | null) => Promise<void>
  runSearch: (projectId: string, query: string) => Promise<void>
  setSegmentStatus: (
    projectId: string,
    segmentId: string,
    status: ReviewStatus,
    expectedRevision?: number,
  ) => Promise<void>
  toggleFavorite: (projectId: string, segmentId: string) => Promise<void>
  trimSegment: (
    projectId: string,
    segmentId: string,
    trimStart: number | null,
    trimEnd: number | null,
    expectedRevision?: number,
  ) => Promise<void>
  batchSetStatus: (
    projectId: string,
    segmentIds: string[],
    status: ReviewStatus,
    note?: string,
  ) => Promise<void>
  adjustBoundary: (
    projectId: string,
    segmentId: string,
    req: AdjustSegmentBoundaryRequest,
  ) => Promise<void>
  rescore: (projectId: string, vlogMode?: VlogMode, weights?: ScoreWeights) => Promise<void>
  refreshSelection: (
    projectId: string,
    includeMaybe?: boolean,
    orderMode?: 'custom' | 'capture_time' | 'score',
  ) => Promise<void>
  reorderSelection: (projectId: string, segmentIds: string[]) => Promise<void>
  generateRoughCutPlan: (projectId: string, req: GenerateEditPlanRequest) => Promise<EditPlan | null>
  applyEditPlan: (
    projectId: string,
    plan?: EditPlan | null,
    switchToEdit?: boolean,
  ) => Promise<boolean>
  undoLastCommand: (projectId: string) => Promise<void>
  submitAgentIntent: (projectId: string, instruction: string) => Promise<void>
  confirmAgentIntent: (projectId: string) => Promise<void>
  adoptDuplicateRecommendation: (
    projectId: string,
    group: DuplicateGroup,
    nonRecommendedStatus?: 'MAYBE' | 'REJECT',
  ) => Promise<void>
  removeAssetsFromProject: (projectId: string, assetIds: string[]) => Promise<void>
}

let _lastInspectionLoadAt = 0
let _lastInspectionLoadPid: string | null = null

export const useInspectionStore = create<InspectionStore>((set, get) => ({
  workspaceMode: 'edit',
  activeInspectTab: 'browser',
  loadedProjectId: null,

  summary: null,
  allSegments: [],
  segments: [],
  selectedSegmentId: null,
  selectedSegmentDetail: null,
  selectedBatchIds: [],
  duplicates: [],
  talkCuts: [],
  selection: null,

  searchQuery: '',
  searchHits: [],
  searchActive: false,

  filters: {
    preset: 'all',
    reviewStatus: 'ALL',
    sortBy: 'capture_time',
  },
  vlogMode: 'mixed',
  weights: { ...DEFAULT_SCORE_WEIGHTS },

  editPlan: null,
  commandLogs: [],
  agentIntentResult: null,

  isRunning: false,
  loading: false,
  detailLoading: false,
  planningLoading: false,
  agentLoading: false,
  error: null,
  showAgentDrawer: false,

  setWorkspaceMode: (mode) => {
    set({ workspaceMode: mode })
    if (mode === 'inspect') {
      const pid = useEditorStore.getState().project?.id
      if (pid && get().loadedProjectId !== pid) {
        void get().loadInspectionData(pid)
      }
    }
  },

  setActiveInspectTab: (tab) => set({ activeInspectTab: tab }),
  setShowAgentDrawer: (open) => set({ showAgentDrawer: open }),

  setVlogMode: (mode) => {
    set({
      vlogMode: mode,
      weights: { ...VLOG_MODE_DEFAULT_WEIGHTS[mode] },
    })
  },

  setWeights: (weights) => set({ weights }),

  setSearchQuery: (query) => set({ searchQuery: query }),

  clearSearch: () => set({ searchQuery: '', searchHits: [], searchActive: false }),

  toggleBatchSelect: (segmentId) =>
    set((s) => {
      const exists = s.selectedBatchIds.includes(segmentId)
      return {
        selectedBatchIds: exists
          ? s.selectedBatchIds.filter((id) => id !== segmentId)
          : [...s.selectedBatchIds, segmentId],
      }
    }),

  setSelectedBatchIds: (ids) => set({ selectedBatchIds: ids }),
  clearBatchSelect: () => set({ selectedBatchIds: [] }),
  clearEditPlan: () => set({ editPlan: null }),
  clearAgentIntent: () => set({ agentIntentResult: null }),

  resetForProject: (projectId) =>
    set({
      loadedProjectId: projectId,
      summary: null,
      allSegments: [],
      segments: [],
      selectedSegmentId: null,
      selectedSegmentDetail: null,
      selectedBatchIds: [],
      duplicates: [],
      talkCuts: [],
      selection: null,
      searchQuery: '',
      searchHits: [],
      searchActive: false,
      editPlan: null,
      commandLogs: [],
      agentIntentResult: null,
      error: null,
    }),

  loadInspectionData: async (projectId, opts) => {
    if (!projectId) return
    const nowMs = Date.now()
    if (opts?.silent && _lastInspectionLoadPid === projectId && nowMs - _lastInspectionLoadAt < 350) {
      return
    }
    _lastInspectionLoadPid = projectId
    _lastInspectionLoadAt = nowMs
    if (!opts?.silent) {
      set({ loading: true, error: null })
    }
    try {
      const [sumRes, segRes, dupRes, talkRes, selRes, logsRes] = await Promise.allSettled([
        api.getInspectionSummary(projectId),
        api.listInspectionSegments(projectId),
        api.listDuplicateGroups(projectId),
        api.listTalkCutCandidates(projectId),
        api.getSelectionSummary(projectId, true, 'custom'),
        api.listCommandLogs(projectId, 30),
      ])

      const summary = sumRes.status === 'fulfilled' ? sumRes.value : get().summary
      const allSegments = segRes.status === 'fulfilled' ? segRes.value.segments : get().allSegments
      const duplicates = dupRes.status === 'fulfilled' ? dupRes.value.groups : get().duplicates
      const talkCuts = talkRes.status === 'fulfilled' ? talkRes.value.candidates : get().talkCuts
      const selection = selRes.status === 'fulfilled' ? selRes.value : get().selection
      const commandLogs = logsRes.status === 'fulfilled' ? logsRes.value.logs : get().commandLogs

      const filters = get().filters
      const filtered = filterAndSortSegments(allSegments, filters)

      // Keep selected segment synced if it still exists
      const prevSelectedId = get().selectedSegmentId
      const stillExists = prevSelectedId
        ? allSegments.some((s) => s.segment_id === prevSelectedId)
        : false

      const nextVlogMode = summary?.vlog_mode ?? get().vlogMode
      const nextWeights = summary?.weights ?? get().weights

      set({
        loadedProjectId: projectId,
        summary,
        allSegments,
        segments: filtered,
        duplicates,
        talkCuts,
        selection,
        commandLogs,
        vlogMode: nextVlogMode,
        weights: nextWeights,
        selectedSegmentId: stillExists ? prevSelectedId : null,
        selectedSegmentDetail: stillExists ? get().selectedSegmentDetail : null,
        selectedBatchIds: get().selectedBatchIds.filter((id) =>
          allSegments.some((s) => s.segment_id === id),
        ),
        loading: false,
        error: null,
      })

      if (stillExists && prevSelectedId) {
        const updatedSeg = allSegments.find((s) => s.segment_id === prevSelectedId)
        const curDetail = get().selectedSegmentDetail
        if (updatedSeg && curDetail && curDetail.segment.segment_id === prevSelectedId) {
          set({ selectedSegmentDetail: { ...curDetail, segment: updatedSeg } })
        }
      }
    } catch (e) {
      set({ loading: false, error: String(e) })
    }
  },

  startInspection: async (projectId, force = false) => {
    if (!projectId) return
    const { showToast, pushTaskUpdate } = useEditorStore.getState()
    set({ isRunning: true, error: null })
    try {
      const res = await api.runInspection(
        projectId,
        {
          vlog_mode: get().vlogMode,
          weights: get().weights,
          run_scene_detect: true,
          run_vision_tagging: true,
          run_quality_analysis: true,
          run_duplicate_detect: true,
          run_highlight_scoring: true,
          force_reanalyze: force,
        },
        false,
      )
      if (res && typeof res.id === 'string' && res.status) {
        pushTaskUpdate(res)
        if (res.status === 'done') {
          await get().loadInspectionData(projectId)
          set({ isRunning: false })
        } else {
          showToast(force ? '已启动重新 AI 素材初检（后台执行中）' : '已启动 AI 素材初检（后台执行中）', 'info')
        }
      } else {
        await get().loadInspectionData(projectId)
        set({ isRunning: false })
        showToast('AI 素材初检已完成', 'success')
      }
    } catch (e) {
      set({ isRunning: false, error: String(e) })
      showToast(`启动素材初检失败: ${String(e)}`, 'error')
    }
  },

  applyFilter: (patch) => {
    set((s) => {
      const nextFilters: InspectionFilters = { ...s.filters, ...patch }
      return {
        filters: nextFilters,
        segments: filterAndSortSegments(s.allSegments, nextFilters),
      }
    })
  },

  selectSegment: async (projectId, segmentId) => {
    if (!segmentId) {
      set({ selectedSegmentId: null, selectedSegmentDetail: null, detailLoading: false })
      return
    }
    const localSeg = get().allSegments.find((s) => s.segment_id === segmentId) || null
    set({
      selectedSegmentId: segmentId,
      detailLoading: true,
      selectedSegmentDetail: localSeg
        ? {
            segment: localSeg,
            frames: [],
            transcripts: [],
            feedback_history: [],
            duplicate_group:
              get().duplicates.find((d) => d.segment_ids.includes(segmentId)) ?? null,
          }
        : null,
    })
    try {
      const detail = await api.getSegmentDetail(projectId, segmentId)
      if (get().selectedSegmentId === segmentId) {
        set({ selectedSegmentDetail: detail, detailLoading: false })
      }
    } catch {
      if (get().selectedSegmentId === segmentId) {
        set({ detailLoading: false })
      }
    }
  },

  runSearch: async (projectId, query) => {
    const trimmed = query.trim()
    set({ searchQuery: query })
    if (!trimmed) {
      set({ searchHits: [], searchActive: false })
      return
    }
    const { showToast } = useEditorStore.getState()
    set({ loading: true, error: null })
    try {
      const res = await api.searchInspectionSegments(projectId, {
        query: trimmed,
        top_k: 30,
      })
      set({
        searchHits: res.hits,
        searchActive: true,
        loading: false,
      })
      if (res.hits.length === 0) {
        showToast(`未检索到与「${trimmed}」匹配的镜头`, 'info')
      }
    } catch (e) {
      set({ loading: false, error: String(e) })
      showToast(`镜头检索失败: ${String(e)}`, 'error')
    }
  },

  setSegmentStatus: async (projectId, segmentId, status, expectedRevision) => {
    const { showToast } = useEditorStore.getState()
    // Optimistic update for snappy keyboard review
    const prevAll = get().allSegments
    const optimisticAll = prevAll.map((seg) =>
      seg.segment_id === segmentId ? { ...seg, review_status: status } : seg,
    )
    set({
      allSegments: optimisticAll,
      segments: filterAndSortSegments(optimisticAll, get().filters),
    })

    try {
      const rev = getExpectedRevision(projectId, expectedRevision)
      const res = await api.executeProjectCommand(projectId, {
        projectId,
        expectedRevision: rev,
        type: 'SET_SEGMENT_STATUS',
        payload: {
          segment_id: segmentId,
          segment_ids: [segmentId],
          review_status: status,
          status,
        },
        source: 'ui',
      })
      syncProjectRevision(projectId, res.newRevision)
      await get().loadInspectionData(projectId, { silent: true })
      const label =
        status === 'KEEP' ? '保留' : status === 'MAYBE' ? '待定' : status === 'REJECT' ? '排除' : '未审核'
      showToast(`已标记为「${label}」`, 'success')
    } catch (err) {
      // Fallback to direct review endpoint if command failed due to endpoint or revision
      try {
        const direct = await api.reviewSegment(projectId, segmentId, { review_status: status })
        syncProjectRevision(projectId, direct.revision)
        await get().loadInspectionData(projectId, { silent: true })
      } catch {
        set({
          allSegments: prevAll,
          segments: filterAndSortSegments(prevAll, get().filters),
        })
        showToast(`更新审核状态失败: ${String(err)}`, 'error')
      }
    }
  },

  toggleFavorite: async (projectId, segmentId) => {
    const { showToast } = useEditorStore.getState()
    const target = get().allSegments.find((s) => s.segment_id === segmentId)
    if (!target) return
    const nextFav = !target.is_favorite

    const prevAll = get().allSegments
    const optimisticAll = prevAll.map((seg) =>
      seg.segment_id === segmentId ? { ...seg, is_favorite: nextFav } : seg,
    )
    set({
      allSegments: optimisticAll,
      segments: filterAndSortSegments(optimisticAll, get().filters),
    })

    try {
      const res = await api.reviewSegment(projectId, segmentId, { is_favorite: nextFav })
      syncProjectRevision(projectId, res.revision)
      await get().loadInspectionData(projectId, { silent: true })
      showToast(nextFav ? '已加入收藏 ⭐' : '已取消收藏', 'info')
    } catch (e) {
      set({
        allSegments: prevAll,
        segments: filterAndSortSegments(prevAll, get().filters),
      })
      showToast(`收藏操作失败: ${String(e)}`, 'error')
    }
  },

  trimSegment: async (projectId, segmentId, trimStart, trimEnd, expectedRevision) => {
    const { showToast } = useEditorStore.getState()
    try {
      const rev = getExpectedRevision(projectId, expectedRevision)
      const res = await api.executeProjectCommand(projectId, {
        projectId,
        expectedRevision: rev,
        type: 'TRIM_SEGMENT',
        payload: {
          segment_id: segmentId,
          trim_start: trimStart,
          trim_end: trimEnd,
        },
        source: 'ui',
      })
      syncProjectRevision(projectId, res.newRevision)
      await get().loadInspectionData(projectId, { silent: true })
      if (get().selectedSegmentId === segmentId) {
        await get().selectSegment(projectId, segmentId)
      }
      showToast('已保存非破坏性入出点（原片不被修改）', 'success')
    } catch (err) {
      try {
        const direct = await api.reviewSegment(projectId, segmentId, {
          trim_start: trimStart,
          trim_end: trimEnd,
        })
        syncProjectRevision(projectId, direct.revision)
        await get().loadInspectionData(projectId, { silent: true })
        showToast('已保存非破坏性入出点', 'success')
      } catch {
        showToast(`保存入出点失败: ${String(err)}`, 'error')
      }
    }
  },

  batchSetStatus: async (projectId, segmentIds, status, note = '') => {
    if (!segmentIds.length) return
    const { showToast } = useEditorStore.getState()
    try {
      const rev = getExpectedRevision(projectId)
      const res = await api.batchReviewSegments(projectId, {
        segment_ids: segmentIds,
        review_status: status,
        note,
        expected_revision: rev ?? null,
      })
      syncProjectRevision(projectId, res.newRevision ?? res.command?.newRevision)
      set({ selectedBatchIds: [] })
      await get().loadInspectionData(projectId, { silent: true })
      const label =
        status === 'KEEP' ? '保留' : status === 'MAYBE' ? '待定' : status === 'REJECT' ? '排除' : '未审核'
      showToast(`已批量将 ${segmentIds.length} 个镜头标记为「${label}」`, 'success')
    } catch (e) {
      showToast(`批量标记失败: ${String(e)}`, 'error')
    }
  },

  adjustBoundary: async (projectId, segmentId, req) => {
    const { showToast } = useEditorStore.getState()
    try {
      await api.adjustSegmentBoundary(projectId, segmentId, req)
      await get().loadInspectionData(projectId, { silent: true })
      if (req.action === 'split') {
        showToast('已按时间点拆分镜头', 'success')
      } else if (req.action === 'merge_next') {
        showToast('已合并下一相邻镜头', 'success')
      } else {
        showToast('已更新镜头边界', 'success')
      }
    } catch (e) {
      showToast(`调整镜头边界失败: ${String(e)}`, 'error')
    }
  },

  rescore: async (projectId, vlogMode, weights) => {
    const { showToast } = useEditorStore.getState()
    const targetMode = vlogMode ?? get().vlogMode
    const targetWeights = weights ?? get().weights
    set({ loading: true })
    try {
      await api.rescoreInspectionSegments(projectId, {
        vlog_mode: targetMode,
        weights: targetWeights,
      })
      set({ vlogMode: targetMode, weights: targetWeights })
      await get().loadInspectionData(projectId, { silent: true })
      set({ loading: false })
      showToast(`已按「${VLOG_MODE_LABELS[targetMode]}」重新计算全部镜头评分`, 'success')
    } catch (e) {
      set({ loading: false })
      showToast(`重新评分失败: ${String(e)}`, 'error')
    }
  },

  refreshSelection: async (projectId, includeMaybe = true, orderMode = 'custom') => {
    try {
      const sel = await api.getSelectionSummary(projectId, includeMaybe, orderMode)
      set({ selection: sel })
    } catch {
      // ignore
    }
  },

  reorderSelection: async (projectId, segmentIds) => {
    const { showToast } = useEditorStore.getState()
    try {
      const res = await api.reorderSelection(projectId, segmentIds)
      if ('items' in res) {
        set({ selection: res })
      } else if (res.summary) {
        set({ selection: res.summary })
      } else if (res.selection) {
        set({ selection: res.selection })
      } else {
        await get().refreshSelection(projectId)
      }
      await get().loadInspectionData(projectId, { silent: true })
    } catch (e) {
      showToast(`调整精选顺序失败: ${String(e)}`, 'error')
    }
  },

  generateRoughCutPlan: async (projectId, req) => {
    const { showToast } = useEditorStore.getState()
    set({ planningLoading: true })
    try {
      const plan = await api.generateEditPlan(projectId, req)
      set({ editPlan: plan, planningLoading: false })
      showToast(`已生成粗剪方案：${plan.clips.length} 个镜头，约 ${plan.estimated_duration_sec.toFixed(1)}s`, 'success')
      return plan
    } catch (e) {
      set({ planningLoading: false })
      showToast(`生成粗剪方案失败: ${String(e)}`, 'error')
      return null
    }
  },

  applyEditPlan: async (projectId, plan, switchToEdit = true) => {
    const { showToast, reloadCurrentProject } = useEditorStore.getState()
    const targetPlan = plan ?? get().editPlan
    if (!targetPlan) {
      showToast('请先生成粗剪方案 (EditPlan)', 'error')
      return false
    }
    try {
      const rev = getExpectedRevision(projectId)
      const res = await api.executeProjectCommand(projectId, {
        projectId,
        expectedRevision: rev,
        type: 'APPLY_EDIT_PLAN',
        payload: {
          plan_id: targetPlan.plan_id,
          edit_plan: targetPlan,
          plan: targetPlan,
        },
        source: 'ui',
      })
      syncProjectRevision(projectId, res.newRevision)
      await reloadCurrentProject()
      await get().loadInspectionData(projectId, { silent: true })
      showToast(res.impactSummary || '已应用粗剪方案到新时间轴序列（支持一键撤销）', 'success')
      if (switchToEdit) {
        set({ workspaceMode: 'edit' })
      }
      return true
    } catch (e) {
      showToast(`应用粗剪方案失败: ${String(e)}`, 'error')
      return false
    }
  },

  undoLastCommand: async (projectId) => {
    const { showToast, reloadCurrentProject } = useEditorStore.getState()
    try {
      const rev = getExpectedRevision(projectId)
      const res = await api.executeProjectCommand(projectId, {
        projectId,
        expectedRevision: rev,
        type: 'UNDO',
        payload: {},
        source: 'ui',
      })
      syncProjectRevision(projectId, res.newRevision)
      await reloadCurrentProject()
      await get().loadInspectionData(projectId, { silent: true })
      showToast(res.impactSummary || '已撤销上一次工程命令', 'success')
    } catch (e) {
      showToast(`撤销失败: ${String(e)}`, 'error')
    }
  },

  submitAgentIntent: async (projectId, instruction) => {
    const trimmed = instruction.trim()
    if (!trimmed) return
    const { showToast } = useEditorStore.getState()
    set({ agentLoading: true })
    try {
      const rev = getExpectedRevision(projectId)
      const res = await api.parseAgentIntent(projectId, {
        instruction: trimmed,
        vlog_mode: get().vlogMode,
        auto_confirm: false,
        expected_revision: rev ?? null,
      })
      set({ agentIntentResult: res, agentLoading: false })
    } catch (e) {
      set({ agentLoading: false })
      showToast(`解析 AI 指令失败: ${String(e)}`, 'error')
    }
  },

  confirmAgentIntent: async (projectId) => {
    const intent = get().agentIntentResult
    if (!intent) return
    const { showToast, reloadCurrentProject } = useEditorStore.getState()
    set({ agentLoading: true })
    try {
      const rev = getExpectedRevision(projectId)
      const res = await api.parseAgentIntent(projectId, {
        instruction: intent.instruction,
        vlog_mode: get().vlogMode,
        auto_confirm: true,
        expected_revision: rev ?? null,
      })

      const cmdResults = res.command_results ?? (res.command_result ? [res.command_result] : [])
      const lastCmd = cmdResults[cmdResults.length - 1]
      if (lastCmd) {
        syncProjectRevision(projectId, lastCmd.newRevision)
      }

      // If backend returned proposed commands without executing on auto_confirm, execute explicitly
      if (!res.executed && (intent.proposed_commands?.length || intent.proposed_command)) {
        const cmds = intent.proposed_commands?.length
          ? intent.proposed_commands
          : intent.proposed_command
            ? [intent.proposed_command]
            : []
        const executedResults = []
        let curRev = getExpectedRevision(projectId)
        for (const cmd of cmds) {
          const r = await api.executeProjectCommand(projectId, {
            ...cmd,
            projectId,
            expectedRevision: curRev,
            source: 'agent_drawer',
          })
          curRev = r.newRevision
          syncProjectRevision(projectId, r.newRevision)
          executedResults.push(r)
        }
        set({
          agentIntentResult: {
            ...intent,
            executed: true,
            requires_confirmation: false,
            command_results: executedResults,
          },
          agentLoading: false,
        })
      } else {
        set({ agentIntentResult: res, agentLoading: false })
      }

      const touchedTimeline = cmdResults.some(
        (r) => r.type === 'APPLY_EDIT_PLAN' || r.type === 'UNDO' || r.type === 'MOVE_CLIP',
      )
      if (touchedTimeline) {
        await reloadCurrentProject()
      }
      await get().loadInspectionData(projectId, { silent: true })
      showToast(res.summary || 'AI 指令已确认执行（支持一键撤销）', 'success')
    } catch (e) {
      set({ agentLoading: false })
      showToast(`执行 AI 指令失败: ${String(e)}`, 'error')
    }
  },

  adoptDuplicateRecommendation: async (projectId, group, nonRecommendedStatus = 'MAYBE') => {
    const { showToast } = useEditorStore.getState()
    if (!group.segment_ids.length) return
    const keepId = group.recommended_keep_segment || group.segment_ids[0]
    const others = group.segment_ids.filter((id) => id !== keepId)
    try {
      await api.batchReviewSegments(projectId, {
        segment_ids: [keepId],
        review_status: 'KEEP',
        note: `去重推荐保留 (${group.duplicate_group_id})`,
        expected_revision: getExpectedRevision(projectId) ?? null,
      })
      if (others.length > 0) {
        await api.batchReviewSegments(projectId, {
          segment_ids: others,
          review_status: nonRecommendedStatus,
          note: `去重非推荐版本 (${group.duplicate_group_id})`,
          expected_revision: getExpectedRevision(projectId) ?? null,
        })
      }
      await get().loadInspectionData(projectId, { silent: true })
      showToast(
        `已采纳去重建议：推荐镜头标记为「保留」，其余 ${others.length} 个标记为「${nonRecommendedStatus === 'MAYBE' ? '待定' : '排除'}」（原片不受影响）`,
        'success',
      )
    } catch (e) {
      showToast(`采纳去重建议失败: ${String(e)}`, 'error')
    }
  },

  removeAssetsFromProject: async (projectId, assetIds) => {
    const uniqueIds = Array.from(new Set(assetIds.filter(Boolean)))
    if (!projectId || uniqueIds.length === 0) return
    const ed = useEditorStore.getState()
    await ed.flushPendingSave()
    let removed = 0
    let latestProject = ed.project
    try {
      for (const aid of uniqueIds) {
        const res = await api.deleteAsset(projectId, aid)
        latestProject = res.project
        removed += 1
      }
      if (latestProject) {
        useEditorStore.setState((s) => ({
          project: latestProject,
          saveStatus: 'saved',
          selectedClipId:
            s.selectedClipId && latestProject!.clips.some((c) => c.id === s.selectedClipId)
              ? s.selectedClipId
              : null,
          selectedClipIds: s.selectedClipIds.filter((cid) =>
            latestProject!.clips.some((c) => c.id === cid),
          ),
        }))
      }
      set((s) => ({
        selectedBatchIds: [],
        selectedSegmentId:
          s.selectedSegmentDetail && uniqueIds.includes(s.selectedSegmentDetail.segment.asset_id)
            ? null
            : s.selectedSegmentId,
        selectedSegmentDetail:
          s.selectedSegmentDetail && uniqueIds.includes(s.selectedSegmentDetail.segment.asset_id)
            ? null
            : s.selectedSegmentDetail,
      }))
      _lastInspectionLoadAt = 0
      await get().loadInspectionData(projectId)
      ed.showToast(`已从当前工程移除 ${removed} 个素材（硬盘原始文件未受影响）`, 'success')
    } catch (e) {
      _lastInspectionLoadAt = 0
      await get().loadInspectionData(projectId, { silent: true })
      ed.showToast(`移除素材失败: ${String(e)}`, 'error')
    }
  },
}))
