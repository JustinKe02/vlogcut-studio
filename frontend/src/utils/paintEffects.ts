import type { EffectClip } from '../types'
import { regionAt } from './effectRegions'

export function surface(width:number, height:number, pool:CanvasRenderingContext2D[], index:number) {
  const ctx = pool[index] ?? document.createElement('canvas').getContext('2d')
  if (!ctx) throw new Error('无法创建特效画布')
  pool[index] = ctx
  if (ctx.canvas.width !== width || ctx.canvas.height !== height) {
    ctx.canvas.width = width
    ctx.canvas.height = height
  } else {
    ctx.clearRect(0,0,width,height)
  }
  return ctx
}

// Canvas compositing is shared between the monitor and the video still used by
// the cover editor. No rulers, guides, drag handles or selection UI are sampled.
export function paintEffects(ctx:CanvasRenderingContext2D, effects:EffectClip[], time:number, pool:CanvasRenderingContext2D[]) {
  const {width:w,height:h} = ctx.canvas
  const short = Math.min(w,h)
  for (const ef of effects) {
    const intensity = ef.intensity, name = ef.effect_type
    ctx.save()
    const ref = () => {
      const temp = surface(w,h,pool,0)
      temp.drawImage(ctx.canvas,0,0)
      return temp.canvas
    }
    if (name === 'cinema_bars') {
      const bar = Math.max(1, Math.round(h*.13*intensity))
      ctx.fillStyle='#000'
      ctx.fillRect(0,0,w,bar)
      ctx.fillRect(0,h-bar,w,bar)
    } else if (name === 'mosaic' || name === 'region_blur' || name === 'spotlight') {
      const r = regionAt(ef,time)
      const width = Math.max(2,2*Math.round(r.width*w/2)), height = Math.max(2,2*Math.round(r.height*h/2))
      const x = Math.max(0,Math.min(w-width,2*Math.round((r.pos_x*w-width/2)/2)))
      const y = Math.max(0,Math.min(h-height,2*Math.round((r.pos_y*h-height/2)/2)))
      if (name === 'mosaic') {
        const block = Math.max(2,Math.round(short*(.008+.054*intensity)))
        const cols = Math.ceil(width/block), rows = Math.ceil(height/block)
        const tiny = surface(cols,rows,pool,1)
        // GPU downscaling can sample one texel per cell. Average the
        // selected pixels explicitly to match FFmpeg's pixelize=avg.
        const image = ctx.getImageData(x,y,width,height).data
        const means = tiny.createImageData(cols,rows)
        for (let row=0; row<rows; row++) for (let col=0; col<cols; col++) {
          let red=0, green=0, blue=0
          const bottom = Math.min(height,(row+1)*block)
          const right = Math.min(width,(col+1)*block)
          for (let v=row*block;v<bottom;v++) {
            let k=4*(v*width+col*block)
            for (let u=col*block;u<right;u++,k+=4) {
              red+=image[k]; green+=image[k+1]; blue+=image[k+2]
            }
          }
          const pixels=(bottom-row*block)*(right-col*block)
          const i=4*(row*cols+col)
          means.data[i]=red/pixels
          means.data[i+1]=green/pixels
          means.data[i+2]=blue/pixels
          means.data[i+3]=255
        }
        tiny.putImageData(means,0,0)
        ctx.beginPath()
        ctx.rect(x,y,width,height)
        ctx.clip()
        ctx.imageSmoothingEnabled=false
        ctx.drawImage(tiny.canvas,x,y,cols*block,rows*block)
      } else if (name === 'region_blur') {
        const source=ref()
        ctx.beginPath()
        ctx.rect(x,y,width,height)
        ctx.clip()
        ctx.filter='blur('+Math.max(.5,intensity*short*.032)+'px)'
        ctx.drawImage(source,0,0)
      } else {
        ctx.fillStyle='rgba(0,0,0,'+intensity+')'
        ctx.beginPath()
        ctx.rect(0,0,w,h)
        ctx.rect(x,y,width,height)
        ctx.fill('evenodd')
      }
    } else if (name === 'quad') {
      const source=ref()
      for (let i=0; i<4; i++) ctx.drawImage(source,(i%2)*w/2,Math.floor(i/2)*h/2,w/2,h/2)
    } else if (name === 'shake') {
      const x=w*.014*intensity, y=h*.014*intensity
      ctx.drawImage(ref(),x*(Math.sin(time*28)-1),y*(Math.cos(time*23)-1),w+2*x,h+2*y)
    } else if (name === 'rgb_split') {
      const source=ref(), offset=Math.max(1,Math.round(short*intensity*.014))
      const temp=surface(w,h,pool,2)
      ctx.fillStyle='#000'
      ctx.fillRect(0,0,w,h)
      ctx.globalCompositeOperation='lighter'
      for (let i=0; i<3; i++) {
        temp.save()
        temp.fillStyle=['#f00','#0f0','#00f'][i]
        temp.fillRect(0,0,w,h)
        temp.globalCompositeOperation='multiply'
        temp.drawImage(source,0,0)
        temp.restore()
        ctx.drawImage(temp.canvas,(1-i)*offset,0)
      }
    } else if (name === 'retro_vignette') {
      const g=ctx.createRadialGradient(w/2,h/2,0,w/2,h/2,Math.hypot(w,h)/2)
      g.addColorStop(0,'rgba(35,18,0,0)')
      g.addColorStop(.45,'rgba(35,18,0,.05)')
      g.addColorStop(1,'rgba(35,18,0,'+(.3+.55*intensity)+')')
      ctx.fillStyle=g
      ctx.fillRect(0,0,w,h)
    } else if (name === 'flash') {
      ctx.globalCompositeOperation='lighter'
      ctx.fillStyle='rgba(255,255,255,'+((.15+.35*intensity)*Math.abs(Math.sin(time*12)))+')'
      ctx.fillRect(0,0,w,h)
    } else if (name === 'film_grain') {
      const tile=surface(128,128,pool,3)
      const pixels=tile.createImageData(128,128)
      let seed = Math.round(time*30)+341
      for (let i=0;i<pixels.data.length;i+=4) {
        seed = Math.imul(seed,1664525)+1013904223
        const luma = seed>>>24
        pixels.data.set([luma,luma,luma,255],i)
      }
      tile.putImageData(pixels,0,0)
      ctx.globalAlpha=.14*intensity
      ctx.fillStyle=ctx.createPattern(tile.canvas,'repeat')!
      ctx.fillRect(0,0,w,h)
    } else {
      const source=ref()
      if (name === 'mono') ctx.filter='grayscale('+intensity+')'
      if (name === 'sepia') ctx.filter='sepia('+intensity+')'
      if (name === 'blur') ctx.filter='blur('+(.022*short*intensity)+'px)'
      if (name === 'glow') {
        ctx.filter='blur('+(.018*short)+'px)'
        ctx.globalCompositeOperation='screen'
        ctx.globalAlpha=intensity
      }
      ctx.drawImage(source,0,0)
    }
    ctx.restore()
  }
}
