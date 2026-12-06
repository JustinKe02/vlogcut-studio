let cachedApiOrigin: string | null = null

export function isTauriDesktop(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export function getApiOrigin(): string {
  if (cachedApiOrigin !== null) return cachedApiOrigin
  if (isTauriDesktop()) {
    cachedApiOrigin = 'http://127.0.0.1:8765'
    return cachedApiOrigin
  }
  cachedApiOrigin = ''
  return ''
}

export function resolveApiUrl(path: string | null | undefined): string {
  if (!path) return ''
  if (path.startsWith('http://') || path.startsWith('https://') || path.startsWith('blob:')) {
    return path
  }
  const origin = getApiOrigin()
  return origin ? `${origin}${path.startsWith('/') ? path : `/${path}`}` : path
}

export function getTasksWsUrl(): string {
  if (isTauriDesktop()) {
    return 'ws://127.0.0.1:8765/ws/tasks'
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${window.location.host}/ws/tasks`
}

export async function pickNativeFiles(opts: {
  title: string
  directory?: boolean
  multiple?: boolean
  extensions?: string[]
}): Promise<string[] | null> {
  if (!isTauriDesktop()) return null
  try {
    const { open } = await import('@tauri-apps/plugin-dialog')
    const selected = await open({
      title: opts.title,
      directory: opts.directory ?? false,
      multiple: opts.multiple ?? true,
      filters:
        !opts.directory && opts.extensions?.length
          ? [{ name: opts.title, extensions: opts.extensions }]
          : undefined,
    })
    if (!selected) return []
    return Array.isArray(selected) ? selected : [selected]
  } catch (err) {
    console.error('Native file dialog error:', err)
    return null
  }
}

export async function pickNativeDirectory(title = '选择目录'): Promise<string | null> {
  const picked = await pickNativeFiles({
    title,
    directory: true,
    multiple: false,
  })
  if (!picked || picked.length === 0) return null
  return picked[0]
}

export async function revealInExplorer(path: string): Promise<boolean> {
  if (!isTauriDesktop()) return false
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('reveal_in_explorer', { path })
    return true
  } catch (err) {
    console.error('reveal_in_explorer failed:', err)
    return false
  }
}

export async function launchJianyingApp(): Promise<string> {
  if (!isTauriDesktop()) return '请在桌面 APP 版中使用一键启动剪映'
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<string>('launch_jianying')
}
