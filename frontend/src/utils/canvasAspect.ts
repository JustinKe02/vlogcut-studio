import type { AspectRatio } from '../types'

export const canvasLabels:Record<AspectRatio,string>={
  '16:9':'横屏','9:16':'竖屏','4:3':'相机','3:4':'竖图','1:1':'正方形','4:5':'竖版照片','2.35:1':'宽银幕',
}
export const canvasRatios=Object.keys(canvasLabels) as AspectRatio[]
export function aspectNumber(aspect?:string) {
  const [w,h]=(aspect || '16:9').split(':').map(Number)
  return w>0 && h>0 ? w/h : 16/9
}
export function canvasSize(aspect:string, short=1080) {
  const ratio=aspectNumber(aspect)
  const stretch=Math.max(ratio,1/ratio)
  const shortSide=2*Math.round(Math.min(2160,short)/2)
  const longSide=Math.min(2*Math.round(shortSide*8/9),2*Math.round(shortSide*stretch/2))
  const side=Math.min(shortSide,2*Math.round(longSide/stretch/2))
  return ratio<1 ? {width:side,height:longSide} : {width:longSide,height:side}
}
