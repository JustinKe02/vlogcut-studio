import type { TimelineClip, TransitionSettings, TransitionType } from '../types'
import { clipDuration, computeTransitionOverlap } from './timeline'

/** Return the incoming clips only. Never bridge an intentional gap. */
export function transitionSeams(clips: TimelineClip[]) {
  const main = clips.filter(c => c.track === 'V1' && !c.disabled)
    .sort((a, b) => a.timeline_start - b.timeline_start)
  return main.filter((clip, i) => i > 0 &&
    main[i - 1].timeline_start + clipDuration(main[i - 1]) >= clip.timeline_start - .002)
}

/** Rebuild from the original gaps so adding one transition cannot open a
 * gap at the very next seam on a non-magnetic timeline. */
export function changeTransitions(clips: TimelineClip[], targets: Set<string>, patch: Partial<TransitionSettings>) {
  const main = clips.filter(c => c.track === 'V1' && !c.disabled)
    .sort((a, b) => a.timeline_start - b.timeline_start)
  let end = 0
  for (let i = 0; i < main.length; i++) {
    const clip = main[i]
    const gap = clip.timeline_start - end
    end = clip.timeline_start + clipDuration(clip)
    if (!i) continue
    if (targets.has(clip.id)) {
      clip.transition_in = {
        type: clip.transition_in?.type ?? 'none',
        duration: clip.transition_in?.duration ?? .4,
        ...patch,
      }
    }
    const previous = main[i - 1]
    const spacing = gap > .002 ? gap : -computeTransitionOverlap(previous, clip)
    clip.timeline_start = Math.round((previous.timeline_start + clipDuration(previous) + spacing) * 1e4) / 1e4
  }
}

export interface TransitionFrame {
  opacity: number
  fadeBlack: number
  fadeWhite: number
  incomingX: number
  incomingY: number
  outgoingX: number
  outgoingY: number
  outgoingZoom: number
  maskUrl?: string
  pixelSize: number
}
const smooth = (v: number) => v < 0 ? 0 : v > 1 ? 1 : v * v * (3 - 2 * v)
const round = (value: number) => +value.toFixed(4)
const svgUrl = (body: string) => 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000" viewBox="0 0 1 1" preserveAspectRatio="none">' + body + '</svg>')
const rect = (x: number, y: number, width: number, height: number) =>
  `<rect x="${round(x)}" y="${round(y)}" width="${round(width)}" height="${round(height)}"/>`

// Same normalized coordinates as xfade. Both CSS and cover capture consume the
// same alpha image. Wipe directions denote movement of the boundary.
function edgeMask(type: TransitionType, p: number, aspect: number) {
  const q = 1 - p
  if (type.startsWith('wipe')) {
    const direction = type.slice(4)
    const x = direction === 'left' || direction.endsWith('l') ? q : 0
    const y = direction === 'up' || direction.startsWith('t') ? q : 0
    return svgUrl(direction.length === 2
      ? rect(x, 0, p, 1) + rect(0, y, 1, p)
      : direction === 'up' || direction === 'down' ? rect(0, y, 1, p) : rect(x, 0, p, 1))
  }
  const circle = type.startsWith('circle')
  const horizontal = type.startsWith('horz') || type === 'smoothup' || type === 'smoothdown'
  const reversed = type === 'smoothright' || type === 'smoothdown'
  const radius = Math.hypot(aspect, 1) / 2
  const tag = circle ? 'radialGradient' : 'linearGradient'
  const coords = circle ? `cx=".5" cy=".5" r="1" gradientTransform="translate(.5 .5) scale(${radius/aspect} ${radius}) translate(-.5 -.5)"`
    : horizontal ? 'x2="0" y2="1"' : 'x2="1" y2="0"'
  let stops = ''
  for (let i = 0; i <= 32; i++) {
    const t = i / 32
    const v = circle ? 3*p - .5 - (type === 'circleopen' ? t : 1-t)
      : type.startsWith('smooth') ? 2*p - 1 + (reversed ? 1-t : t)
      : 2*p - (type.endsWith('open') ? Math.abs(2*t-1) : 1-Math.abs(2*t-1))
    stops += `<stop offset="${t}" stop-opacity="${round(smooth(v))}"/>`
  }
  return svgUrl(`<${tag} id="g" ${coords}>${stops}</${tag}><rect width="1" height="1" fill="url(#g)"/>`)
}

// A seeded, stable noise pattern avoids flicker on repeated scrubs.
function dissolveMask(progress: number) {
  const canvas = document.createElement('canvas')
  canvas.width = 256
  canvas.height = 144
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const pixels = ctx.createImageData(canvas.width, canvas.height)
  let n = 1337
  for (let i = 3; i < pixels.data.length; i += 4) {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0
    pixels.data[i] = n < progress * 0x100000000 ? 255 : 0
  }
  ctx.putImageData(pixels, 0, 0)
  return canvas.toDataURL()
}

export function transitionFrame(type: TransitionType = 'none', progress = 1, outgoing = true, aspect = 16/9): TransitionFrame {
  const frame: TransitionFrame = {
    opacity: 1, fadeBlack: 0, fadeWhite: 0, outgoingX: 0, outgoingY: 0,
    incomingX: 0, incomingY: 0, outgoingZoom: 1, pixelSize: 0,
  }
  if (type === 'none' || progress >= 1) return frame
  const p = Math.max(0, progress)
  if (!outgoing || type === 'fadeblack' || type === 'fadewhite') {
    const into = outgoing ? p * smooth(p / .8) : 1
    const from = outgoing ? (1-p) * smooth((1 - p) / .8) : 0
    const solid = outgoing ? Math.max(0, 1-into-from) : 1-p
    frame.opacity = into / (into + from || 1)
    if (type === 'fadewhite') frame.fadeWhite = solid
    else frame.fadeBlack = solid
  } else if (type.startsWith('slide')) {
    const dx = type === 'slideleft' ? -100 : type === 'slideright' ? 100 : 0
    const dy = type === 'slideup' ? -100 : type === 'slidedown' ? 100 : 0
    frame.incomingX = dx * (p - 1)
    frame.incomingY = dy * (p - 1)
    frame.outgoingX = dx * p
    frame.outgoingY = dy * p
  } else if (type === 'zoomin') {
    frame.opacity = smooth(2*p - 1)
    frame.outgoingZoom = 1 / Math.max(.05, 1-smooth(p))
  } else if (type === 'pixelize') {
    frame.opacity = p
    frame.pixelSize = Math.ceil(50 * Math.min(p, 1-p)) / 2560
  } else if (type === 'fade') {
    frame.opacity = p
  } else if (type === 'dissolve') {
    if (typeof document !== 'undefined') frame.maskUrl = dissolveMask(p)
    if (!frame.maskUrl) frame.opacity = p
  } else {
    frame.maskUrl = edgeMask(type, p, aspect)
  }
  return frame
}
