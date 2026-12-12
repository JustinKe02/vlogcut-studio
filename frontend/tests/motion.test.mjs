import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {build} from 'esbuild'

const program=await build({
  stdin:{contents:`
    export * from "./motion"
    export * from "./timeline"
    export * from "./timelineEdits"
    export * from "./musicTiming"
    export * from "./beatCuts"
  `,resolveDir:fileURLToPath(new URL('../src/utils/',import.meta.url))},
  bundle:true,platform:'browser',format:'esm',write:false,
})
const {motionTime,moveMotionKey,sameFrame,ease,clipDuration,evaluateClipTransform,sliceVideo,
  retimeVideo,timelineBeats,beatGrid,toggleBeat,snapCandidates,beatCuts}=
  await import('data:text/javascript;base64,'+Buffer.from(program.outputFiles[0].contents).toString('base64'))
const near=(a,b,t=1e-5)=>assert.ok(Math.abs(a-b)<t, a+' ≠ '+b)
const clip=(easing='linear')=>({
  id:'c',asset_id:'v',source_start:2,source_end:6,timeline_start:0,speed:1,track:'V1',
  audio:{fade_in:.2,fade_out:.2},transform:{},mask:{type:'rect',keyframes:[{time:1},{time:3}]},
  keyframes:[
    {id:'k1',time:0,pos_x:-.3,pos_y:.1,scale:1,opacity:.1,rotation:-70,easing,bezier:[.16,.1,.45,.93]},
    {id:'k2',time:4,pos_x:.9,pos_y:-.7,scale:2,opacity:1,rotation:180},
  ],
})

test('cut preserves values at interior frames for quadratic, step and cubic segments',()=>{
  for (const mode of ['linear','hold','ease_in_out','ease_in','ease_out','bezier']) {
    const c=clip(mode)
    for(const [from,to] of [[.5,3.3],[1.8,4],[0,1.1],[2.1,3.83]]) {
      const part=sliceVideo(c,from,to)
      for(let i=0;i<=64;i++) {
        const local=(to-from)*i/64
        const before=evaluateClipTransform(c,local+from),after=evaluateClipTransform(part,local)
        near(before.scale,after.scale)
        near(before.opacity,after.opacity)
        near(before.rotation,after.rotation,.0001)
      }
    }
  }
  near(ease(.5,'bezier',[.25,.25,.75,.75]),.5)
  assert.equal(ease(.999,'hold'),0)
  assert.equal(ease(1,'hold'),1)
})

test('a hold switches on the keyframe even with a fractional overlay start',()=>{
  const c=clip('hold')
  c.timeline_start=.5
  c.keyframes.splice(1,0,{...c.keyframes[0],time:4/24,opacity:.9})
  c.keyframes[2].time=7/24
  for (const [frame,expected] of [[15,.1],[16,.9],[18,.9],[19,1]])
    near(evaluateClipTransform(c,frame/24-c.timeline_start).opacity,expected)
})

test('60 and 120 fps preserve adjacent keyframes and prevent drag collisions',()=>{
  for(const fps of [29.97,60,120]) {
    near(motionTime(3.01/fps,1,fps),3/fps)
    assert.ok(!sameFrame(4/fps,3/fps,fps))
    const keys=[{id:'a',time:0},{id:'b',time:.5},{id:'c',time:1}]
    near(moveMotionKey(keys,'b',-1,1,fps),1/fps)
    near(moveMotionKey(keys,'b',1.3,1,fps),(Math.round(fps)-1)/fps)
  }
})
test('speed changes retime transform and mask keys; a round trip restores their times',()=>{
  const c=clip()
  const fast=retimeVideo(c,{speed:2})
  assert.deepEqual(fast.keyframes.map(k=>k.time),[0,2])
  assert.deepEqual(fast.mask.keyframes.map(k=>k.time),[.5,1.5])
  const variable=retimeVideo(c,{speed_curve_preset:'custom',speed_curve:[{x:0,y:.5},{x:1,y:2}]})
  near(variable.keyframes[1].time,clipDuration(variable))
  const flat=retimeVideo(variable,{speed_curve_preset:'none',speed_curve:[],speed:1})
  near(flat.mask.keyframes[0].time,1)
  near(flat.mask.keyframes[1].time,3)
  assert.equal(c.keyframes[1].time,4)
})

test('BPM, repeated beat cuts, trim, snapping and empty selection safety share the same time map',()=>{
  const music={id:'music',source_start:1,source_end:3,speed:2,duration:4,timeline_start:.25,
    beat_markers:[0,.5,1,1.5,2.5,3,3.5],track_index:0,loop:true}
  assert.deepEqual(timelineBeats(music,2.8),[.25,.5,1,1.25,1.5,2,2.25,2.5])
  assert.deepEqual(beatGrid(music,120,2.5,4),[0,.5,1.5,2.5,3.5])
  assert.deepEqual(toggleBeat(music,2.54,4),[0,.5,1,2.5,3,3.5])
  const p={fps:24,clips:[clip('bezier')],bgm_clips:[music],assets:[{id:'v',duration:10}],subtitles:[]}
  assert.ok(snapCandidates(p,0).includes(3.5))
  assert.throws(()=>beatCuts(p,'music',1,[]),/选择/)
  const plan=beatCuts(p,'music',2)
  assert.ok(plan.clips.length>2)
  near(plan.clips.reduce((sum,c)=>sum+clipDuration(c),0),4)
  near(plan.clips[0].audio.fade_out,0)
  near(plan.clips[1].audio.fade_in,0)
})
