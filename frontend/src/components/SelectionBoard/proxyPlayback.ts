import type { PlannedClipEntry } from '../../types'

/** Play one source interval. Cleanup also invalidates late seek/play events, so
 * changing shots cannot advance or stop a newer preview. */
export function playProxyRange(
  player: HTMLVideoElement,
  clip: Pick<PlannedClipEntry, 'source_start' | 'source_end'>,
  next: () => void,
  error: (message: string) => void,
) {
  let live = true
  let started = false
  let raf = 0
  let end = clip.source_end
  const stop = () => {
    if (!live) return
    live = false
    cancelAnimationFrame(raf)
    player.removeEventListener('loadedmetadata', prepare)
    player.removeEventListener('seeked', play)
    player.removeEventListener('ended', finish)
    player.removeEventListener('timeupdate', check)
    player.removeEventListener('error', fail)
    player.pause()
  }
  function fail() {
    if (!live) return
    stop()
    error('代理无法播放，请检查素材或重新生成代理。')
  }
  function finish() {
    if (!live || !started) return
    stop()
    next()
  }
  function check() {
    if (player.currentTime >= end) finish()
  }
  function tick() {
    check()
    if (live) raf = requestAnimationFrame(tick)
  }
  function play() {
    if (!live || started) return
    started = true
    player.play().catch(fail)
    raf = requestAnimationFrame(tick)
  }
  function prepare() {
    if (!live) return
    const start = Math.max(0, clip.source_start)
    if (Number.isFinite(player.duration)) end = Math.min(player.duration, end)
    if (!(end > start) || end < clip.source_end - 0.15) {
      stop()
      error('代理没有覆盖该镜头的源区间，请检查素材。')
      return
    }
    if (Math.abs(player.currentTime - start) < 0.001 && !player.seeking) play()
    else {
      player.addEventListener('seeked', play, { once: true })
      try { player.currentTime = start } catch { fail() }
    }
  }
  player.addEventListener('ended', finish)
  player.addEventListener('timeupdate', check)
  player.addEventListener('error', fail)
  if (player.error) fail()
  else if (player.readyState >= 1) prepare()
  else player.addEventListener('loadedmetadata', prepare, { once: true })
  return stop
}
