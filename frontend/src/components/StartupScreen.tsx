import { AlertCircle, FolderOpen, Loader2, RefreshCw } from 'lucide-react'
import { useEditorStore } from '../store/editorStore'
import { StartupError } from '../utils/engineStartup'
import { revealInExplorer } from '../utils/nativeBridge'

export function StartupScreen() {
  const startup = useEditorStore(s => s.startup)
  const bootstrap = useEditorStore(s => s.bootstrap)
  const projects = useEditorStore(s => s.projects)
  const error = startup instanceof StartupError ? startup : null
  const engine = error?.engine
  return <main className="vc-startup">
    <section>
      <div className="vc-brand">
        <svg width="36" height="32" viewBox="0 0 36 32" aria-hidden="true">
          <path d="M1 4h8.8l8.1 15L26 4h9L21.4 28h-7.1z" fill="#5ce5cb"/>
          <path d="M17.9 19l4.7 6.9-1.2 2.1h-7.1l-1.1-2z" fill="#2cbca9"/>
          <path d="M14 3.6l8 4.6-8 4.6z" fill="#ebfffa"/>
        </svg>
        <span>VlogCut <b>Studio</b></span>
      </div>
      {error ? <>
        <div role="alert">
          <h1><AlertCircle size={20} color="#f8b56f"/>{error.title}</h1>
          <p>{error.message}</p>
        </div>
        {engine && <code>{engine.root}</code>}
        <div className="flex items-center gap-2 mt-5">
          <button className="vc-primary" onClick={() => void bootstrap()}><RefreshCw size={15}/>重试</button>
          {engine && <button className="vc-btn" onClick={() => void revealInExplorer(engine.root)}>
            <FolderOpen size={15}/>打开程序目录
          </button>}
          {engine?.log && <button className="vc-btn" onClick={() => void revealInExplorer(engine.log!)}>
            定位启动日志
          </button>}
        </div>
        {projects.length > 0 && <details className="mt-4">
          <summary className="cursor-pointer">选择其他草稿</summary>
          <div className="flex flex-col gap-1 mt-2 max-h-48 overflow-auto">
            {projects.map(p => <button className="vc-btn" key={p.id} onClick={() => void bootstrap(p.id)}>
              <span className="truncate">{p.name}</span><span className="ml-auto">{p.id.slice(-6)}</span>
            </button>)}
          </div>
        </details>}
      </> : <div role="status" className="flex gap-2 items-center mt-5 text-slate-300">
        <Loader2 size={16} className="animate-spin text-[#5ce5cb]"/>
        {startup === 'starting' ? '正在连接本地引擎…' : startup === 'drafts' ? '正在打开草稿…' : '正在加载工作区…'}
      </div>}
    </section>
  </main>
}
