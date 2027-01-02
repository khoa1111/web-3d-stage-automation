import test from 'node:test';
import assert from 'node:assert/strict';
import {VideoSync,followerAction} from '../src/videoSync.mjs';
class Clip extends EventTarget{
  constructor(duration){super();Object.assign(this,{duration,currentTime:0,readyState:4,paused:true});}
  play(){this.paused=false;this.ended=false;return Promise.resolve();}
  pause(){this.paused=true;}
}
globalThis.HTMLVideoElement=Clip;
globalThis.requestAnimationFrame=()=>1;
globalThis.cancelAnimationFrame=()=>{};
function setup(){
 const a=new Clip(6),b=new Clip(3),live=new Clip(Infinity);
 live._isLive=true;
 const ctrls=()=>({classList:{toggle(){},add(){},remove(){}},addEventListener(){}});
 const s=new VideoSync({groupsWithState:()=>[b,a,live,a].map((image,i)=>[i,{image}])},ctrls,String);
 s.refresh();return {s,a,b,live};
}
test('deduplicates and selects longest clock',()=>{const {s,a}=setup();assert.equal(s.videos.length,3);assert.equal(s._master(),a);});
test('playing backward seek resumes shorter clip',()=>{const {s,b}=setup();s.play();s.seek(4);assert.ok(b.paused);s.seek(1);assert.equal(b.currentTime,1);assert.ok(!b.paused);});
test('paused seek preserves pause',()=>{const {s,b}=setup();s.seek(5);s.seek(1);assert.ok(b.paused);});
test('no live seeks',()=>{const {s,live}=setup();s.play();s.seek(4);s._tick();assert.equal(live.currentTime,0);});
test('holds last frame after clock passes clip',()=>{const {s,a,b}=setup();s.play();a.currentTime=4;s._tick();assert.ok(b.paused);assert.equal(b.currentTime,2.99);});
test('master ended event restarts all finite clips',()=>{const {s,a,b}=setup();s.play();s.seek(5);a.ended=a.paused=true;a.currentTime=6;a.dispatchEvent(new Event('ended'));assert.equal(a.currentTime,0);assert.equal(b.currentTime,0);assert.ok(!a.paused&&!b.paused);});
test('paused end does not loop',()=>{const {s,a}=setup();s.play();s.pause();s.seek(6);a.ended=true;a.dispatchEvent(new Event('ended'));assert.ok(a.paused);});
test('drift correction throttled',()=>{const {s,a,b}=setup();s.play();a.currentTime=1;s._tick();assert.equal(b.currentTime,1);a.currentTime=2;s._tick();assert.equal(b.currentTime,1);});
test('seeking, invalid clocks and ordinary jitter ignored',()=>{for(const args of [[1,3,0,false,true],[NaN,3,0],[0,Infinity,0],[1,3,.95,false,false]])assert.equal(followerAction(...args),'none');});
test('shorter clip ending cannot restart master',()=>{const {s,a,b}=setup();s.play();a.currentTime=3;b.ended=b.paused=true;b.dispatchEvent(new Event('ended'));assert.equal(a.currentTime,3);});

test('denied clock stops only finite followers and allows retry',async()=>{
 const {s,a,b,live}=setup();
 a.play=()=>Promise.reject({name:'NotAllowedError'});
 s.play();await Promise.resolve();
 assert.ok(b.paused && !live.paused && !s._running && !s._raf);
 delete a.play;s.play();assert.ok(!a.paused && !b.paused);
});
test('old rejection cannot stop a new playback session',async()=>{
 const {s,a,b}=setup();let reject;
 a.play=()=>new Promise((_,fail)=>{reject=fail});
 s.play();s.pause();delete a.play;s.play();
 reject({name:'NotAllowedError'});await Promise.resolve();
 assert.ok(s._running && !b.paused && !s._blocked.has(a));
});
test('follower refusal leaves master playing',async()=>{
 const {s,a,b}=setup();b.play=()=>Promise.reject({name:'NotAllowedError'});
 s.play();await Promise.resolve();assert.ok(s._running && !a.paused && s._blocked.has(b));
});
test('aborted start does not block playback',async()=>{
 const {s,a}=setup();a.play=()=>Promise.reject({name:'AbortError'});
 s.play();await Promise.resolve();assert.ok(!s._blocked.has(a));
});

for(const drift of [-.09,.08,.04,.01]){
 test('pause checkpoint drift '+drift,()=>{
  const {s,a,b,live}=setup();s.play();a.currentTime=1;b.currentTime=1+drift;
  s.pause();
  assert.equal(a.currentTime,1);
  assert.equal(b.currentTime,Math.abs(drift)>.04?1:1+drift);
  assert.equal(live.currentTime,0);
  assert.ok(a.paused&&b.paused&&live.paused&&!s._raf&&!s._running);
 });
}
test('pause holds past-end and ignores unavailable followers',()=>{
 const {s,a,b}=setup();s.play();a.currentTime=5;b.currentTime=1;s.pause();
 assert.equal(b.currentTime,2.99);
 b.error={code:3};a.currentTime=1;s.pause();assert.equal(b.currentTime,2.99);
 delete b.error;b.duration=NaN;s.pause();assert.equal(b.currentTime,2.99);
});
test('seek refusal cannot prevent transport cleanup',()=>{
 const {s,a,b}=setup();s.play();a.currentTime=1;
 Object.defineProperty(b,'currentTime',{get:()=>0,set:()=>{throw Error('detached')}});
 s.pause();assert.ok(!s._running&&!s._raf&&a.paused&&b.paused);
});
test('pause reaches last frame from the penultimate frame',()=>{
 const {s,a,b}=setup();s.play();a.currentTime=4;b.currentTime=2.955;
 s.pause();assert.equal(b.currentTime,2.99);
 b.currentTime=3;s.pause();assert.equal(b.currentTime,3);
});

function instrumentControls() {
  const nodes = {};
  const writes = {text:0, value:0, toggle:0};
  const controls = id => {
    let value = '', text = '';
    return nodes[id] = {
      classList: {
        add() {}, remove() {},
        toggle(name, hidden) { this[name] = hidden; writes.toggle++; }
      },
      addEventListener() {},
      set textContent(v) { text = v; writes.text++; },
      get textContent() { return text; },
      set value(v) { value = String(v); writes.value++; },
      get value() { return value; }
    };
  };
  const videos = [new Clip(100)];
  const s = new VideoSync({groupsWithState:()=>videos.map((image,i)=>[i,{image}])},
    controls, t=>String(Math.floor(t)));
  s.refresh();
  return {s, videos, nodes, writes};
}

