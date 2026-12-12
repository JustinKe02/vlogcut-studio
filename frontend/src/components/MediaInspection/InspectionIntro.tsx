import React from 'react'
import { FolderOpen, Loader2, ScanLine } from 'lucide-react'
import type { InspectTab } from '../../store/inspectionStore'

/** A contact sheet and viewfinder. Decorative, distinct from a real project thumbnail. */
function InspectionArtwork() {
  return (
    <svg className="inspection-artwork" viewBox="0 0 320 172" fill="none" aria-hidden="true"
      strokeLinejoin="round" strokeLinecap="round">
      <g transform="rotate(-10 91 83)" stroke="#3a4450">
        <rect x="19" y="43" width="130" height="89" rx="8" fill="#161c23" />
        <path d="M20 55h129M20 120h129M26 49h4m6 0h4m6 0h4m6 0h4m6 0h4M26 126h4m6 0h4m6 0h4m6 0h4m6 0h4" />
        <path d="M21 96l25-17 18 8 25-21v54H21z" stroke="none" fill="#24323d" />
        <path d="M21 110l19-14 9 3 15-10 14 6" stroke="#536776" />
        <circle cx="39" cy="70" r="6" fill="#354853" stroke="none" />
      </g>
      <g transform="rotate(10 229 83)" stroke="#3a4450">
        <rect x="171" y="43" width="130" height="89" rx="8" fill="#161c23" />
        <path d="M171 55h129m-129 65h129M244 49h4m6 0h4m6 0h4m6 0h4m6 0h4M244 126h4m6 0h4m6 0h4m6 0h4m6 0h4" />
        <path d="M236 70h19v20h6V78h13v21h6V87h10v20h10v13h-64z" stroke="none" fill="#293744" />
        <path d="M267 84v2m0 5v2m17 1v3m-30 12h22m3 0h7" stroke="#68818c" />
        <path d="M275 69h10m-5-4h11" stroke="#47606b" />
      </g>
      <rect x="64" y="24" width="192" height="119" rx="10" fill="#10161c" stroke="#53636e" />
      <rect x="70" y="30" width="180" height="107" rx="6" fill="#203238" />
      <circle cx="193" cy="62" r="15" fill="#9bcebd" />
      <path d="M70 99V84l27-21 19 13 19-19 28 25 12-7 8 5 32-17 35 18v18z" fill="#3d5f62" />
      <path d="M70 100V86l26-15 22 15 23-7 31 17 20-10 15 4 25-20 18 10v20z" fill="#274749" />
      <path d="M70 98h180v33a6 6 0 0 1-6 6H76a6 6 0 0 1-6-6z" fill="#1b343a" />
      <path d="M70 98h180M184 103h20m-16 5h10m-4 6h7m-13 5h7m-37 4h17m46-14h9m-124 5h16m-11-8h16" stroke="#54827e" />
      <path d="M70 90l21-7 22 13 19 4H70zM250 80l-14-2-19 14-15 6h48z" fill="#16282e" />
      <path d="M132 111h25l-5 5h-16z" fill="#8abdb0" />
      <path d="M145 91v17h-12z" fill="#b4dfd3" />
      <path d="M148 96v12h7z" fill="#68afa0" />
      <path d="M112 50q3-1 5 2 2-4 5-4m32 7q3-1 5 2 2-4 5-4" stroke="#749e9d" />
      <path d="M81 54V41h13m132 0h13v13m0 59v13h-13m-132 0H81v-13" stroke="#78d7c4" strokeWidth="2" />
      <path d="M79 156h162" stroke="#37414b" strokeWidth="2" />
      <path d="M79 156h99" stroke="#5ce5cb" strokeWidth="2" />
      <path d="M175 151h6v4l-3 3-3-3z" fill="#5ce5cb" />
      <path d="M178 156v6" stroke="#5ce5cb" />
    </svg>
  )
}

interface IntroProps {
  tab: InspectTab
  assetCount: number
  loading: boolean
  running: boolean
  progress?: number
  mode: React.ReactNode
  onImport: () => void
  onInspect: () => void
}

export function InspectionIntro({ tab, assetCount, loading, running, progress, mode, onImport, onInspect }: IntroProps) {
  const title = !assetCount ? '导入视频或照片，开始挑选镜头'
    : running ? '正在本机分析素材'
    : loading ? '正在读取初检结果'
    : `${assetCount} 个本地素材已就绪`
  const hint = !assetCount ? '从素材库添加本地文件，初检会帮你筛出精彩片段。'
    : running ? '可继续剪辑，在任务面板查看进度。'
    : tab === 'highlights' ? '初检完成后，可调整评分权重和对比相似镜头。'
    : tab === 'selection' ? '初检后可以直接描述想看的内容，预览 AI 故事粗剪。标记保留的镜头会优先入选。'
    : '在本机自动切分镜头、检查画质、识别重复片段并评分。'
  return (
    <section className="inspection-intro" aria-live="polite">
      <InspectionArtwork />
      <h2>{title}</h2>
      {!loading || running || !assetCount ? <p>{hint}</p> : null}
      <div className="inspection-cta">
        {!assetCount ? (
          <button className="inspect-button inspect-primary" onClick={onImport}>
            <FolderOpen />前往素材库导入
          </button>
        ) : running || loading ? (
          <div role="status" className="inspection-busy">
            <Loader2 className="animate-spin" />
            {running && progress != null ? (
              <><progress value={progress} max={100} />{Math.round(progress)}%</>
            ) : running ? '启动初检中…' : '读取中…'}
          </div>
        ) : (
          <>
            {mode}
            <button className="inspect-button inspect-primary" onClick={onInspect}>
              <ScanLine />开始 AI 初检
            </button>
          </>
        )}
      </div>
    </section>
  )
}
