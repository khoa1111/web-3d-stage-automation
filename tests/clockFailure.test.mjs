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

for (const mode of ['playing','delayed master','delayed follower','tick','promoted','before play','scrub','loop']) {
  test('fatal clock error stops finite playback only: '+mode, () => {
    const a=new Clip(30), b=new Clip(20), c=new Clip(10), live=new Clip(Infinity);
    live._isLive=true;
    const clips=[a,b,c,live];
    const ctrl=()=>({classList:{add(){},remove(){},toggle(){}},addEventListener(){}});
    const s=new VideoSync({groupsWithState:()=>clips.map((image,i)=>[i,{image}])},ctrl,String);
    s.refresh();
    if(mode.startsWith('delayed')){
      const [silent,audio]=mode==='delayed master'?[a,b]:[b,a];
      silent.webkitAudioDecodedByteCount=0; silent.muted=true;
      audio.webkitAudioDecodedByteCount=100;
    }
    if(mode==='before play') { live.play(); a.error={code:3}; }
    s.play();
    if(mode.startsWith('delayed'))assert.equal(s._pendingStarts.length,1);
    const clock=mode==='promoted'?b:a;
    clock.error={code:3};
    if(mode==='promoted'){clips.shift();a.pause();s.refresh();}
    else if(mode==='tick')s._tick();
    else if(mode==='scrub')s.seek(5);
    else if(mode==='loop'){a.ended=a.paused=true;a.dispatchEvent(new Event('ended'));}
    else if(mode!=='before play')clock.dispatchEvent(new Event('error'));
    assert.ok(a.paused&&b.paused&&c.paused&&!s._running&&!s._raf);
    assert.ok(!live.paused);
    assert.equal(s._pendingStarts.length,0);
    assert.equal(c.currentTime,0);
    delete clock.error;
    clock.ended=false;
    s.play(); s._flushStarts(true);
    assert.ok(s._running&&!clock.paused&&!c.paused);
    s.pause();
  });
}

test('failed follower stays isolated through seek, loop and retry; stale errors ignored',()=>{
  const a=new Clip(30),b=new Clip(20),c=new Clip(10),live=new Clip(Infinity);
  live._isLive=true;
  const clips=[a,b,c,live];
  const ctrl=()=>({classList:{add(){},remove(){},toggle(){}},addEventListener(){}});
  const s=new VideoSync({groupsWithState:()=>clips.map((image,i)=>[i,{image}])},ctrl,String);
  s.refresh();s.play();
  b.playbackRate=1.02;s._trim.set(b,1);
  b.error={code:3};b.dispatchEvent(new Event('error'));
  assert.equal(b.playbackRate,1);assert.ok(b.paused);
  a.dispatchEvent(new Event('error'));
  live.error={code:3};live.dispatchEvent(new Event('error'));
  assert.ok(!a.paused&&!c.paused&&!live.paused&&s._running);
  s.seek(2);assert.equal(b.currentTime,0);assert.equal(c.currentTime,2);
  a.ended=a.paused=true;a.dispatchEvent(new Event('ended'));
  assert.ok(b.paused&&!c.paused&&!a.paused);
  delete b.error; s.play();assert.ok(!b.paused);
  clips.shift();a.pause();s.refresh();a.error={code:3};a.dispatchEvent(new Event('error'));
  assert.ok(!b.paused&&!c.paused&&s._running);
  s.pause();
});

test('a pending follower cannot start after clock failure while the error event is queued',()=>{
  const a=new Clip(30), b=new Clip(15);
  a.webkitAudioDecodedByteCount=100;
  b.webkitAudioDecodedByteCount=0;b.muted=true;
  const ctrl=()=>({classList:{add(){},remove(){},toggle(){}},addEventListener(){}});
  const s=new VideoSync({groupsWithState:()=>[[0,{image:a}],[1,{image:b}]]},ctrl,String);
  s.refresh();s.play();
  assert.ok(!a.paused&&b.paused&&s._pendingStarts.length===1);
  a.error={code:3};
  s._flushStarts(true);
  assert.ok(a.paused&&b.paused&&!s._running&&!s._raf);
});