test('steady playback writes only changed transport fields', () => {
  const {s, videos:[a], nodes, writes} = instrumentControls();
  s.play();
  s._tick();
  assert.equal(nodes['#vid-play'].textContent,'⏸');
  const before = {...writes};
  for (let frame=1; frame<=600; frame++) {
    a.currentTime = frame / 60;
    s._tick();
  }
  assert.equal(nodes['#vid-time'].textContent,'10 / 100');
  assert.equal(nodes['#vid-seek'].value,'100');
  assert.equal(writes.text-before.text,10);
  assert.equal(writes.value-before.value,100);
  assert.equal(writes.toggle-before.toggle,0);
  s.pause();
  assert.equal(nodes['#vid-play'].textContent,'▶');
  nodes['#vid-seek'].value = '500';
  s.refresh();
  assert.equal(nodes['#vid-seek'].value,'100');
});

test('transport tracks finite, mixed, live and unknown-duration groups', () => {
  const {s, videos, nodes} = instrumentControls();
  const check = (timeline, live) => {
    assert.equal(nodes['#vid-time'].classList.hidden,!timeline);
    assert.equal(nodes['#vid-seek'].classList.hidden,!timeline);
    assert.equal(nodes['#vid-live'].classList.hidden,!live);
  };
  check(true,false);
  const stream = new Clip(Infinity);
  stream._isLive = true;
  videos.push(stream);
  s.refresh(); check(true,true);
  videos.shift();
  s.refresh(); check(false,true);
  videos[0] = new Clip(NaN);
  s.refresh(); check(true,false);
  assert.equal(nodes['#vid-time'].textContent,'0 / 0');
  assert.equal(nodes['#vid-seek'].value,'0');
  videos[0].duration = 5;
  s.seek(2);
  assert.equal(nodes['#vid-time'].textContent,'2 / 5');
  assert.equal(nodes['#vid-seek'].value,'400');
});
test('timeline can address the last frame and review points within 5ms',()=>{
 const {s,a}=setup();
 for(const duration of [90.325,300,3600]){
   a.duration=duration;
   for(const t of [0,10,35,60,duration-.04,duration]){
     a.currentTime=t;s._renderControls();
     const {value,step}=s._dom.seek;
     assert.ok(Number(step)*duration/1000<=.010001);
     assert.ok(Math.abs(Number(value)/1000*duration-t)<=.005001);
   }
 }
});

test('return restores suspended clock and immediately corrects drift',()=>{
  const {s,a,b,live}=setup();
  s.play(); a.currentTime=1; s._tick();
  s.visibilityChanged(true); a.pause(); live.pause(); a.currentTime=2;
  s.visibilityChanged(false); s._tick();
  assert.equal(a.paused,false); assert.equal(b.currentTime,2); assert.ok(live.paused);
});
test('explicit pause while hidden survives return',()=>{
  const {s,a,b}=setup();
  s.play(); s.visibilityChanged(true); s.pause(); s.visibilityChanged(false);
  assert.ok(a.paused && b.paused);
});
for(const offset of [-.054,.054])test('persistent drift trims then restores '+offset,()=>{
 const {s,a,b}=setup();
 b.muted=true; s.play(); a.currentTime=1;b.currentTime=1+offset;
 a.playbackRate=b.playbackRate=1;
 s._fineSync(b,a,'none',0);assert.equal(b.playbackRate,1);
 s._fineSync(b,a,'none',351);assert.equal(b.playbackRate,offset>0?.975:1.025);
 b.currentTime=1.005;s._fineSync(b,a,'none',500);assert.equal(b.playbackRate,1);
 b.currentTime=1+offset;s._fineSync(b,a,'none',600);s._fineSync(b,a,'none',1000);
 s.pause();assert.equal(b.playbackRate,1);
});
for (const operation of ['start','pause','seek','unmute','refresh','repeat','hide','mixed benchmark','unknown','unmuted','both audio','both silent']) {
  test('mixed audio startup ' + operation, t => {
    const {s,a,b}=setup();
    s.editor=new EventTarget();
    s.editor.groupsWithState=()=>[[0,{image:a}],[1,{image:b}]];
    const x=new VideoSync(s.editor,()=>({classList:{toggle(){},add(){},remove(){}},addEventListener(){}}),String);
    x.refresh();
    t.mock.timers.enable({apis:['setTimeout']});
    a.muted=operation!=='unmuted'; b.muted=true;
    a.webkitAudioDecodedByteCount=operation==='both audio'?100:0;
    b.webkitAudioDecodedByteCount=operation==='both silent'?0:123;
    if(operation==='unknown')delete b.webkitAudioDecodedByteCount;
    x.benchmarkActive=operation==='mixed benchmark';
    x.play();
    assert.equal(b.paused,false);
    if(['mixed benchmark','unknown','unmuted','both audio','both silent'].includes(operation)){
      assert.equal(a.paused,false);
      x.pause();return;
    }
    assert.equal(a.paused,true);
    t.mock.timers.tick(10);
    if(operation==='pause')x.pause();
    if(operation==='seek')x.seek(1);
    if(operation==='unmute')s.editor.dispatchEvent(new CustomEvent('before-video-unmute',{detail:a}));
    if(operation==='refresh'){s.editor.groupsWithState=()=>[[1,{image:b}]];x.refresh();}
    if(operation==='repeat')x.play();
    if(operation==='hide')x.visibilityChanged(true);
    if(operation==='start')assert.equal(a.paused,true);
    if(['seek','unmute','hide'].includes(operation))assert.equal(a.paused,false);
    t.mock.timers.tick(25);
    assert.equal(a.paused,['pause','refresh'].includes(operation));
    if(operation==='seek')assert.equal(a.currentTime,1);
    x.pause();
  });
}

test('a paused shorter mapLED 45ms from its end must reach the last 25fps frame',()=>{
  const {s,a,b}=setup();
  s.play();a.currentTime=4;b.pause();b.currentTime=2.955;
  s._tick();
  assert.equal(b.currentTime,2.99);
  assert.equal(followerAction(4,3,b.currentTime,true,false),'none');
  assert.equal(followerAction(4,3,3,true,false),'none');
});

