import assert from 'node:assert/strict';
import {VideoSync} from '../src/videoSync.mjs';
class Clip extends EventTarget {
  constructor(duration) {
    super();
    Object.assign(this,{duration,readyState:4,paused:true,time:0,writes:0,volume:.4,muted:true});
  }
  get currentTime(){return this.time}
  set currentTime(t){this.writes++;this.time=t;if(t<this.duration)this.ended=false}
  pause(){this.paused=true}
  play(){this.ended=false;this.paused=false;return Promise.resolve()}
}
globalThis.HTMLVideoElement=Clip;
globalThis.requestAnimationFrame=()=>1;
globalThis.cancelAnimationFrame=()=>{};
let now=0;
Object.defineProperty(globalThis,'performance',{value:{now:()=>now},configurable:true});
import test from 'node:test';
for(const operation of ['resume','scrub','play','pause']){
  test(operation+' tolerates a detached follower and preserves the healthy group',()=>{
    const a=new Clip(30),b=new Clip(10),c=new Clip(15);
    const ctrl=()=>({classList:{toggle(){},add(){},remove(){}},addEventListener(){}});
    const s=new VideoSync({groupsWithState:()=>[a,b,c].map((image,i)=>[i,{image}])},ctrl,String);
    s.refresh();s.play();a.time=2;b.pause();
    Object.defineProperty(b,'currentTime',{get:()=>0,set:()=>{throw Error('detached')}});
    if(operation==='resume')s._tick();
    if(operation==='scrub')s.seek(2);
    if(operation==='play')s.play();
    if(operation==='pause')s.pause();
    assert.equal(c.time,2);
    assert.equal(a.time,2);
    assert.equal(c.paused,operation==='pause');
    assert.equal(Boolean(s._raf),operation!=='pause');
  });
}

for (const op of ['resume','scrub','scrubEnd','align','hold','play','loop']) {
  for (const order of ['bad-first','bad-last','master-first']) {
    test(op+' '+order+' isolates a write error until explicit replay',()=>{
      const a=new Clip(30),b=new Clip(10),c=new Clip(20),live=new Clip(Infinity);
      live._isLive=true;
      const videos=order==='bad-first'?[b,c,a]:order==='bad-last'?[c,a,b]:[a,b,c];
      videos.push(live,c);
      const ctrl=()=>({classList:{toggle(){},add(){},remove(){}},addEventListener(){}});
      const s=new VideoSync({groupsWithState:()=>videos.map((image,i)=>[i,{image}])},ctrl,String);
      s.refresh();s.play();
      const t=op==='hold'||op==='scrubEnd'?12:2;
      a.time=t;
      b.muted=false;
      if(['play','resume','scrub'].includes(op))b.pause();
      let attempts=0;
      Object.defineProperty(b,'currentTime',{configurable:true,get:()=>0,set:()=>{attempts++;throw Error('detached')}});
      if(op==='loop'){
        a.ended=a.paused=true;a.time=30;c.time=19;
        a.dispatchEvent(new Event('ended'));
      }else if(op.startsWith('scrub'))s.seek(t);
      else if(op==='play')s.play();
      else s._tick();
      assert.equal(a.time,op==='loop'?0:t);
      assert.equal(c.time,a.time);
      assert.ok(!a.paused&&!c.paused&&s._raf);
      assert.ok(b.paused,'failed follower should not continue audible out-of-sync playback');
      assert.equal(b.muted,false);assert.equal(b.volume,.4);
      assert.equal(live.writes,0);
      for(let j=0;j<60;j++){now+=20;s._tick()}
      assert.equal(attempts,1);
      delete b.currentTime;
      a.time=3;s.play();
      assert.ok(!b.paused);assert.equal(b.time,3);assert.equal(live.writes,0);
    });
  }
}

