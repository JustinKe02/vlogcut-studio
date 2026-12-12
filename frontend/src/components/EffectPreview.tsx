import { useLayoutEffect, useRef } from 'react'
import type { EffectClip } from '../types'
import type { TransitionFrame } from '../utils/transitions'
import { composeFrame, type Layer } from './coverComposite'

interface Props {
  layers: () => Layer[]
  aspect: string
  transition: TransitionFrame
  effects: EffectClip[]
  time: number
}

// Only mounted on frames covered by effects. Multiple WebGL sources may draw
// during a single animation tick. Compose them once, with no polling while idle.
export function EffectPreview(props: Props) {
  const ref = useRef<HTMLCanvasElement>(null)
  const latest = useRef(props)
  const request = useRef<() => void>()
  useLayoutEffect(() => {
    const target = ref.current
    const stage = target?.parentElement
    const ctx = target?.getContext('2d')
    if (!target || !stage || !ctx) return
    const pool:CanvasRenderingContext2D[] = []
    let live=true, busy=false, dirty=false, frame=0
    async function paint() {
      frame=0
      if (!live || busy || !target || !ctx || !stage) return
      busy=true
      dirty=false
      const scene=latest.current
      try {
        const layers=scene.layers()
        if (!layers.length) { target.hidden=true; return }
        const short=2*Math.round(Math.min(720, Math.max(240,Math.min(stage.clientWidth,stage.clientHeight)))/2)
        const canvas=await composeFrame(layers,scene.aspect,scene.transition,scene.effects,scene.time,pool,short)
        if (!live) return
        if (target.width !== canvas.width || target.height !== canvas.height) {
          target.width=canvas.width
          target.height=canvas.height
        }
        ctx.drawImage(canvas,0,0)
        target.hidden=false
      } catch {
        // A decoder, mask glyph or overlay may be between sources. Wait for
        // its next draw instead of painting pixels from the previous clip.
        target.hidden=true
      } finally {
        busy=false
        if (dirty) schedule()
      }
    }
    function schedule() {
      dirty=true
      if (live && !frame && !busy) frame=requestAnimationFrame(paint)
    }
    request.current=schedule
    stage.addEventListener('vc-picture-frame',schedule)
    const resize=new ResizeObserver(schedule)
    resize.observe(stage)
    const masks=new MutationObserver(schedule)
    masks.observe(stage,{attributes:true,attributeFilter:['data-text-mask'],subtree:true})
    return () => {
      live=false
      resize.disconnect()
      masks.disconnect()
      cancelAnimationFrame(frame)
      stage.removeEventListener('vc-picture-frame',schedule)
    }
  }, [])
  useLayoutEffect(() => {
    latest.current=props
    request.current?.()
  })
  return <canvas ref={ref} className="vc-effects-frame absolute inset-0 w-full h-full pointer-events-none z-[19]" />
}
