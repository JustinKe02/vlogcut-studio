import type { EffectClip } from '../types'
import { clipDuration, evaluateClipAnimation, evaluateClipTransform, type ActiveClipHit } from '../utils/timeline'
import type { TransitionFrame } from '../utils/transitions'
import { paintEffects, surface } from '../utils/paintEffects'
import { captureMask } from './PenMask'

export type Layer = { canvas: HTMLCanvasElement; hit?: ActiveClipHit | null; role: 'main' | 'previous' | 'overlay' }

const decoded = new Map<string,HTMLImageElement>()
async function maskLayer(ctx: CanvasRenderingContext2D, url: string, invert = false) {
  let img = decoded.get(url)
  if (!img) {
    img = new Image()
    img.src = url
    await img.decode()
    if (decoded.size >= 8) decoded.delete(decoded.keys().next().value!)
    decoded.set(url,img)
  }
  ctx.save()
  ctx.globalCompositeOperation = invert ? 'destination-out' : 'destination-in'
  ctx.drawImage(img, 0, 0, ctx.canvas.width, ctx.canvas.height)
  ctx.restore()
}

/** Freeze every WebGL source before the first asynchronous decode. A playing
 * timeline can change the renderer and its canvas while a glyph is loading. */
export async function composeFrame(
  layers: Layer[], aspect: string, transition: TransitionFrame, effects: EffectClip[], time: number,
  pool: CanvasRenderingContext2D[] = [], short = 1080,
) {
  const long = Math.round(short * 8/9)*2
  const width = aspect === '9:16' ? short : aspect === '4:3' ? 2*Math.round(short*2/3) : long
  const height = aspect === '9:16' ? long : short
  const ctx = surface(width, height, pool, 4)
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, width, height)

  const frames = await Promise.all(layers.map(async ({ canvas, hit, role },index) => {
    const layer = surface(width, height, pool, index+5)
    const clip = hit?.clip
    const transform = hit && evaluateClipTransform(hit.clip, hit.clipLocalTime)
    const animation = hit && evaluateClipAnimation(hit.clip.animation, hit.clipLocalTime, clipDuration(hit.clip))
    const dx = (transform?.pos_x ?? 0) * 50 + (animation?.txPct ?? 0)
    const dy = (transform?.pos_y ?? 0) * 50 + (animation?.tyPct ?? 0)
    const zoom = (transform?.scale ?? 1) * (animation?.scale ?? 1)
    const fit = clip?.transform.fit_mode ?? 'contain'
    const cover = Math.max(width/canvas.width, height/canvas.height)
    const factor = fit === 'cover' ? cover : Math.min(width/canvas.width, height/canvas.height)
    layer.save()
    layer.translate(width/2, height/2)
    if (fit === 'blur_bg') {
      const w = canvas.width*cover*1.12, h = canvas.height*cover*1.12
      layer.filter = 'blur(26px) brightness(.68)'
      layer.drawImage(canvas, -w/2, -h/2, w, h)
    }
    layer.filter = animation && animation.blurPx > .2 ? 'blur(' + animation.blurPx + 'px)' : 'none'
    layer.globalAlpha = Math.max(0, Math.min(1, (transform?.opacity ?? 1) * (animation?.opacity ?? 1)))
    layer.translate(dx*width/100, dy*height/100)
    layer.scale((transform?.flip_horizontal ? -1 : 1) * zoom, zoom)
    layer.rotate((transform?.rotation ?? 0) * Math.PI / 180)
    const w = canvas.width*factor, h = canvas.height*factor
    layer.drawImage(canvas, -w/2, -h/2, w, h)
    layer.restore()

    const mask = captureMask(clip?.mask, hit?.clipLocalTime ?? 0, aspect)
    if (mask) await maskLayer(layer, mask.url, mask.invert)
    if (role === 'main' && transition.maskUrl) await maskLayer(layer, transition.maskUrl)
    return { layer, role, blend: clip?.transform.blend_mode }
  }))
  for (const { layer, role, blend } of frames) {
    ctx.save()
    if (role === 'overlay' && blend && blend !== 'normal') ctx.globalCompositeOperation = blend
    if (role === 'main') {
      ctx.globalAlpha = transition.opacity
      ctx.translate(width*transition.incomingX/100, height*transition.incomingY/100)
    }
    if (role === 'previous') {
      const z = transition.outgoingZoom
      ctx.translate(width*((1-z)/2 + transition.outgoingX/100), height*((1-z)/2 + transition.outgoingY/100))
      ctx.scale(z, z)
    }
    ctx.drawImage(layer.canvas, 0, 0)
    ctx.restore()
    if (role === 'main' && (transition.fadeWhite || transition.fadeBlack)) {
      ctx.fillStyle = transition.fadeBlack ? '#000' : '#fff'
      ctx.globalAlpha = transition.fadeBlack || transition.fadeWhite
      ctx.fillRect(0, 0, width, height)
      ctx.globalAlpha = 1
    }
  }
  paintEffects(ctx, effects, time, pool)
  return ctx.canvas
}

export async function captureComposite(
  layers: Layer[], aspect: string, transition: TransitionFrame, effects: EffectClip[], time: number,
) {
  const canvas = await composeFrame(layers,aspect,transition,effects,time)
  return canvas.toDataURL('image/png')
}
