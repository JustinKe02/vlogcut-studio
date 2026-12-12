import { aspectNumber, canvasRatios } from '../../utils/canvasAspect'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../../api/client'
import type { MusicItem } from '../../types'
import { ArrowRight, Loader2, RotateCcw, Sparkles, Wand2 } from 'lucide-react'
import { confirmedRevision, useEditorStore } from '../../store/editorStore'
import { useInspectionStore, VLOG_MODE_LABELS } from '../../store/inspectionStore'
import type { GenerateEditPlanRequest, ProjectState, VlogMode } from '../../types'
import { arrangePlan, inspectionActive, planningBasis } from '../../utils/roughCutPlan'
import { PlanPreview } from './PlanPreview'
import './roughCut.css'

const examples = [
  ['通勤', '先拍林荫道骑行，再穿过隧道，最后夜骑'],
  ['旅行', '先看海边，再去吃美食，最后看日落'],
]

function defaults(mode: VlogMode): Required<GenerateEditPlanRequest> {
  return {
    story_mode: true, story_brief: '', target_aspect: 'auto', avoid_sensitive: false, refine_moments: true,
    duration_mode: 'content', music_id: 'auto', action_lut: true, auto_subtitles: true,
    vlog_mode: mode, target_duration_sec: 60, transition_style: 'gentle_dissolve',
    include_maybe: false, only_reviewed_keep: false, sequence_name: '',
  }
}

interface Props {
  project: ProjectState
  auditioning: boolean
  stopAudition: () => void
}

