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
  ProjectCommandRequest,
  ReviewStatus,
  SceneSegment,
  ScoreWeights,
  SegmentDetail,
  SegmentSearchHit,
  SelectionSummary,
  TalkCutCandidate,
  VlogMode,
} from '../types'
import { confirmedRevision, ensureTimelineSaved, useEditorStore } from './editorStore'
import { arrangePlan, inspectionActive, planningBasis, requestMatchesPlan } from '../utils/roughCutPlan'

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
  if (cur && cur.id === projectId) return confirmedRevision(cur)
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
  planRequest: GenerateEditPlanRequest | null
  planBasis: string | null
  planOrder: number[]
  applyingPlan: boolean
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
  startInspection: (projectId: string, force?: boolean, deepSegmentIds?: string[]) => Promise<void>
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
let planningRun = 0
let agentRun = 0
function planWriteBlocked(state: InspectionStore) {
  if (!state.applyingPlan && !state.planningLoading) return false
  useEditorStore.getState().showToast('粗剪处理中，请稍后再调整镜头', 'info')
  return true
}
const emptyPlan = {
  editPlan: null, planRequest: null, planBasis: null, planOrder: [] as number[],
  planningLoading: false, applyingPlan: false,
}

// Both entry points write the precise reviewed snapshot. Generating a fresh plan
// here can change source ranges even when the instruction is identical.
async function commitPlan(
  projectId: string,
  plan: EditPlan,
  revision: number,
  switchToEdit: boolean,
  proposal?: { intent: AgentIntentResponse; command: ProjectCommandRequest },
) {
  const { setState, getState } = useInspectionStore
  const { showToast, reloadCurrentProject } = useEditorStore.getState()
  const run = ++planningRun
  const active = () => run === planningRun && useEditorStore.getState().project?.id === projectId
  setState({ applyingPlan: true })
  try {
    const res = await api.executeProjectCommand(projectId, {
      ...proposal?.command,
      projectId,
      expectedRevision: revision,
      type: 'APPLY_EDIT_PLAN',
      dry_run: false,
      payload: { plan_id: plan.plan_id, edit_plan: plan, create_new_sequence: true },
      source: proposal ? 'agent_drawer' : 'ui',
    })
    if (!active()) return false
    if (!res.ok || res.dry_run || res.projectId !== projectId) throw new Error('本地引擎未确认写入新序列')
    setState({ ...emptyPlan, applyingPlan: true })
    if (proposal && getState().agentIntentResult === proposal.intent) {
      setState({ agentIntentResult: {
        ...proposal.intent, executed: true, requires_confirmation: false, project_revision: res.newRevision,
        command_results: [res], execution_results: [res], summary: res.impactSummary,
      } })
    }
    await reloadCurrentProject(true)
    if (!active()) return false
    await getState().loadInspectionData(projectId, { silent: true })
    if (!active()) return false
    showToast(res.impactSummary || '已应用粗剪方案到新时间轴，可撤销', 'success')
    if (switchToEdit) setState({ workspaceMode: 'edit' })
    return true
  } catch (e) {
    if (active()) showToast('应用粗剪方案失败，' + String(e), 'error')
    return false
  } finally {
    if (run === planningRun) setState({ applyingPlan: false })
  }
}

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

  ...emptyPlan,
  commandLogs: [],
  agentIntentResult: null,

  isRunning: false,
  loading: false,
  detailLoading: false,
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
  clearEditPlan: () => {
    if (get().applyingPlan) return
    planningRun++
    set(emptyPlan)
  },
  clearAgentIntent: () => {
    agentRun++
    set({ agentIntentResult: null, agentLoading: false })
  },

  resetForProject: (projectId) => {
    planningRun++
    agentRun++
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
      ...emptyPlan,
      isRunning: false,
      loading: false,
      commandLogs: [],
      agentLoading: false,
      agentIntentResult: null,
      error: null,
    })
  },

  loadInspectionData: async (projectId, opts) => {
    if (!projectId) return
    if (useEditorStore.getState().project?.id !== projectId) return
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
      if (useEditorStore.getState().project?.id !== projectId) return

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
      if (useEditorStore.getState().project?.id !== projectId) return
      set({ loading: false, error: String(e) })
    }
  },

  startInspection: async (projectId, force = false, deepSegmentIds) => {
    if (planWriteBlocked(get())) return
    if (!projectId || (deepSegmentIds && !deepSegmentIds.length)) return
    const { showToast, pushTaskUpdate } = useEditorStore.getState()
    set({ isRunning: true, error: null })
    try {
      const res = await api.runInspection(
        projectId,
        {
          deep_segment_ids: deepSegmentIds,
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
          showToast(deepSegmentIds
            ? `正在本机分析 ${deepSegmentIds.length} 个镜头的连续画面`
            : force ? '已启动重新 AI 素材初检（后台执行中）' : '已启动 AI 素材初检（后台执行中）', 'info')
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
    if (planWriteBlocked(get())) return
    const { showToast } = useEditorStore.getState()
    if (useEditorStore.getState().project?.id !== projectId) return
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
      if (useEditorStore.getState().project?.id !== projectId) return
      syncProjectRevision(projectId, res.newRevision)
      await get().loadInspectionData(projectId, { silent: true })
      const label =
        status === 'KEEP' ? '保留' : status === 'MAYBE' ? '待定' : status === 'REJECT' ? '排除' : '未审核'
      showToast(`已标记为「${label}」`, 'success')
    } catch (err) {
      if (useEditorStore.getState().project?.id !== projectId) return
      // Fallback to direct review endpoint if command failed due to endpoint or revision
      try {
        const direct = await api.reviewSegment(projectId, segmentId, { review_status: status })
        if (useEditorStore.getState().project?.id !== projectId) return
        syncProjectRevision(projectId, direct.revision)
        await get().loadInspectionData(projectId, { silent: true })
      } catch {
        if (useEditorStore.getState().project?.id !== projectId) return
        set({
          allSegments: prevAll,
          segments: filterAndSortSegments(prevAll, get().filters),
        })
        showToast(`更新审核状态失败: ${String(err)}`, 'error')
      }
    }
  },

  toggleFavorite: async (projectId, segmentId) => {
    if (planWriteBlocked(get())) return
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
    if (planWriteBlocked(get())) return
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
    if (planWriteBlocked(get())) return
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
    if (planWriteBlocked(get())) return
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
    if (planWriteBlocked(get())) return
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
      if (useEditorStore.getState().project?.id === projectId) set({ selection: sel })
    } catch {
      // ignore
    }
  },

  reorderSelection: async (projectId, segmentIds) => {
    if (planWriteBlocked(get())) return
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
    const { project, showToast } = useEditorStore.getState()
    if (!project || project.id !== projectId || get().loadedProjectId !== projectId ||
        get().planningLoading || get().applyingPlan || get().agentLoading || get().isRunning ||
        inspectionActive(useEditorStore.getState().tasks, projectId)) return null
    const run = ++planningRun
    const active = () => run === planningRun && useEditorStore.getState().project?.id === projectId
    set({ ...emptyPlan, planningLoading: true, planRequest: { ...req } })
    try {
      await ensureTimelineSaved(project)
      if (!active()) return null
      const saved = useEditorStore.getState().project!
      const basis = planningBasis(saved, confirmedRevision(saved), get().allSegments)
      const plan = await api.generateEditPlan(projectId, req)
      if (!active()) return null
      const current = useEditorStore.getState()
      if (!current.project || current.saveStatus !== 'saved' || get().isRunning || inspectionActive(current.tasks, projectId) ||
          planningBasis(current.project, confirmedRevision(current.project), get().allSegments) !== basis) {
        throw new Error('素材、初检结果或工程已变化，请重新生成')
      }
      if (plan.project_id !== projectId || !requestMatchesPlan(req, plan, confirmedRevision(current.project)))
        throw new Error('返回的方案与当前工程或粗剪设置不符，请刷新工程后重试')
      set({ editPlan: plan, planBasis: basis, planOrder: plan.clips.map((_, i) => i) })
      if (plan.clips.length) {
        showToast('已生成 ' + plan.clips.length + ' 个镜头，约 ' + plan.estimated_duration_sec.toFixed(1) + ' 秒', 'success')
      }
      return plan
    } catch (e) {
      if (active()) showToast('生成粗剪方案失败，' + String(e), 'error')
      return null
    } finally {
      if (run === planningRun) set({ planningLoading: false })
    }
  },

  applyEditPlan: async (projectId, plan, switchToEdit = true) => {
    const { project, saveStatus, showToast } = useEditorStore.getState()
    const state = get()
    if (state.applyingPlan || state.planningLoading || state.agentLoading || state.isRunning ||
        inspectionActive(useEditorStore.getState().tasks, projectId)) return false
    const draft = state.editPlan && arrangePlan(state.editPlan, state.planOrder)
    const revision = getExpectedRevision(projectId)
    if (!project || project.id !== projectId || revision === undefined || state.loadedProjectId !== projectId ||
        !draft?.clips.length || draft.project_id !== projectId || !state.planRequest ||
        (plan && JSON.stringify(draft) !== JSON.stringify(plan)) ||
        !requestMatchesPlan(state.planRequest, draft, revision) || saveStatus !== 'saved' ||
        state.planBasis !== planningBasis(project, revision, state.allSegments)) {
      showToast('方案已过期或为空，请重新生成', 'error')
      return false
    }
    return commitPlan(projectId, draft, revision, switchToEdit)
  },

  undoLastCommand: async (projectId) => {
    if (planWriteBlocked(get())) return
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
    if (!trimmed || get().agentLoading || planWriteBlocked(get()) || useEditorStore.getState().project?.id !== projectId) return
    const { showToast } = useEditorStore.getState()
    const run = ++agentRun
    const active = () => run === agentRun && useEditorStore.getState().project?.id === projectId
    set({ agentLoading: true, agentIntentResult: null })
    try {
      const rev = getExpectedRevision(projectId)
      const res = await api.parseAgentIntent(projectId, {
        instruction: trimmed,
        vlog_mode: get().vlogMode,
        auto_confirm: false,
        expected_revision: rev ?? null,
      })
      if (active()) set({ agentIntentResult: res })
    } catch (e) {
      if (active()) showToast('解析 AI 指令失败，' + String(e), 'error')
    } finally {
      if (run === agentRun) set({ agentLoading: false })
    }
  },

  confirmAgentIntent: async (projectId) => {
    if (planWriteBlocked(get())) return
    const intent = get().agentIntentResult
    if (!intent || intent.executed || get().agentLoading || useEditorStore.getState().project?.id !== projectId) return
    const { showToast, reloadCurrentProject } = useEditorStore.getState()
    const run = ++agentRun
    const active = () => run === agentRun && useEditorStore.getState().project?.id === projectId
    set({ agentLoading: true })
    try {
      const rev = getExpectedRevision(projectId)
      const cmds = intent.proposed_commands?.length ? intent.proposed_commands
        : intent.proposed_command ? [intent.proposed_command] : []
      const command = cmds.find(c => c.type === 'APPLY_EDIT_PLAN')
      if (command || intent.edit_plan || intent.intent === 'plan_rough_cut') {
        const plan = (command?.payload?.edit_plan ?? intent.edit_plan) as EditPlan | undefined
        const expected = command?.expectedRevision ?? intent.project_revision
        if (!command || cmds.length !== 1 || !plan?.clips?.length || !plan.plan_id ||
            intent.project_id !== projectId || plan.project_id !== projectId ||
            (command.projectId && command.projectId !== projectId) ||
            (intent.edit_plan && JSON.stringify(plan) !== JSON.stringify(intent.edit_plan)) ||
            expected === undefined || expected !== rev ||
            (intent.project_revision !== undefined && expected !== intent.project_revision) ||
            (plan.project_settings?.project_revision !== undefined && plan.project_settings.project_revision !== expected) ||
            useEditorStore.getState().saveStatus !== 'saved' || get().isRunning ||
            inspectionActive(useEditorStore.getState().tasks, projectId)) {
          throw new Error('工程尚未保存或方案已过期，请重新预览')
        }
        await commitPlan(projectId, plan, expected, false, { intent, command })
        return
      }
      const res = await api.parseAgentIntent(projectId, {
        instruction: intent.instruction,
        vlog_mode: get().vlogMode,
        auto_confirm: true,
        expected_revision: rev ?? null,
      })

      if (!active()) return
      const cmdResults = res.command_results ?? (res.command_result ? [res.command_result] : [])
      const lastCmd = cmdResults[cmdResults.length - 1]
      if (lastCmd) {
        syncProjectRevision(projectId, lastCmd.newRevision)
      }

      // If backend returned proposed commands without executing on auto_confirm, execute explicitly
      if (!res.executed && cmds.length) {
        const executedResults = []
        let curRev = getExpectedRevision(projectId)
        for (const cmd of cmds) {
          const r = await api.executeProjectCommand(projectId, {
            ...cmd,
            projectId,
            expectedRevision: curRev,
            source: 'agent_drawer',
          })
          if (!active()) return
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
        })
      } else {
        set({ agentIntentResult: res })
      }

      const touchedTimeline = cmdResults.some(
        (r) => r.type === 'APPLY_EDIT_PLAN' || r.type === 'UNDO' || r.type === 'MOVE_CLIP',
      )
      if (touchedTimeline) {
        await reloadCurrentProject()
      }
      if (!active()) return
      await get().loadInspectionData(projectId, { silent: true })
      if (active()) showToast(res.summary || 'AI 指令已确认执行（支持一键撤销）', 'success')
    } catch (e) {
      if (active()) showToast('执行 AI 指令失败，' + String(e), 'error')
    } finally {
      if (run === agentRun) set({ agentLoading: false })
    }
  },

  adoptDuplicateRecommendation: async (projectId, group, nonRecommendedStatus = 'MAYBE') => {
    if (planWriteBlocked(get())) return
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
    if (planWriteBlocked(get())) return
    const uniqueIds = Array.from(new Set(assetIds.filter(Boolean)))
    if (!projectId || uniqueIds.length === 0) return
    const ed = useEditorStore.getState()
    if (!await ed.flushPendingSave() || useEditorStore.getState().project?.id !== projectId ||
        useEditorStore.getState().saveStatus !== 'saved')
      return ed.showToast('工程未保存或已切换，未移除素材', 'error')
    let removed = 0
    let latestProject = ed.project
    try {
      for (const aid of uniqueIds) {
        const res = await api.deleteAsset(projectId, aid)
        latestProject = res.project
        removed += 1
      }
      if (latestProject && ed.setProjectFromServer(latestProject)) {
        useEditorStore.setState((s) => ({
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