test('a new short mapLED added beyond its duration holds immediately on play',()=>{
  const {s,videos}=instrumentControls();
  s.play();s.seek(10);
  const b=new Clip(3);
  videos.push(b);s.refresh();s.play();
  assert.ok(b.paused);
  assert.equal(b.currentTime,2.99);
  assert.equal(s.currentTime(),10);
  s.seek(1);assert.ok(!b.paused);assert.equal(b.currentTime,1);
});

test('repeat play and ticks do not reseek a held mapLED or change audio',()=>{
  const {s,a,b,live}=setup();let writes=0, time=0;
  Object.assign(b,{volume:.35,muted:false});
  Object.defineProperty(b,'currentTime',{get:()=>time,set:t=>{time=t;writes++}});
  a.currentTime=4;
  for(let i=0;i<100;i++){s.play();s._tick();}
  assert.equal(writes,1);assert.equal(time,2.99);
  assert.equal(b.volume,.35);assert.equal(b.muted,false);
  assert.equal(live.currentTime,0);
  time=3;s.play();s._tick();assert.equal(writes,1);
});

test('hold on play avoids invalid writes and tolerates unavailable media',()=>{
  const {s,a,b}=setup();a.currentTime=4;
  let attempts=0;
  Object.defineProperty(b,'currentTime',{get:()=>0,set:()=>{attempts++;throw Error('detached')}});
  b.seeking=true;s.play();b.seeking=false;
  b.error={code:3};s.play();delete b.error;
  b.duration=0;s.play();assert.equal(attempts,0);
  b.duration=3;s.play();assert.equal(attempts,1);
  assert.ok(!a.paused);
});

test('detached follower cannot break the master tick loop',()=>{
  const {s,a,b}=setup();s.play();a.currentTime=4;
  let attempts=0;
  Object.defineProperty(b,'currentTime',{get:()=>0,set:()=>{attempts++;throw Error('detached')}});
  s._tick();s._tick();
  assert.equal(attempts,1);assert.ok(s._raf && !a.paused);
});

for (const operation of ['scrub', 'loop']) {
  test(operation+' clears speed correction, drift history and stale seek cooldown',()=>{
    const {s,a,b}=setup();
    s.play();
    a.playbackRate=b.playbackRate=1;
    a.currentTime=2;
    b.currentTime=1.95;
    b.muted=true;
    s._fineSync(b,a,'none',0);
    s._fineSync(b,a,'none',351);
    assert.equal(b.playbackRate,1.025);
    s._nextAlign.set(b,Infinity);
    if(operation==='scrub')s.seek(1);
    else {
      a.ended=a.paused=true;
      a.currentTime=a.duration;
      a.dispatchEvent(new Event('ended'));
    }
    assert.equal(b.playbackRate,1);
    assert.equal(s._trim.size,0);
    a.currentTime=b.currentTime+.055;
    s._fineSync(b,a,'none',800);
    assert.equal(b.playbackRate,1);
    a.currentTime+=.2;
    s._tick();
    assert.equal(b.currentTime,a.currentTime);
    s.pause();
  });
}

for(const delayed of ['master','follower']){
  for(const target of [1,4]){
    test('scrub to '+target+' during delayed '+delayed+' starts only eligible clips at the target',t=>{
      t.mock.timers.enable({apis:['setTimeout']});
      const {s,a,b}=setup();
      const [wait,immediate]=delayed==='master'?[a,b]:[b,a];
      wait.muted=immediate.muted=true;
      wait.webkitAudioDecodedByteCount=0;
      immediate.webkitAudioDecodedByteCount=9;
      const starts=[];
      wait.play=function(){starts.push(this.currentTime);return Clip.prototype.play.call(this)};
      s.play();
      assert.ok(wait.paused);
      s.seek(target);
      t.mock.timers.tick(50);
      assert.deepEqual(starts,target>=wait.duration?[]:[target]);
      assert.equal(a.currentTime,target);
      assert.equal(b.paused,target>=b.duration);
      assert.equal(b.currentTime,target>=b.duration?2.99:target);
      assert.ok(!a.paused && s._raf);
      s.pause();
    });
  }
}

test('a failed clock scrub cancels the deferred start before any follower plays',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {s,a,b,live}=setup();
  a.muted=b.muted=true;
  a.webkitAudioDecodedByteCount=10;
  b.webkitAudioDecodedByteCount=0;
  const start=t.mock.method(b,'play');
  s.play();
  Object.defineProperty(a,'currentTime',{get:()=>0,set:()=>{throw Error('removed')}});
  s.seek(2);
  t.mock.timers.tick(50);
  assert.equal(start.mock.callCount(),0);
  assert.ok(a.paused&&b.paused&&!s._running&&!s._raf&&!live.paused);
  s.pause();
});

// Synthetic decoded frames. The video clock resumes at the requested point
// after a delay, while the reference clock keeps moving.
function slowDecoder(t, muted) {
  const {s,a,b,live}=setup();
  a.duration=30; b.duration=20;
  a.playbackRate=b.playbackRate=1;
  b.muted=muted; b.volume=.4;
  let ms=0;
  t.mock.method(performance,'now',()=>ms);
  s.play();
  const targets=[];
  let time=0;
  Object.defineProperty(b,'currentTime',{
    get:()=>time,
    set(value){targets.push(value);time=value;b.seeking=true}
  });
  function tick(at,lag) {
    ms=at;
    a.currentTime=1+at/1000;
    time=a.currentTime-lag;
    s._tick();
    return targets.at(-1)-a.currentTime;
  }
  function decoded(delay,offset=0) {
    ms+=delay;
    a.currentTime=1+ms/1000;
    time+=offset;
    b.seeking=false;
    b.dispatchEvent(new Event('seeked'));
  }
  return {s,a,b,live,targets,tick,decoded};
}

