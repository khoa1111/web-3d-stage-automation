import test from 'node:test';
import assert from 'node:assert/strict';
import {VideoSync} from '../src/videoSync.mjs';
class Clip extends EventTarget {
  constructor(duration){super();Object.assign(this,{duration,currentTime:0,paused:true,readyState:4})}
  play(){this.paused=false;return Promise.resolve()}
  pause(){this.paused=true}
}
globalThis.HTMLVideoElement=Clip;
globalThis.requestAnimationFrame=()=>1;
globalThis.cancelAnimationFrame=()=>{};
for(const recover of [true,false])test('remove longest clip after follower seek fails, recovered='+recover,()=>{
  const a=new Clip(30),b=new Clip(20),c=new Clip(10);
  const clips=[a,b,c];
  const ctrl=()=>({classList:{add(){},remove(){},toggle(){}},addEventListener(){}});
  const s=new VideoSync({groupsWithState:()=>clips.map((image,i)=>[i,{image}])},ctrl,String);
  s.refresh();s.play();
  Object.defineProperty(b,'currentTime',{configurable:true,get:()=>0,set:()=>{throw Error('detached')}});
  s.seek(2);assert.ok(b.paused&&!c.paused);
  clips.shift();a.pause();
  if(recover)Object.defineProperty(b,'currentTime',{value:0,writable:true});
  s.refresh();s._tick();
  assert.ok(!s.isPlaying() || (!s._master().paused && s._raf),'playing UI needs a running clock or a clean stop');
});

for(const op of ['scrub','loop','replay'])test('master refuses '+op+' without leaving partial playback',()=>{
  const a=new Clip(30),b=new Clip(10),live=new Clip(Infinity);
  live._isLive=true;
  const ctrl=()=>({classList:{add(){},remove(){},toggle(){}},addEventListener(){}});
  const s=new VideoSync({groupsWithState:()=>[b,a,live].map((image,i)=>[i,{image}])},ctrl,String);
  s.refresh();s.play();s.seek(2);
  let attempts=0;
  Object.defineProperty(a,'currentTime',{configurable:true,get:()=>op==='scrub'?2:30,set:()=>{attempts++;throw Error('detached')}});
  if(op==='scrub')s.seek(4);
  else {
    a.paused=a.ended=true;
    if(op==='loop')a.dispatchEvent(new Event('ended'));
    else s.play();
  }
  assert.equal(attempts,1);assert.equal(b.currentTime,2);
  assert.ok(a.paused&&b.paused&&!s._running&&!s._raf);
  assert.ok(!live.paused);assert.equal(live.currentTime,0);
});

test('a rejected follower promoted to master stops finite tracks until retry',async()=>{
  const a=new Clip(30),b=new Clip(20),c=new Clip(10),live=new Clip(Infinity);
  live._isLive=true;
  const clips=[a,b,c,live];
  const ctrl=()=>({classList:{add(){},remove(){},toggle(){}},addEventListener(){}});
  const s=new VideoSync({groupsWithState:()=>clips.map((image,i)=>[i,{image}])},ctrl,String);
  b.play=()=>Promise.reject({name:'NotAllowedError'});
  s.refresh();s.play();await Promise.resolve();
  assert.ok(!a.paused&&b.paused&&!c.paused);
  clips.shift();a.pause();s.refresh();
  assert.ok(b.paused&&c.paused&&!s._running&&!s._raf);
  assert.ok(!live.paused);
  delete b.play;
  s.play();
  assert.ok(!b.paused&&!c.paused&&s._running&&s._raf);
  s.pause();
});

test('one loop rewinds each group once even when ended clears only on play',()=>{
  const a=new Clip(30),b=new Clip(20);
  const ctrl=()=>({classList:{add(){},remove(){},toggle(){}},addEventListener(){}});
  const s=new VideoSync({groupsWithState:()=>[[0,{image:a}],[1,{image:b}]]},ctrl,String);
  s.refresh();s.play();
  a.paused=a.ended=b.paused=true;
  for(const v of [a,b]){
    v.time=v.duration;
    v.writes=0;
    Object.defineProperty(v,'currentTime',{get(){return this.time},set(t){this.time=t;this.writes++}});
  }
  a.dispatchEvent(new Event('ended'));
  for(const v of [a,b]){
    assert.equal(v.currentTime,0);
    assert.equal(v.writes,1);
    assert.ok(!v.paused);
  }
  s.pause();
});
