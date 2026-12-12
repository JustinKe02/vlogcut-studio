import { isTauriDesktop, resolveApiUrl } from './nativeBridge'

export type EngineStatus = {
  status: 'setup' | 'incomplete' | 'starting' | 'exited' | 'failed' | 'external'
  root: string
  log?: string | null
}

export class StartupError extends Error {
  constructor(public title: string, message: string, public engine?: EngineStatus) {
    super(message)
  }
}

// The native EXE can be under a Windows extended-length path, while Python
// normally returns the same directory without the prefix.
function windowsPath(path: string) {
  return path.replace(/\//g, '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\')
    .replace(/^\\\\\?\\/, '').replace(/\\+$/, '').toLowerCase()
}

export function verifyEngine(engine: EngineStatus, health: { ok?: boolean, projects_dir?: string } | null) {
  if (health?.ok !== true || typeof health.projects_dir !== 'string') {
    throw new StartupError('无法识别本地引擎', '请检查 8765 端口是否被占用，确认程序和后端来自同一版本。', engine)
  }
  if (windowsPath(health.projects_dir) !== windowsPath(engine.root) + '\\projects') {
    throw new StartupError('另一份安装正在使用本地引擎',
      '为保护草稿，已停止连接。请保存并关闭另一份 VlogCut Studio，再重试。', engine)
  }
}

async function desktopStatus(start: boolean) {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<EngineStatus>('desktop_engine', { start })
}

export async function waitForEngine(retry: boolean, status = desktopStatus) {
  let engine = await status(retry)
  // Windows may close the HTTP connection before reporting process exit.
  // An immediate retry then sees the old child as running. Only a confirmed
  // exit during that retry may consume one additional start request.
  let pendingRestart = retry && engine.status === 'starting'
  const deadline = Date.now() + 30000
  for (let attempt = 0; ; attempt++) {
    switch (engine.status) {
      case 'setup':
        throw new StartupError('还需要安装剪辑环境',
          '请在程序目录运行 Setup-Windows.cmd。首次安装需要联网，并提前装好 Miniforge 或 Miniconda。安装完成后点下方重试。', engine)
      case 'incomplete':
        throw new StartupError('缺少本地引擎文件',
          '请把发行版 ZIP 完整解压到可写入的目录，确认程序旁有 backend 文件夹。', engine)
      case 'failed':
      case 'exited':
        throw new StartupError('本地引擎启动失败',
          '请检查日志，或在程序目录运行 Setup-Windows.cmd 检查 Python 依赖和视频编码器。', engine)
    }
    try {
      const res = await fetch(resolveApiUrl('/api/system/health'), {
        signal: AbortSignal.timeout(2000), cache: 'no-store', redirect: 'error',
      })
      verifyEngine(engine, res.ok ? await res.json().catch(() => null) : null)
      return engine
    } catch (error) {
      if (error instanceof StartupError) throw error
      if (engine.status === 'external' && attempt >= 2) {
        throw new StartupError('本地端口 8765 已被占用', '请先确认占用端口的程序，释放端口后重试。', engine)
      }
      if (Date.now() >= deadline) {
        throw new StartupError('本地引擎响应超时', '请查看日志或稍后重试。', engine)
      }
      await new Promise(resolve => window.setTimeout(resolve, Math.min(600, 150 + attempt * 100)))
      if (attempt % 3 === 2) {
        engine = await status(false)
        if (pendingRestart && engine.status === 'exited') {
          pendingRestart = false
          engine = await status(true)
        }
      }
    }
  }
}

export async function prepareEngine(retry: boolean) {
  return isTauriDesktop() ? waitForEngine(retry) : undefined
}