for(const muted of [true,false])for(const [first,second,expected] of [
  [160,160,.04],[140,160,.04],[150,150,.04],[130,160,0],[161,161,0],
  [150,180,0],[150,100,0],[350,350,0]
]){
  test('slow seek correction '+[muted,first,second],t=>{
    const {s,b,live,targets,tick,decoded}=slowDecoder(t,muted);
    assert.equal(tick(0,.18),0);
    decoded(first);
    assert.equal(tick(500,first/1000),0);
    decoded(second);
    assert.equal(tick(1000,Math.max(.14,second/1000)),0);
    decoded(second);
    const lead=tick(1500,Math.max(.14,second/1000));
    assert.ok(Math.abs(lead-(muted?expected:0))<1e-6);
    assert.equal(targets.length,4);
    assert.equal(b.playbackRate,1);
    assert.equal(b.muted,muted);
    assert.equal(b.volume,.4);
    assert.equal(live.currentTime,0);
    decoded(40);
    assert.equal(tick(2000,.16),0);
    s.pause();
  });
}

for(const mode of ['scrub','hidden','pause','reload','end','stale','no event','catch up','ahead','jump','wrong rate','benchmark','already synced','master stalled','failed','unmute','late','low data','muted then audible']){
  test('discard obsolete seek estimates on '+mode,t=>{
    const {s,a,b,targets,tick,decoded}=slowDecoder(t,true);
    tick(0,.16);decoded(160);
    tick(500,.16);decoded(160);
    tick(1000,.16);
    if(mode==='master stalled')a.paused=true;
    if(mode==='muted then audible')b.muted=false;
    if(mode==='no event')b.seeking=false;
    else decoded(160,mode==='catch up'?.16:0);
    a.paused=false; b.muted=true;
    if(mode==='scrub'){s.seek(1);b.seeking=false;}
    if(mode==='hidden'){s.visibilityChanged(true);s.visibilityChanged(false);}
    if(mode==='pause'){s.pause();b.seeking=false;s.play();b.seeking=false;}
    if(mode==='reload'){s.editor.groupsWithState=()=>[[0,{image:a}],[1,{image:b}]];s.refresh();}
    if(mode==='end')b.duration=2.6;
    if(mode==='unmute')b.muted=false;
    if(mode==='late')b.duration=7.4;
    if(mode==='low data')b.readyState=2;
    if(mode==='wrong rate')b.playbackRate=.9;
    if(mode==='benchmark')s.benchmarkActive=true;
    if(mode==='already synced')tick(1300,.005);
    if(mode==='failed'){b.error={code:3};tick(1300,.16);delete b.error;}
    const count=targets.length;
    const offset=tick(mode==='stale'?2300:1500,mode==='ahead'?-.16:mode==='jump'?.5:.16);
    assert.equal(targets.length,count+1);
    assert.equal(offset,0);
    s.pause();
  });
}

test('a muted decoder with 160ms seek latency converges without a seek loop',t=>{
  const {s,a,b,targets,tick,decoded}=slowDecoder(t,true);
  for(let at=0;at<2000;at+=500){
    tick(at,.16);
    decoded(160);
  }
  const initialLag=a.currentTime-b.currentTime;
  assert.ok(Math.abs(initialLag-.12)<1e-6);
  let lag=initialLag;
  for(let at=1660;at<=7000;at+=20) {
    lag-=(b.playbackRate-1)*.02;
    tick(at,lag);
    if(at>=6000)assert.ok(Math.abs(a.currentTime-b.currentTime)<.04);
  }
  assert.equal(targets.length,4);
  assert.equal(b.playbackRate,1);
  s.pause();
});

function buffer(master) {
  master.readyState=2;
  master.dispatchEvent(new Event('waiting'));
}

for(const op of ['play','tick','pause','seek','past end','hidden','failure','replaced','repeat']) {
  test('master buffering during '+op,()=>{
    const {s,a,b,live}=setup();
    b.muted=false; b.volume=.32;
    s.play();s.seek(1);
    buffer(a);
    assert.ok(b.paused&&!a.paused&&!live.paused);
    assert.ok(s._running&&s._raf);
    if(op==='repeat')s.play();
    if(op==='hidden'){s.visibilityChanged(true);s.visibilityChanged(false)}
    if(op==='seek')s.seek(1.5);
    if(op==='past end')s.seek(4);
    for(let i=0;i<10;i++)s._tick();
    assert.ok(b.paused&&!live.paused);
    if(op==='pause')s.pause();
    if(op==='failure'){a.error={code:3};a.dispatchEvent(new Event('error'))}
    if(op==='replaced'){
      s.editor.groupsWithState=()=>[[0,{image:b}],[1,{image:live}]];
      s.refresh();s.play();
      buffer(a);
      assert.ok(!b.paused);
    }
    a.readyState=4;
    if(op==='tick')s._tick();
    else a.dispatchEvent(new Event('playing'));
    if(['pause','failure'].includes(op))assert.ok(a.paused&&b.paused&&!s._running);
    else if(op==='past end'){assert.ok(b.paused);assert.equal(b.currentTime,2.99)}
    else {assert.ok(!b.paused);if(op!=='replaced')assert.equal(b.currentTime,a.currentTime)}
    assert.equal(live.paused,op==='pause');
    assert.equal(live.currentTime,0);
    assert.ok(!b.muted&&b.volume===.32);
    s.pause();
  });
}

test('follower, live and stale waiting events cannot freeze playback',()=>{
  const {s,a,b,live}=setup();s.play();
  buffer(b);buffer(live);a.dispatchEvent(new Event('waiting'));
  assert.ok(!a.paused&&!b.paused&&!live.paused);
  s.pause();
});

test('buffering cancels staggered silent start until clock recovers',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {s,a,b}=setup();
  a.webkitAudioDecodedByteCount=50;
  b.webkitAudioDecodedByteCount=0;b.muted=true;
  s.play();buffer(a);
  t.mock.timers.tick(25);
  assert.ok(!a.paused&&b.paused);
  a.readyState=3;a.dispatchEvent(new Event('playing'));
  assert.ok(!b.paused);s.pause();
});

test('buffering restores trim and avoids repeated correction seeks',()=>{
  const {s,a,b}=setup();
  s.play();s.seek(1);b.playbackRate=1.025;s._trim.set(b,1);
  let time=1,writes=0;
  Object.defineProperty(b,'currentTime',{get:()=>time,set:v=>{time=v;writes++}});
  buffer(a);buffer(a);
  for(let i=0;i<100;i++)s._tick();
  assert.equal(b.playbackRate,1);assert.equal(writes,0);
  a.readyState=4;a.dispatchEvent(new Event('playing'));
  assert.ok(!b.paused);assert.equal(writes,0);
  s.pause();
});