function clocks() {
  const a=new Clip(9), b=new Clip(6), c=new Clip(3), live=new Clip(Infinity);
  live._isLive=true;
  const clips=[c,a,b,live];
  const control=()=>({classList:{add(){},remove(){},toggle(){}},addEventListener(){}});
  const s=new VideoSync({groupsWithState:()=>clips.map((image,i)=>[i,{image}])},control,String);
  s.refresh();s.play();
  return {s,a,b,c,live,clips};
}

for (const op of ['event','tick','seek','refresh','reorder','late','loop','hide']) {
  test('lost duration before fatal error without waiting: '+op,()=>{
    const {s,a,b,c,live,clips}=clocks();
    a.duration=NaN;
    if(op==='late')s._tick();
    a.error={code:3};
    if(op==='tick')s._tick();
    else if(op==='seek')s.seek(2);
    else if(op==='refresh')s.refresh();
    else if(op==='reorder'){clips.reverse();s.refresh()}
    else if(op==='loop'){b.paused=b.ended=true;b.dispatchEvent(new Event('ended'))}
    else if(op==='hide')s.visibilityChanged(true);
    else a.dispatchEvent(new Event('error'));
    assert.ok(a.paused&&b.paused&&c.paused&&!s._running&&!s._raf);
    assert.equal(c.currentTime,0);
    assert.ok(!live.paused);
    s.play();
    assert.ok(a.paused&&!b.paused&&!c.paused&&!live.paused);
    assert.equal(s._master(),b);
    s.pause();
  });
}

test('detached clock cannot interrupt its replacement after losing duration',()=>{
  const {s,a,b,c,clips}=clocks();
  a.duration=NaN;a.error={code:3};
  clips.splice(clips.indexOf(a),1);
  s.refresh();
  a.dispatchEvent(new Event('error'));
  s._tick();
  assert.ok(!b.paused&&!c.paused&&s._running);
  s.pause();
});

test('new longer source becomes clock when its metadata arrives',()=>{
  const {s,a,b,c}=clocks();
  b.duration=12;
  s._tick();
  a.duration=NaN;a.error={code:3};a.dispatchEvent(new Event('error'));
  assert.ok(a.paused&&!b.paused&&!c.paused&&s._running);
  b.duration=0;b.error={code:3};b.dispatchEvent(new Event('error'));
  assert.ok(b.paused&&c.paused&&!s._running);
});

test('native play establishes the clock before the first animation frame',()=>{
  const {s,a,b,c,live}=clocks();
  s.pause();
  for (const clip of [a,b,c,live]) {
    clip.play();
    clip.dispatchEvent(new Event('play'));
  }
  a.duration=NaN;
  a.error={code:3};
  a.dispatchEvent(new Event('error'));
  assert.ok(a.paused&&b.paused&&c.paused&&!s._running&&!s._raf);
  assert.ok(!live.paused);
  s.pause();
});

for (const mode of ['lost', 'pending', 'abort', 'retry', 'follower', 'detached', 'promoted']) {
  test('play rejection after duration loss: '+mode,async()=>{
    const {s,a,b,c,live,clips}=clocks();
    s.pause();
    const target=mode==='follower'?b:a;
    let rejectStart;
    target.play=()=>new Promise((_,reject)=>{rejectStart=reject});
    if(mode==='pending'){
      a.webkitAudioDecodedByteCount=100;
      b.webkitAudioDecodedByteCount=0;
      b.muted=true;
    }
    s.play();
    if(mode==='pending')assert.equal(s._pendingStarts.length,1);
    delete target.play;
    if(mode==='promoted'){b.duration=12;s._tick()}
    target.duration=mode==='pending'?Infinity:NaN;
    if(mode==='detached'){clips.splice(clips.indexOf(a),1);s.refresh()}
    if(mode==='retry')s.play();
    rejectStart({name:mode==='abort'?'AbortError':'NotSupportedError'});
    await Promise.resolve();
    assert.ok(!live.paused);
    if(mode==='lost'||mode==='pending'){
      assert.ok(!s._running&&!s._raf&&b.paused&&c.paused);
      assert.equal(s._pendingStarts.length,0);
      a.duration=9;
      s.play();
      s._flushStarts(true);
      assert.ok(!a.paused&&!b.paused&&!c.paused);
    }else{
      assert.ok(s._running&&!c.paused);
    }
    s.pause();
  });
}