test('a refused play still allows subsequent manual positioning',async()=>{
  const a=new Clip(30),b=new Clip(10);
  const ctrl=()=>({classList:{toggle(){},add(){},remove(){}},addEventListener(){}});
  const s=new VideoSync({groupsWithState:()=>[a,b].map((image,i)=>[i,{image}])},ctrl,String);
  b.play=()=>Promise.reject({name:'NotAllowedError'});
  s.refresh();s.play();await Promise.resolve();
  s.seek(3);
  assert.equal(b.time,3);assert.ok(b.paused);
});

test('an expired clip rejecting its initial hold stays isolated across automatic loops',()=>{
  const a=new Clip(30),b=new Clip(10),c=new Clip(5),live=new Clip(Infinity);
  live._isLive=true;
  const ctrl=()=>({classList:{toggle(){},add(){},remove(){}},addEventListener(){}});
  const s=new VideoSync({groupsWithState:()=>[b,c,live,a,b].map((image,i)=>[i,{image}])},ctrl,String);
  let attempts=0;
  Object.defineProperty(b,'currentTime',{configurable:true,get:()=>0,set:()=>{attempts++;throw Error('removed')}});
  a.time=16;b.muted=false;s.refresh();s.play();
  assert.equal(attempts,1);assert.equal(c.time,4.99);
  for(let i=0;i<3;i++){
    a.time=30;a.ended=a.paused=true;a.dispatchEvent(new Event('ended'));
    assert.ok(!a.paused&&!c.paused&&b.paused);
    assert.equal(c.time,0);assert.equal(a.time,0);
    a.time=16;s._tick();
    assert.equal(attempts,1);assert.equal(c.time,4.99);
  }
  delete b.currentTime;
  s.play();assert.equal(b.time,9.99);assert.equal(b.writes,1);
  s.seek(2);assert.ok(!b.paused&&!b.muted);assert.equal(b.volume,.4);
  assert.equal(live.writes,0);
});

function loopFixture(){
  const master=new Clip(6), wing=new Clip(3), live=new Clip(Infinity);
  live._isLive=true;
  const controls=()=>({classList:{toggle(){},add(){},remove(){}},addEventListener(){}});
  const sync=new VideoSync({groupsWithState:()=>[master,wing,live].map((image,i)=>[i,{image}])},controls,String);
  sync.refresh();
  function rewind(){
    master.ended=master.paused=true;
    master.time=master.duration;
    master.dispatchEvent(new Event('ended'));
  }
  return {master,wing,live,sync,rewind};
}

for(const reason of ['NotAllowedError','NotSupportedError']){
  for(const source of ['muted','audible','live']){
    test('rejected '+source+' stays isolated across loops: '+reason,async()=>{
      const {master,wing,live,sync,rewind}=loopFixture();
      const denied=source==='live'?live:wing;
      denied.muted=source!=='audible';
      master.webkitAudioDecodedByteCount=0;
      denied.webkitAudioDecodedByteCount=20;
      let attempts=0;
      denied.play=()=>{attempts++;return Promise.reject({name:reason})};
      sync.play();
      sync._flushStarts(true);
      await Promise.resolve();
      for(let i=0;i<4;i++){
        rewind();
        await Promise.resolve();
        assert.equal(attempts,1);
        assert.equal(denied.writes,0);
        assert.equal(sync._pendingStarts.length,0);
        assert.ok(!master.paused&&denied.paused);
        assert.equal(sync._blocked.get(denied),reason==='NotAllowedError'?denied.muted:null);
      }
      sync.seek(1);
      assert.equal(denied.time,source==='live'?0:1);
      assert.equal(attempts,1);
      delete denied.play;
      sync.play();
      assert.ok(!denied.paused&&!master.paused);
      sync.pause();
    });
  }
}

test('late play denial from a previous loop cannot block a successful new attempt',async()=>{
  const {wing,sync,rewind}=loopFixture();
  let reject;
  wing.play=()=>new Promise((_,fail)=>{reject=fail});
  sync.play();
  delete wing.play;
  rewind();
  reject({name:'NotAllowedError'});
  await Promise.resolve();
  assert.ok(!sync._blocked.has(wing)&&!wing.paused);
  sync.pause();
});