test('a failed buffering clock stops followers even after losing duration',()=>{
  const {s,a,b,live}=setup();
  s.play();buffer(a);
  a.duration=NaN;a.error={code:3};a.dispatchEvent(new Event('error'));
  assert.ok(a.paused&&b.paused&&!live.paused&&!s._running&&!s._raf);
  s.play();
  assert.ok(!b.paused&&s._running);
  s.pause();
});

test('late metadata can promote a different clock on explicit replay',()=>{
  const {s,a,b}=setup();
  s.play();buffer(a);s.pause();
  b.duration=10;
  s.play();
  assert.equal(s._master(),b);
  assert.ok(!b.paused);
  s.pause();
});

function mutedLoops(t,clock,trial=true){
  let now=0;
  clock??=()=>now;
  t.mock.method(performance,'now',clock);
  const {s,a,b,live}=setup();
  if(trial)s.loopTrial={eligible:0,shortened:0};
  t.mock.timers.enable({apis:['setTimeout']});
  Object.assign(a,{muted:true,webkitAudioDecodedByteCount:0,playbackRate:1});
  Object.assign(b,{muted:true,webkitAudioDecodedByteCount:10,playbackRate:1});
  function loop(){
    a.currentTime=6;a.paused=a.ended=true;
    b.currentTime=3;b.paused=b.ended=true;
    a.dispatchEvent(new Event('ended'));
    assert.ok(!b.paused&&!live.paused);
  }
  function delay(advance=true){
    let ms=0;
    while(a.paused&&ms<30){
      now++;ms++;
      if(advance&&!b.paused)b.currentTime=ms/1000;
      t.mock.timers.tick(1);
    }
    return ms;
  }
  function sample(deltas){
    for(const [i,delta] of deltas.entries()){
      a.currentTime=.11+i*.06;
      b.currentTime=a.currentTime-delta/1000;
      s._tick();
    }
  }
  s.play();
  assert.equal(delay(),22);
  loop();
  assert.equal(delay(),22);
  return {s,a,b,live,loop,delay,sample};
}

for(const [name,offsets,expected] of [
  ['no decoder lead',[-22,-22,-22],4],
  ['small lead',[-12,-12,-12],10],
  ['worst sample',[-11,-10,-9],13],
  ['edge of spread',[-12,-4,-12],18],
  ['high lead',[15,15,15],22],
  ['unstable',[-10,-19,-10],22],
  ['incomplete',[0,0],22],
  ['large lag',[-41,-41,-41],22]
])test('automatic muted pair loop '+name,t=>{
  const {s,a,b,loop,delay,sample}=mutedLoops(t);
  sample(offsets);
  loop();
  assert.equal(a.currentTime,0);assert.equal(b.currentTime,0);
  assert.equal(delay(),expected);
  assert.equal(s.loopTrial.shortened,expected<22?1:0);
  assert.equal(a.playbackRate,1);assert.equal(b.playbackRate,1);
  s.pause();
});

for(const action of ['unmute master','unmute follower','seek','pause','tab','waiting','speed','seeking','not ready'])
test('automatic timing discarded after '+action,t=>{
  const {s,a,b,loop,delay,sample}=mutedLoops(t);
  if(action==='seeking')b.seeking=true;
  if(action==='not ready')b.readyState=2;
  if(action==='speed')b.playbackRate=.75;
  sample([-22,-22,-22]);
  b.seeking=false;b.readyState=4;b.playbackRate=1;
  if(action==='unmute master')a.muted=false;
  if(action==='unmute follower')b.muted=false;
  if(action==='seek')s.seek(2);
  if(action==='pause'){s.pause();s.play();}
  if(action==='tab'){s.visibilityChanged(true);s.visibilityChanged(false);}
  if(action==='waiting'){
    a.readyState=2;a.dispatchEvent(new Event('waiting'));
    a.readyState=4;a.dispatchEvent(new Event('playing'));
  }
  loop();
  assert.equal(delay(),action==='unmute master'?0:22);
  s.pause();
});

test('muted replays learn relative offsets, then restore lead for inconsistent samples',t=>{
  const {s,sample,loop,delay}=mutedLoops(t);
  for(const [offsets,expected] of [
    [[-18,-18,-18],4],[[0,0,0],4],[[7,7,7],11],
    [[-13,-13,-13],4],[[0,0,0],4],[[1,13,1],22]
  ]){
    sample(offsets);
    loop();
    assert.equal(delay(),expected);
  }
  s.pause();
});

test('a late start timer cannot teach the next rewind to fire early',t=>{
  let now=0;
  const {s,sample,loop,delay}=mutedLoops(t,()=>now);
  loop();
  now+=40;
  assert.equal(delay(),22);
  sample([-18,-18,-18]);
  loop();
  assert.equal(delay(),22);
  s.pause();
});

test('small timer overrun is included when estimating decoder lead',t=>{
  let now=0;
  const {s,sample,loop,delay}=mutedLoops(t,()=>now);
  loop();
  now+=23;
  assert.equal(delay(),22);
  sample([-3,-3,-3]);
  loop();
  assert.equal(delay(),20);
  s.pause();
});

test('ordinary playback keeps the fixed lead on every muted loop',t=>{
  const {s,sample,loop,delay}=mutedLoops(t,()=>0,false);
  for(let i=0;i<6;i++){
    sample([-22,-22,-22]);
    loop();
    assert.equal(delay(),22);
    assert.equal(s._loopTiming,null);
  }
  s.pause();
});

for(const change of [
  {currentTime:0},{currentTime:NaN},{currentTime:.041},{readyState:2},
  {seeking:true},{ended:true},{paused:true},{error:{}},{muted:false},{playbackRate:.9}
])test('retain the full lead when the follower changes at rewind '+JSON.stringify(change),t=>{
  const {s,b,loop,delay,sample}=mutedLoops(t);
  sample([-22,-22,-22]);
  loop();
  Object.assign(b,{currentTime:.003},change);
  assert.equal(delay(false),22);
  assert.equal(s.loopTrial.shortened,0);
  assert.equal(s._loopTiming?.delay,22);
  s.pause();
});

test('slow rewind keeps the fallback and a recovered follower can qualify again',t=>{
  const {s,sample,loop,delay}=mutedLoops(t);
  for(const [advance,expected] of [[false,22],[true,4]]){
    sample([-22,-22,-22]);
    loop();
    assert.equal(delay(advance),expected);
  }
  assert.equal(s.loopTrial.shortened,1);
  s.pause();
});

