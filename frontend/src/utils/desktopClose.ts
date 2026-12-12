import { isTauriDesktop } from './nativeBridge'

/** The retry button uses the same native request as the title bar and Alt+F4. */
export async function requestDesktopClose(): Promise<void> {
  if (!isTauriDesktop()) return
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('request_desktop_close')
}

/** Tauri blocks closing until a save or explicit discard is approved. */
export function installDesktopCloseGuard(
  prepare: () => Promise<boolean>,
  onError: (error: unknown) => void,
): () => void {
  if (!isTauriDesktop()) return () => {}
  let disposed = false
  let busy = false
  let received = false
  let unlisten: (() => void) | undefined

  async function connect() {
    const [{ listen }, { invoke }] = await Promise.all([
      import('@tauri-apps/api/event'),
      import('@tauri-apps/api/core'),
    ])
    if (disposed) return

    async function handleRequest() {
      if (disposed || busy) return
      received = true
      busy = true
      let approved = false
      try {
        try {
          approved = (await prepare()) === true
        } finally {
          // Clear pending state even if saving throws. A later remount must
          // never replay a failed request as if the user clicked close again.
          if (!disposed) await invoke('resolve_desktop_close', { approved })
        }
        // A successful native destroy is queued. Ignore clicks until teardown.
        busy = approved
      } catch (error) {
        busy = false
        if (!disposed) onError(error)
      }
    }

    unlisten = await listen('vlogcut:close-requested', handleRequest, { target: 'main' })
    if (disposed) {
      unlisten()
      return
    }
    // Cover a close during startup without replaying a live event twice.
    const pending = await invoke<boolean>('pending_desktop_close')
    if (pending && !received) await handleRequest()
  }

  void connect().catch(error => {
    if (!disposed) onError(error)
  })
  return () => {
    if (disposed) return
    disposed = true
    unlisten?.()
  }
}
