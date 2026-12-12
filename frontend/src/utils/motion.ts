import type { ClipKeyframe, KeyframeEasing } from '../types'

export type Handles = [number,number,number,number]
export const defaultHandles:Handles=[.3,.1,.7,.9]
export const modes:Record<KeyframeEasing,string> = {
  linear:'线性',ease_in_out:'缓入缓出',ease_in:'缓入',ease_out:'缓出',hold:'保持',bezier:'自定义贝塞尔',
}
export const bound=(value:number,min:number,max:number)=>Math.min(max,Math.max(min,value))
const unit=(n:number)=>bound(n,0,1)
const bez=(p:number,a:number,b:number)=>3*p*(1-p)**2*a+3*(1-p)*p*p*b+p**3
const tangent=(p:number,a:number,b:number)=>(1-p)**2*a+2*p*(1-p)*(b-a)+p*p*(1-b)
const parameter=(x:number,a:number,b:number)=>{
  if (x<=0 || x>=1) return unit(x)
  let lo=0,hi=1
  for (let i=0;i<26;i++) {
    const mid=(lo+hi)/2
    if (bez(mid,a,b)<x) lo=mid
    else hi=mid
  }
  return (lo+hi)/2
}

export function ease(x:number, mode:KeyframeEasing='ease_in_out', controls?:Handles|null) {
  if (x<=0 || x>=1) return unit(x)
  if (mode==='hold') return 0
  if (mode==='linear') return x
  if (mode==='ease_in') return x*x
  if (mode==='ease_out') return 1-(1-x)**2
  if (mode==='bezier') {
    const [x1,y1,x2,y2]=controls??defaultHandles
    return bez(parameter(x,x1,x2),y1,y2)
  }
  return x<.5 ? 2*x*x : 1-2*(1-x)**2
}

export const motionTime=(t:number,duration:number,fps:number)=>{
  const rate=Math.max(1,fps||30)
  if (t>=duration) return duration
  return bound(Math.round(t*rate)/rate,0,duration)
}
export const sameFrame=(first:number,second:number,fps:number)=>
  Math.round(first*(fps||30))===Math.round(second*(fps||30))

export function moveMotionKey(ordered:ClipKeyframe[],id:string,to:number,duration:number,fps:number) {
  const i=ordered.findIndex(k=>k.id===id)
  if (i<0) return 0
  const low=i>0 ? (Math.round(ordered[i-1].time*fps)+1)/fps : 0
  const high=i+1<ordered.length ? (Math.round(ordered[i+1].time*fps)-1)/fps : duration
  if (high<low) return ordered[i].time
  return bound(motionTime(to,duration,fps),low,high)
}

/** Re-normalize the cubic between cut points using the two endpoint tangents. */
function span(handles:Handles,left:number,right:number):Handles {
  const [x1,y1,x2,y2]=handles
  const u=parameter(left,x1,x2), v=parameter(right,x1,x2)
  const normalize=(a:number,b:number)=>{
    const d=bez(v,a,b)-bez(u,a,b)
    if (d<1e-9) return [1/3,2/3]
    return [unit((v-u)*tangent(u,a,b)/d),unit(1-(v-u)*tangent(v,a,b)/d)]
  }
  const xs=normalize(x1,x2), ys=normalize(y1,y2)
  return [xs[0],ys[0],xs[1],ys[1]]
}

const incoming:Handles=[1/3,0,2/3,1/3]
const outgoing:Handles=[1/3,2/3,2/3,1]

/** Preserve the original path when a split falls inside a non-linear segment. */
export function sliceMotion(keys:ClipKeyframe[]|undefined,from:number,to:number,at:(time:number)=>ClipKeyframe) {
  if (!keys?.length) return keys
  const ordered=[...keys].sort((a,b)=>a.time-b.time)
  const values=new Map<number,ClipKeyframe>()
  for (const k of ordered) if (k.time>=from && k.time<=to) values.set(k.time,k)
  if (ordered[0].time<from && !values.has(from)) values.set(from,at(from))
  if (ordered[ordered.length-1].time>to && !values.has(to)) values.set(to,at(to))
  for (let i=1;i<ordered.length;i++) {
    const k=ordered[i-1], next=ordered[i]
    const start=Math.max(from,k.time),end=Math.min(to,next.time)
    if (start>=end || (start===k.time && end===next.time)) continue
    const mode=k.easing??'ease_in_out'
    const install=(a:number,b:number,controls?:Handles,low=k.time,high=next.time)=>{
      const anchor=values.get(a)??at(a)
      values.set(a,controls ? {...anchor,easing:'bezier',bezier:span(controls,(a-low)/(high-low),(b-low)/(high-low))}
        : {...anchor,easing:mode})
    }
    if (mode==='ease_in_out') {
      const mid=(k.time+next.time)/2
      if (start<mid) install(start,Math.min(mid,end),incoming,k.time,mid)
      if (end>mid) install(Math.max(mid,start),end,outgoing,mid,next.time)
    } else if (mode==='bezier') install(start,end,k.bezier??defaultHandles)
    else if (mode==='ease_in' || mode==='ease_out') install(start,end,mode==='ease_in'?incoming:outgoing)
    else install(start,end)
  }
  return [...values.values()].sort((a,b)=>a.time-b.time).map(k=>({...k,time:k.time-from}))
}