test('cancel a pending probe and fallback before starting another pair playback',t=>{
  const {s,a,b,sample,loop}=mutedLoops(t);
  sample([-22,-22,-22]);
  loop();
  t.mock.timers.tick(2);
  s.pause();
  s.play();
  b.currentTime=.003;
  t.mock.timers.tick(21);
  assert.ok(a.paused);
  t.mock.timers.tick(1);
  assert.ok(!a.paused);
  assert.equal(s.loopTrial.shortened,0);
  s.pause();
});

test('late probe does not count as a shortened delay',t=>{
  let now=0;
  const {s,sample,loop,delay}=mutedLoops(t,()=>now);
  sample([-22,-22,-22]);
  loop();
  now+=24;
  assert.equal(delay(),22);
  assert.equal(s.loopTrial.shortened,0);
  s.pause();
});

test('seek takes ownership of a pending rewind without restarting twice',t=>{
  const {s,a,b,sample,loop}=mutedLoops(t);
  sample([-22,-22,-22]);
  loop();
  const play=t.mock.method(a,'play');
  s.seek(1);
  t.mock.timers.tick(35);
  assert.equal(play.mock.callCount(),1);
  assert.equal(a.currentTime,1);
  assert.equal(b.currentTime,1);
  assert.equal(s.loopTrial.shortened,0);
  s.pause();
});

test('unmuting the master during the probe window cancels early release',t=>{
  const {s,a,sample,loop,delay}=mutedLoops(t);
  sample([-22,-22,-22]);
  loop();
  a.muted=false;
  assert.equal(delay(),22);
  assert.equal(s.loopTrial.shortened,0);
  s.pause();
});

for (const command of ['pause','toggle','seek','play']) {
  test('a '+command+' command supersedes pending restore playback',()=>{
    const {s}=setup();
    const unchanged=s.capturePlaybackIntent();
    s.refresh();
    s.visibilityChanged(true);
    s.visibilityChanged(false);
    s.seek(NaN);
    assert.ok(unchanged());
    if (command==='seek') s.seek(1);
    else s[command]();
    s.refresh();
    assert.equal(unchanged(),false);
    const next=s.capturePlaybackIntent();
    assert.equal(unchanged(),false);
    assert.ok(next());
    s.pause();
    assert.equal(next(),false);
  });
}

for (const action of ['pause','scrub','manual','removed','live','playing','shorter','failed']) {
  test('late clip after a review command: '+action,()=>{
    const {s,a,b,live}=setup();
    const group=[a];
    s.editor.groupsWithState=()=>group.map((image,i)=>[i,{image}]);
    s.refresh();
    if(action==='pause'){
      s.play();
      a.currentTime=4;
      s.pause();
    }else s.seek(4);
    if(action==='removed'){
      group.length=0;
      s.refresh();
      group.push(a);
    }
    if(action==='playing')s.play();
    const late=action==='live'?live:b;
    if(action!=='live'&&action!=='shorter')late.duration=9;
    if(action==='failed')a.error={code:3};
    group.push(late);
    s.refresh();
    s.alignRestored(new Set(action==='manual'?[a]:group));
    const aligned=action==='pause'||action==='scrub';
    assert.equal(late.currentTime,aligned?4:action==='shorter'?2.99:0);
    if(aligned)assert.equal(s.currentTime(),4);
    assert.ok(late.paused);
    assert.equal(a.paused,action!=='playing');
    assert.equal(a.currentTime,4);
  });
}

for (const mode of ['longer','equal','shorter','past-end','live','live-first','paused','manual','removed','refused','failed-seek','invalid-time','ended','error']) {
  test('join restored video during playback: '+mode,async()=>{
    const {s,a,b,live}=setup();
    const first=mode==='live-first'?live:a;
    const next=mode==='live'?live:b;
    if(next===b)b.duration=mode==='shorter'||mode==='past-end'?3:mode==='equal'?6:9;
    const group=[first];
    s.editor.groupsWithState=()=>group.map((image,i)=>[i,{image}]);
    s.refresh();
    s.play();
    if(first!==live)first.currentTime=mode==='past-end'?4:mode==='invalid-time'?NaN:2;
    if(mode==='paused')s.pause();
    if(mode==='ended')first.ended=first.paused=true;
    if(mode==='removed')group.length=0;
    if(mode==='error')next.error={code:3};
    if(mode==='refused')next.play=()=>Promise.reject({name:'NotAllowedError'});
    if(mode==='failed-seek')Object.defineProperty(next,'currentTime',{get(){return 0},set(){throw Error('seek')}});
    group.push(next);
    s.refresh();
    const restored=new Set(mode==='manual'?[next]:group);
    s.joinRestored(next,restored);
    await Promise.resolve();
    const joined=['longer','equal','shorter','live','live-first'].includes(mode);
    assert.equal(next.paused,!joined);
    if(joined){
      assert.equal(next.currentTime,mode==='live'||mode==='live-first'?0:2);
      assert.ok(s._running&&s._raf&&!first.paused);
      if(mode==='longer')assert.equal(s.currentTime(),2);
    }
    if(mode==='past-end')assert.equal(next.currentTime,2.99);
    if(mode==='failed-seek'||mode==='refused')assert.ok(first.paused&&!s._running);
    if(mode==='manual')assert.ok(!first.paused);
    if(mode==='paused')assert.ok(first.paused);
    s.pause();
  });
}

test('successive longer sources take over playback without rewinding or restarting existing clips',()=>{
  const {s,a,b}=setup();
  const group=[b];
  s.editor.groupsWithState=()=>group.map((image,i)=>[i,{image}]);
  s.refresh();
  s.play();
  b.currentTime=1.5;
  for (const next of [a,new Clip(9),new Clip(12)]) {
    const previous=s._master();
    const t=previous.currentTime;
    previous.play=()=>assert.fail('playing source was restarted');
    group.push(next);
    s.refresh();
    s.joinRestored(next,new Set(group));
    assert.equal(s._master(),next);
    assert.equal(s.currentTime(),t);
    assert.ok(group.every(v=>!v.paused));
    for(const v of group)v.currentTime+=.25;
  }
  s.pause();
});