export function RoughCutPlanner({ project, auditioning, stopAudition }: Props) {
  const { id } = project
  const loading = useInspectionStore(s => s.loading)
  const loaded = useInspectionStore(s => s.loadedProjectId === id)
  const running = useInspectionStore(s => s.isRunning)
  const inspecting = useEditorStore(s => inspectionActive(s.tasks, id))
  const agentBusy = useInspectionStore(s => s.agentLoading)
  const saved = useEditorStore(s => s.saveStatus === 'saved')
  const mode = useInspectionStore(s => s.vlogMode)
  const segments = useInspectionStore(s => s.allSegments)
  const original = useInspectionStore(s => s.editPlan)
  const order = useInspectionStore(s => s.planOrder)
  const lastRequest = useInspectionStore(s => s.planRequest)
  const basis = useInspectionStore(s => s.planBasis)
  const planning = useInspectionStore(s => s.planningLoading)
  const applying = useInspectionStore(s => s.applyingPlan)
  const busy = planning || applying || running || inspecting || loading || agentBusy || !loaded
  const [form, setForm] = useState(() => ({ ...defaults(mode), ...(loaded ? lastRequest : null) }))
  const [songs, setSongs] = useState<MusicItem[]>([])
  useEffect(() => {
    let active = true
    api.listMusic().then(items => { if (active && Array.isArray(items)) setSongs(items) }).catch(() => {})
    return () => { active = false }
  }, [id])
  const patch = (change: GenerateEditPlanRequest) => setForm(old => ({ ...old, ...change }))
  const request: GenerateEditPlanRequest = {
    ...form,
    story_brief: form.story_mode ? form.story_brief.trim() : '',
    sequence_name: form.sequence_name?.trim() || '',
    duration_mode: form.story_mode ? form.duration_mode : 'target',
    target_aspect: form.story_mode ? form.target_aspect : 'auto',
    avoid_sensitive: form.story_mode && form.avoid_sensitive,
    refine_moments: form.story_mode && form.refine_moments,
    auto_subtitles: form.story_mode && form.auto_subtitles,
    include_maybe: !form.only_reviewed_keep && form.include_maybe,
  }
  const currentBasis = useMemo(() => planningBasis(project, confirmedRevision(project), segments), [project, segments])
  const plan = useMemo(() => original && original.project_id === id ? arrangePlan(original, order) : null,
    [original, order, id])
  const changed = plan && (!saved || basis !== currentBasis)
  const paramsChanged = plan && JSON.stringify(request) !== JSON.stringify(lastRequest)
  const ready = !changed && !paramsChanged && !!plan?.clips.length
  const analysed = plan?.project_settings.analysis_count ?? segments.length
  const deep = plan?.project_settings.deep_count ?? segments.filter(s => s.caption_key).length
  const needsKeep = form.only_reviewed_keep && !segments.some(s => s.review_status === 'KEEP')
  const generate = () => {
    if (busy || !segments.length || needsKeep) return
    stopAudition()
    void useInspectionStore.getState().generateRoughCutPlan(id, request)
  }
  const apply = () => {
    if (busy || !ready || !plan) return
    stopAudition()
    void useInspectionStore.getState().applyEditPlan(id, plan, true)
  }
  return <section className="rc-planner" aria-label="自动粗剪方案" aria-busy={planning || applying}>
    <header className="rc-bar">
      <h3><Wand2 />自动粗剪方案</h3>
      <div className="rc-tabs" role="group" aria-label="粗剪方式">
        <button aria-pressed={form.story_mode} disabled={busy} onClick={() => patch({ story_mode: true })}>
          AI 故事粗剪
        </button>
        <button aria-pressed={!form.story_mode} disabled={busy} onClick={() => patch({ story_mode: false })}>
          常规粗剪
        </button>
      </div>
      <button className="inspect-button rc-tail" disabled={busy}
        title="撤销上一次工程命令 (Ctrl+Z)" onClick={() => void useInspectionStore.getState().undoLastCommand(id)}>
        <RotateCcw />撤销工程命令
      </button>
    </header>
    <fieldset className="rc-settings" disabled={busy}>
      <div className="rc-brief">
        {form.story_mode ? <>
          <div className="rc-bar">
            <label htmlFor="rc-brief">主题、顺序和想避开的内容</label>
            <span className="rc-tail">填入示例</span>
            {examples.map(([label, text]) => <button key={label} className="rc-link" title={text}
              onClick={() => patch({ story_brief: text })}>{label}</button>)}
          </div>
          <textarea id="rc-brief" rows={2} maxLength={500} value={form.story_brief}
            placeholder={'留空自动编排，也可以写「' + examples[0][1] + '」'}
            onChange={e => patch({ story_brief: e.target.value })} />
          <div className="rc-bar">
            <label title="其他素材沿用已有调色。Action 5 Pro 用官方 D-Log M 转 Rec.709，8-bit 降低强度。">
              <input type="checkbox" checked={form.action_lut}
                onChange={e => patch({ action_lut: e.target.checked })} />Action 5 官方 LUT
            </label>
            <label title="在候选镜头中细找合适的起止点，生成时间可能更长">
              <input type="checkbox" checked={form.refine_moments}
                onChange={e => patch({ refine_moments: e.target.checked })} />精定位短瞬间
            </label>
            <label title="使用本机 Faster-Whisper small 识别入选镜头的中文原声，已有素材字幕优先。">
              <input type="checkbox" checked={form.auto_subtitles}
                onChange={e => patch({ auto_subtitles: e.target.checked })} />自动识别对白
            </label>
            <span className="rc-tail">{form.story_brief.length} / 500</span>
          </div>
          <label>背景音乐
            <select value={form.music_id} onChange={e => patch({ music_id: e.target.value })}>
              <option value="auto">自动选曲 · 按镜头节奏和时长</option>
              {songs.map(s => <option value={s.id} key={s.id}>{s.name}{s.bpm ? ' · ' + s.bpm + ' BPM' : ''}</option>)}
              <option value="none">仅保留原声</option>
            </select>
          </label>
        </> : <p>按素材评分、拍摄顺序和景别编排，口播模式可搭配空镜。生成后可查看选镜和转场安排。</p>}
        {!segments.length ? <p>先在「镜头浏览」开始 AI 初检，完成后再生成。</p> : form.story_mode &&
          <p>已初检 {analysed} 个镜头，已深度看片 {deep} 个。{deep < analysed &&
            <>多帧描述有助于匹配主题。<button className="rc-link"
              onClick={() => useInspectionStore.getState().setActiveInspectTab('browser')}>去镜头浏览做深度看片</button></>}</p>}
        {form.story_mode && form.target_aspect !== 'auto' &&
          <p>{form.target_aspect==='1:1'?'可使用横拍和竖拍素材':'仅选'+(aspectNumber(form.target_aspect)<1?'竖':'横')+'拍素材'}，居中裁切填满 {form.target_aspect} 新序列，边缘可能被裁掉。</p>}
      </div>
      <div className="rc-options">
        <label>叙事模式
          <select value={form.vlog_mode} onChange={e => patch({ vlog_mode: e.target.value as VlogMode })}>
            {Object.entries(VLOG_MODE_LABELS).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
        </label>
        <label>转场风格
          <select value={form.transition_style} onChange={e =>
            patch({ transition_style: e.target.value as GenerateEditPlanRequest['transition_style'] })}>
            <option value="gentle_dissolve">柔和叠化</option>
            <option value="cut_only">纯净硬切</option>
            <option value="rhythmic">节奏转场</option>
          </select>
        </label>
        {form.story_mode && <label title="不限方向时沿用工程画幅，完整显示素材。指定方向将居中裁切填满新序列。">
          画幅筛选
          <select value={form.target_aspect} onChange={e =>
            patch({ target_aspect: e.target.value as GenerateEditPlanRequest['target_aspect'] })}>
            <option value="auto">不限方向</option>
            {canvasRatios.map(r=><option key={r} value={r}>{r==='1:1'?'方形':aspectNumber(r)<1?'竖版':'横版'} {r}</option>)}
          </select>
        </label>}
        <label className="rc-sequence">新序列名称
          <input type="text" placeholder="自动命名" maxLength={80} value={form.sequence_name ?? ''}
            onChange={e => patch({ sequence_name: e.target.value })} />
        </label>
        {form.story_mode && <label className="rc-length">时长
          <select value={form.duration_mode} onChange={e => patch({ duration_mode: e.target.value as 'content'|'target' })}>
            <option value="content">按内容决定 · 最长 15 分钟</option>
            <option value="target">指定目标时长</option>
          </select>
        </label>}
        {(!form.story_mode || form.duration_mode === 'target') && <label className="rc-length">目标时长 {form.target_duration_sec} 秒
          <input type="range" min={10} max={900} step={5} value={form.target_duration_sec}
            onChange={e => patch({ target_duration_sec: Number(e.target.value) })} />
        </label>}
        <div className="rc-bar">
          <label><input type="checkbox" checked={form.only_reviewed_keep}
            onChange={e => patch({ only_reviewed_keep: e.target.checked, include_maybe: false })} />仅用保留镜头</label>
          <label><input type="checkbox" checked={form.include_maybe} disabled={form.only_reviewed_keep}
            onChange={e => patch({ include_maybe: e.target.checked })} />纳入待定镜头</label>
          {!form.only_reviewed_keep && <span>可用未审核镜头补充</span>}
        </div>
      </div>
    </fieldset>
    <div className="rc-bar rc-submit">
      <button className="inspect-button inspect-primary" disabled={busy || !segments.length || needsKeep} onClick={generate}>
        {planning ? <Loader2 className="animate-spin" /> : <Sparkles />}
        {planning ? (request.auto_subtitles ? '正在选镜和识别对白…' : '正在选镜和编排…') : plan ? '重新生成方案' : '生成粗剪方案'}
      </button>
      <span role="status">
        {needsKeep ? '先标记要保留的镜头。' : inspecting || running ? '初检完成后即可生成。'
          : changed ? '工程或初检结果已改变，请重新生成。'
          : paramsChanged ? '设置已改变，请重新生成。'
          : ready ? plan.clips.length + ' 个镜头 · 含转场约 ' + plan.estimated_duration_sec.toFixed(1) + ' 秒'
          : planning ? '在本机分析，完成后可预览和调整。' : '生成方案不会改动当前时间轴。'}
      </span>
      {!changed && paramsChanged && lastRequest && <button className="rc-link" disabled={busy}
        onClick={() => setForm({ ...defaults(mode), ...lastRequest })}>还原设置</button>}
      {ready && <button className="inspect-button inspect-primary rc-tail" disabled={busy} onClick={apply}>
        {applying ? <Loader2 className="animate-spin" /> : <ArrowRight />}
        {applying ? '正在应用…' : '应用到新时间轴'}
      </button>}
    </div>
    {plan && original && !changed && !paramsChanged && <PlanPreview key={plan.plan_id}
      project={project} original={original} plan={plan} segments={segments} order={order}
      disabled={busy} auditioning={auditioning} stopAudition={stopAudition} />}
  </section>
}
