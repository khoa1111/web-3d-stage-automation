import {getEventListeners} from 'node:events';
import * as api from "../src/benchmark.mjs";
import test from "node:test";
import assert from "node:assert/strict";

test('reject unavailable, empty, reset and inconsistent counters',()=>{
 for(const a of [null,undefined,{},0,true,'12',[3],[1,0,0],[2,3],[-1,0],[3,-1],[2.5,1],[3,.5],[NaN,1],[3,Infinity],[Number.MAX_SAFE_INTEGER+1,1],['2',0],Array(2)]) {
   assert.equal(api.qualityDelta(a,[15,4]),null,String(a));
   assert.equal(api.qualityDelta([0,0],a),null,String(a));
 }
 for(const b of [[5,1],[4,1],[6,0],[7,4]])assert.equal(api.qualityDelta([5,1],b),null);
});

test('complete video counters include pre-first and post-last callback frames',()=>{
 const baseline=Object.freeze([500,40]);
 assert.deepEqual(api.qualityDelta(baseline,[515,43]),{total:15,dropped:3,percent:20});
 assert.deepEqual(api.qualityDelta(baseline,[550,40]),{total:50,dropped:0,percent:0});
 assert.deepEqual(api.qualityDelta(baseline,[501,41]),{total:1,dropped:1,percent:100});
});
test('strict one percent decision does not round',()=>{
 for(const d of [0,1,5,10,25,224,225,226]){
  const q=api.qualityDelta([99,1],[22581,1+d]);
  assert.equal(q.percent<1,d*100<22482);
  assert.ok(Math.abs(q.percent-d*100/22482)<1e-10);
 }
 assert.equal(api.qualityDelta([0,0],[100,1]).percent<1,false);
});
test('cross-check delta arithmetic and monotonicity for small integral counters',()=>{
 for(let t0=0;t0<16;t0++)for(let d0=0;d0<=t0;d0++)
 for(let t1=0;t1<16;t1++)for(let d1=0;d1<=t1;d1++){
  const q=api.qualityDelta([t0,d0],[t1,d1]);
  const valid=t1>t0 && d1>=d0 && t1-d1>=t0-d0;
  assert.equal(q!==null,valid);
  if(valid) {
    assert.equal(q.total,t1-t0);
    assert.equal(q.dropped,d1-d0);
    assert.ok(q.percent>=0 && q.percent<=100);
  }
 }
});
for(const [total,dropped,decision] of [[100,1,'at least 1%'],[100001,1000,'under 1%'],[22482,5,'under 1%'],[100,100,'at least 1%']]){
 test('count full observation interval '+total+' / '+dropped,()=>{
  let calls=0;
  const q={totalVideoFrames:102,droppedVideoFrames:1};
  const stop=api.measureDrops({getVideoPlaybackQuality(){calls++;return q}});
  q.totalVideoFrames+=total;q.droppedVideoFrames+=dropped;
  const text=stop();assert.ok(text.includes('dropped '+dropped+'/'+total));
  assert.ok(text.includes(decision));
  q.totalVideoFrames++;
  assert.equal(stop(),text);assert.equal(calls,2);
 });
}
for(const [label,v] of Object.entries({
 unsupported:{},throws:{getVideoPlaybackQuality(){throw Error('unsupported')}},
 empty:{getVideoPlaybackQuality(){return {totalVideoFrames:20,droppedVideoFrames:0}}},
 reset:{n:10,getVideoPlaybackQuality(){return {totalVideoFrames:this.n--,droppedVideoFrames:0}}}
})){
 test('quality unavailable '+label,()=>assert.equal(api.measureDrops(v)(),'quality unavailable'));
}
class Clip extends EventTarget {
 constructor(){
  super();
  Object.assign(this,{muted:true,paused:false,readyState:4,seeking:false,currentTime:0,duration:5,playbackRate:1,frames:new Map(),id:0,total:10,dropped:1});
 }
 getVideoPlaybackQuality(){return {totalVideoFrames:this.total,droppedVideoFrames:this.dropped}}
 requestVideoFrameCallback(f){this.frames.set(++this.id,f);return this.id}
 cancelVideoFrameCallback(k){this.frames.delete(k)}
 fire(presentedFrames,expectedDisplayTime){
  const f=[...this.frames.values()];this.frames.clear();
  for(const cb of f)cb(expectedDisplayTime,{presentedFrames,expectedDisplayTime});
 }
}
function harness(hidden=false){
 const master=new Clip(),short=new Clip();
 short.duration=3;
 const statuses={},lines=[],button={},raf=new Map();
 let id=0;
 const panel={open:false,showModal(){this.open=true},close(){this.open=false;this.onclose?.()},remove(){},querySelector(q){return q==='button'?button:q==='ol'?{append(el){lines.push(el.textContent)}}:statuses}};
 const doc=globalThis.document=Object.assign(new EventTarget(),{hidden,body:{append(){}},createElement(tag){return tag==='dialog'?panel:{}}});
 globalThis.requestAnimationFrame=cb=>{raf.set(++id,cb);return id};
 globalThis.cancelAnimationFrame=id=>raf.delete(id);
 const sync={_master:()=>master,_timeline:()=>[master,short],play(){master.paused=short.paused=false},pause(){master.paused=short.paused=true},seek(t){master.currentTime=short.currentTime=t}};
 api.mountBenchmark(sync);
 function tick(){
  const handlers=[...raf.values()];raf.clear();
  for(const cb of handlers)cb(performance.now());
 }
 function finish(){
  master.currentTime=1;short.currentTime=.959;
  master.fire(1,40);short.fire(2,43);tick();
  master.fire(4,160);short.fire(4,123);
  master.total+=3;master.dropped++;short.total+=2;tick();
  master.dispatchEvent(new Event('ended'));
 }
 function clean(){
  assert.equal(raf.size,0);
  assert.equal(master.frames.size+short.frames.size,0);
  assert.equal(short.playbackRate,1);
  assert.equal(master.paused,true);
 }
 return {sync,master,short,doc,statuses,button,lines,panel,tick,finish,clean};
}
test('six-loop pair reports both denominators once',()=>{
 const h=harness();
 for(let i=0;i<6;i++)h.finish();
 h.clean();
 const rows=h.lines.filter(s=>s.includes('browser counters only'));
 assert.equal(rows.length,1);
 assert.match(rows[0],/Master.*dropped 6\/18.*Follower.*dropped 0\/12/i);
 h.button.onclick();h.clean();
});
test('deferred start excludes counters from hidden startup',()=>{
 const h=harness(true);
 h.master.total+=100;h.master.dropped+=99;
 h.doc.hidden=false;h.doc.dispatchEvent(new Event('visibilitychange'));
 for(let i=0;i<6;i++)h.finish();
 assert.match(h.lines.join('\n'),/dropped 6\/18/);
 h.button.onclick();h.clean();
});
test('hidden abort produces no rollup',()=>{
 const h=harness();
 h.finish();h.doc.hidden=true;h.doc.dispatchEvent(new Event('visibilitychange'));
 h.clean();assert.equal(h.lines.some(s=>s.includes('browser counters only')),false);
 h.button.onclick();h.clean();
});
test('close before visible detaches deferred start',()=>{
 const h=harness(true);h.button.onclick();
 assert.equal(getEventListeners(h.doc,'visibilitychange').length,0);
 h.doc.hidden=false;h.doc.dispatchEvent(new Event('visibilitychange'));h.clean();
});
test('close during playback removes capture handler',()=>{
 const h=harness();h.button.onclick();h.clean();
 assert.equal(getEventListeners(h.master,'ended').length,0);
 h.finish();assert.equal(h.lines.length,0);
});
test('one unsupported decoder does not hide the other result',()=>{
 const h=harness(true);h.master.getVideoPlaybackQuality=undefined;
 h.doc.hidden=false;h.doc.dispatchEvent(new Event('visibilitychange'));
 for(let i=0;i<6;i++)h.finish();
 assert.match(h.lines.join('\n'),/Master quality unavailable.*Follower dropped 0\/12/);
 h.clean();h.button.onclick();
});
test('benchmark owns rate adjustments only until reset',()=>{
  const h=harness();
  assert.equal(h.sync.benchmarkActive,true);
  for(let i=0;i<6;i++)h.finish();
  assert.equal(h.sync.benchmarkActive,false);
  h.button.onclick();h.clean();
});