for(const mode of ['metadata','seeking','both','ready','shorter','pause','failed','fallback','stale','second']){
  test('restore waits for a late clock before the browser waiting event: '+mode,()=>{
    const {s,a,b,live}=setup();
    const group=[a,b,live];
    s.editor.groupsWithState=()=>group.map((image,i)=>[i,{image}]);
    s.play();
    a.currentTime=b.currentTime=1.25;
    a.muted=false;a.volume=.45;
    const join=clip=>{
      group.push(clip);
      s.refresh();
      s.joinRestored(clip,new Set(group));
    };
    const late=new Clip(mode==='shorter'?4:9);
    late.readyState=['ready','seeking'].includes(mode)?4:1;
    late.seeking=!['ready','metadata'].includes(mode);
    join(late);
    assert.equal(late.currentTime,1.25);
    assert.ok(!late.paused&&!live.paused);
    if(mode==='ready'||mode==='shorter'){
      assert.ok(!a.paused&&!b.paused);
      s.pause();
      return;
    }
    if(mode==='stale')late.dispatchEvent(new Event('playing'));
    s._tick();
    assert.ok(a.paused&&b.paused&&!live.paused);
    assert.equal(a.currentTime,1.25);
    if(mode==='pause')s.pause();
    if(mode==='failed'){
      late.error={code:3};
      late.dispatchEvent(new Event('error'));
    }
    if(mode==='second'){
      const last=new Clip(12);
      last.readyState=1;
      join(last);
      late.readyState=4;late.seeking=false;
      late.dispatchEvent(new Event('playing'));
      s._tick();
      assert.ok(late.paused&&a.paused&&b.paused&&!last.paused);
      last.readyState=4;
      last.dispatchEvent(new Event('playing'));
    }
    late.readyState=4;late.seeking=false;
    if(mode==='fallback')s._tick();
    else late.dispatchEvent(new Event('playing'));
    const stopped=mode==='pause'||mode==='failed';
    assert.equal(a.paused,stopped);
    assert.equal(b.paused,stopped);
    assert.equal(live.paused,mode==='pause');
    assert.equal(a.volume,.45);
    assert.ok(!a.muted);
    assert.equal(a.currentTime,1.25);
    s.pause();
  });
}

test('a stale waiting event at high readiness during ordinary scrubbing leaves followers playing',()=>{
  const {s,a,b}=setup();
  s.play();
  a.seeking=true;
  a.dispatchEvent(new Event('waiting'));
  assert.ok(!a.paused&&!b.paused);
  s.pause();
});

for (const muted of [false,true]) test('tab return corrects drift above one frame once, muted='+muted,()=>{
  for (const ms of [-119,-80,-41,-40,0,40,41,80,119]) {
    const {s,a,b,live}=setup();
    b.muted=muted;
    s.play(); s.visibilityChanged(true);
    a.currentTime=1; b.currentTime=1+ms/1000;
    live.pause(); s.visibilityChanged(false); s._tick();
    assert.equal(b.currentTime,Math.abs(ms)>40?1:1+ms/1000);
    assert.equal(a.currentTime,1);
    assert.ok(live.paused && live.currentTime===0);
    b.currentTime=1.08; s._tick();
    assert.equal(b.currentTime,1.08);
    s.pause();
  }
});
for (const reason of ['master buffer','master seek','follower buffer','follower seek']) {
  test('tab return keeps the correction pending during '+reason,()=>{
    const {s,a,b}=setup();
    s.play(); s.visibilityChanged(true); a.pause();
    a.currentTime=1; b.currentTime=.93; b.muted=false;
    const clip=reason.startsWith('master')?a:b;
    if (reason.endsWith('seek')) clip.seeking=true;
    else clip.readyState=1;
    s.visibilityChanged(false); s._tick();
    assert.equal(b.currentTime,.93);
    clip.seeking=false; clip.readyState=4;
    a.currentTime=1.1; b.currentTime=1.03; s._tick();
    assert.equal(b.currentTime,1.1);
    s.pause();
  });
}
test('return handles each LED group when ready, including one still seeking',()=>{
  const {s,a,b}=setup();
  const c=new Clip(5);
  s.editor.groupsWithState=()=>[a,b,c].map((image,i)=>[i,{image}]);
  s.refresh(); s.play(); s.visibilityChanged(true);
  a.currentTime=1; b.currentTime=.925; c.currentTime=1.09; c.seeking=true;
  s.visibilityChanged(false); s._tick();
  assert.equal(b.currentTime,1); assert.equal(c.currentTime,1.09);
  b.currentTime=.94; c.seeking=false; s._tick();
  assert.equal(b.currentTime,.94); assert.equal(c.currentTime,1);
  s.pause();
});
for (const command of ['scrub','pause and play','replacement clock','automatic rewind']) {
  test('pending tab correction cannot outlive '+command,()=>{
    const {s,a,b}=setup();
    s.play(); s.visibilityChanged(true); b.seeking=true;
    s.visibilityChanged(false); s._tick(); b.seeking=false;
    let clock=a;
    if (command==='scrub') s.seek(1);
    if (command==='pause and play') {s.pause();s.play();}
    if (command==='replacement clock') {
      clock=new Clip(9); clock.play();
      s.editor.groupsWithState=()=>[clock,b].map((image,i)=>[i,{image}]);
      s.refresh();
    }
    if (command==='automatic rewind') {
      a.currentTime=6; a.ended=a.paused=true; a.dispatchEvent(new Event('ended'));
    }
    clock.currentTime=1; b.currentTime=1.08; s._tick();
    assert.equal(b.currentTime,1.08);
    s.pause();
  });
}
test('tab return resumes a metadata-only paused clip and holds an expired one',()=>{
  for (const t of [1,4]) {
    const {s,a,b}=setup();
    s.play(); s.visibilityChanged(true); a.currentTime=t; b.readyState=1;
    if (t===1) b.pause();
    s.visibilityChanged(false); s._tick();
    assert.equal(b.paused,t===4);
    assert.equal(b.currentTime,t===4?2.99:1);
    s.pause();
  }
});

test('resumes both clips at 1.75 after browser suspend on visibility restore', () => {
  const { s, a, b } = setup();
  const group = [b];
  s.editor.groupsWithState = () => group.map((image, i) => [i, { image }]);
  s.refresh();
  s.play();
  b.currentTime = 1.75;
  s.visibilityChanged(true);
  group.push(a);
  s.refresh();
  s.joinRestored(a, new Set(group));
  for (const clip of [a, b]) clip.pause();
  s.visibilityChanged(false);
  s._tick();
  assert.equal(a.currentTime, 1.75);
  assert.equal(b.currentTime, 1.75);
  assert.ok(!a.paused && !b.paused);
  s.pause();
});

for (const mode of ['longer','shorter','second','pause','scrub','removed','denied','failed seek','waiting','live','manual']) {
  test('restore after hidden clock suspension: '+mode,async()=>{
    const {s,a,b,live}=setup();
    const group=[a];
    s.editor.groupsWithState=()=>group.map((image,i)=>[i,{image}]);
    s.refresh(); s.play(); a.currentTime=1.75;
    s.visibilityChanged(true); a.pause();
    if(mode==='pause')s.pause();
    if(mode==='scrub')s.seek(2.5);
    if(mode==='removed'){ group.pop(); s.refresh(); group.push(a); }
    const next=mode==='live'?live:b;
    if(next===b&&mode!=='shorter')b.duration=9;
    if(mode==='denied')b.play=()=>Promise.reject({name:'NotAllowedError'});
    if(mode==='failed seek')Object.defineProperty(b,'currentTime',{get(){return 0},set(){throw Error('seek')}});
    if(mode==='waiting')b.readyState=1;
    function add(v){
      group.push(v);s.refresh();
      s.joinRestored(v,new Set(mode==='manual'?[v]:group));
      assert.ok(group.every(c=>c.paused));
    }
    add(next);
    if(mode==='second')add(new Clip(12));
    s.visibilityChanged(false); await Promise.resolve(); s._tick();
    if(mode==='waiting'){
      assert.ok(!b.paused&&a.paused);
      b.readyState=4; b.dispatchEvent(new Event('playing'));
    }
    if(['pause','removed','denied','failed seek','manual'].includes(mode)){
      assert.ok(group.every(c=>c.paused));
    }else {
      for(const v of group){
        if(v._isLive){assert.ok(v.paused);continue;}
        assert.ok(!v.paused);
        assert.equal(v.currentTime,mode==='scrub'?2.5:1.75);
      }
    }
    s.pause();
  });
}
test('tab return corrects drift after a clock change without suspension',()=>{
  const {s,a,b}=setup();
  const group=[b];
  s.editor.groupsWithState=()=>group.map((image,i)=>[i,{image}]);
  s.refresh(); s.play(); b.currentTime=1.75; b.muted=false;
  s.visibilityChanged(true);
  group.push(a); s.refresh(); s.joinRestored(a,new Set(group));
  assert.ok(!a.paused&&!b.paused);
  b.currentTime=1.83; s.visibilityChanged(false); s._tick();
  assert.equal(b.currentTime,1.75); s.pause();
});

for (const mode of ['pause event','late clock','late follower','repeated event','native resume','buffer','user pause','refusal']) {
  test('partial suspension holds finite followers while hidden: '+mode,async()=>{
    const {s,a,b,live}=setup();
    b.muted=false; b.volume=.4;
    s.play(); s.seek(1.5); s.visibilityChanged(true);
    a.pause();
    if (mode.startsWith('late')) {
      const late=new Clip(mode==='late clock'?9:4);
      const group=[a,b,late,live];
      s.editor.groupsWithState=()=>group.map((image,i)=>[i,{image}]);
      s.refresh(); s.joinRestored(late,new Set(group));
      assert.ok(b.paused);
    }
    a.dispatchEvent(new Event('pause'));
    if (mode==='repeated event') {
      a.dispatchEvent(new Event('pause'));
      b.dispatchEvent(new Event('pause'));
    }
    assert.ok(b.paused && !live.paused);
    assert.equal(b.currentTime,1.5);
    const clock=s._master();
    if (mode==='user pause') s.pause();
    if (mode==='refusal') clock.play=()=>Promise.reject({name:'NotAllowedError'});
    if (mode==='buffer') clock.readyState=1;
    if (mode==='native resume') {
      clock.play(); clock.dispatchEvent(new Event('playing'));
      assert.ok(!b.paused);
    }
    s.visibilityChanged(false); await Promise.resolve(); s._tick();
    if (mode==='buffer') {
      assert.ok(b.paused);
      clock.readyState=4; clock.dispatchEvent(new Event('playing'));
    }
    const stopped=mode==='user pause'||mode==='refusal';
    assert.equal(clock.paused,stopped); assert.equal(b.paused,stopped);
    assert.equal(b.currentTime,1.5);
    assert.equal(b.muted,false); assert.equal(b.volume,.4);
    assert.equal(live.paused,mode==='user pause');
    s.pause();
  });
}
for (const mode of ['stale','follower','visible','end','removed']) {
  test('unrelated pause leaves other groups alone: '+mode,()=>{
    const {s,a,b,live}=setup();
    const other=new Clip(4);
    let group=[a,b,other,live];
    s.editor.groupsWithState=()=>group.map((image,i)=>[i,{image}]);
    s.refresh(); s.play(); s.seek(1);
    if (mode!=='visible') s.visibilityChanged(true);
    const target=mode==='follower'?other:a;
    target.pause();
    if (mode==='removed') { group=group.slice(1); s.refresh(); }
    if (mode==='end') a.ended=true;
    if (mode==='stale') a.play();
    target.dispatchEvent(new Event('pause'));
    assert.ok(!b.paused&&!live.paused);
    s.pause();
  });
}

for (const action of ['remove live','pause then play','remove after pause','inactive clock']) {
  test('partial suspension respects subsequent commands: '+action,()=>{
    const {s,a,b}=setup();
    s.play(); s.seek(1); s.visibilityChanged(true);
    a.pause(); a.dispatchEvent(new Event('pause'));
    assert.ok(b.paused);
    if (action==='pause then play') {
      s.pause(); s.visibilityChanged(false); s.play();
      // Start the audible follower inside the new Play gesture.
      assert.ok(!a.paused && !b.paused);
    } else {
      if (action==='remove after pause') s.pause();
      if (action==='inactive clock') a.readyState=1;
      s.editor.groupsWithState=()=>[a,b].map((image,i)=>[i,{image}]);
      s.refresh(); s.visibilityChanged(false); s._tick();
      assert.equal(a.paused,action==='remove after pause');
      assert.equal(b.paused,action==='remove after pause'||action==='inactive clock');
    }
    s.pause();
  });
}
