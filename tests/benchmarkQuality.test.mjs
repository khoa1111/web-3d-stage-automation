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

test('normal clock measurement includes startup, separates holds and respects 40 ms',()=>{
  const master=new Clip(), follower=new Clip();
  follower.duration=3;
  const meter=api.observeClocks(master,follower);
  assert.equal(meter.report().maxMs,null);
  for(const [a,b] of [[0,.041],[1,.96],[2,2.04],[3,2.99],[4,2.99]]){
    master.currentTime=a; follower.currentTime=b; meter.sample();
  }
  master.currentTime=2;
  for(const [key,val] of Object.entries({paused:true,readyState:1,ended:true,seeking:true,error:{},currentTime:NaN,duration:Infinity})){
    const saved=follower[key];follower[key]=val;meter.sample();follower[key]=saved;
  }
  assert.deepEqual(meter.report(),{valid:3,held:2,over40:1,skipped:7,maxMs:41});
});

function soakHarness(t){
  const master=new Clip(), follower=new Clip();
  follower.duration=3;
  const buttons=[{},{},{}], rows=[], status={}, adaptive={checked:false};
  const panel={
    querySelectorAll:()=>buttons,querySelector:q=>q==='input'?adaptive:q==='ol'?{append:el=>rows.push(el.textContent)}:status,
    showModal(){},close(){this.onclose()},remove(){}
  };
  const doc=new EventTarget(),canvas=new EventTarget();
  Object.assign(doc,{hidden:false,createElement:k=>k==='dialog'?panel:{},body:{append(){}}});
  const prior=globalThis.document;
  globalThis.document=doc;
  t.after(()=>{globalThis.document=prior});
  let now=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.method(Date,'now',()=>now);
  t.mock.timers.enable({apis:['setInterval']});
  const viewer={renderer:{domElement:canvas},_active:true,_lastFrame:0,setLedOnly(on){this.ledOnly=on},
    _videoTextures:new Map([[{image:master},null],[{image:follower},null]])};
  const sync={
    _master:()=>master,_timeline:()=>[master,follower],
    seek(time){master.currentTime=follower.currentTime=time},
    pause(){master.paused=follower.paused=true},play(){master.paused=follower.paused=false}
  };
  api.mountSoak(sync,viewer);
  function step(ms=50){
    now+=ms;
    if(!viewer.freeze)viewer._lastFrame=now;
    const time=now/1000%5;
    master.currentTime=time;
    follower.currentTime=Math.min(time,2.99);
    if(time===0)master.dispatchEvent(new Event('ended'));
    t.mock.timers.tick(50);
  }
  function clean(){
    assert.equal(getEventListeners(doc,'visibilitychange').length,0);
    assert.equal(getEventListeners(master,'ended').length,0);
    for(const name of ['seeked','playing'])assert.equal(getEventListeners(master,name).length,0);
    assert.equal(getEventListeners(canvas,'webglcontextlost').length,0);
    assert.ok(master.paused&&follower.paused);
    assert.equal(sync.benchmarkActive,undefined);
  }
  return {buttons,rows,doc,canvas,master,follower,viewer,step,clean,status,adaptive,sync};
}

test('two consecutive 900 s virtual runs keep normal playback and separate frame counters',t=>{
  const h=soakHarness(t);
  for(let i=0;i<2;i++){
    h.buttons[i].onclick();
    h.buttons[1-i].onclick();
    assert.equal(h.viewer.ledOnly,!!i);
    for(let n=0;n<17999;n++)h.step();
    assert.equal(h.rows.length,i);
    h.master.total+=22500;h.master.dropped+=225;h.follower.total+=13500;
    h.step();h.clean();
    assert.match(h.rows[i],/900.00 s · 180 loops · 10800 clock samples · 0 skipped · 7200 held/);
    assert.match(h.rows[i],/225\/22500.*at least.*24.75 non-dropped frames\/s.*Follower dropped 0\/13500/);
  }
});

for(const reason of ['hide','context','close','error','texture','sleep','stall','mode','draw']){
  test('no 15-minute result after '+reason,t=>{
    const h=soakHarness(t);
    h.buttons[0].onclick();
    if(reason==='hide')h.doc.dispatchEvent(new Event('visibilitychange'));
    if(reason==='context')h.canvas.dispatchEvent(new Event('webglcontextlost'));
    if(reason==='close')h.buttons[2].onclick();
    if(reason==='error')h.follower.error={};
    if(reason==='texture')h.viewer._videoTextures.clear();
    if(reason==='mode')h.viewer.ledOnly=true;
    h.step(reason==='sleep'?2100:50);
    if(reason==='draw'){h.viewer.freeze=true;for(let i=0;i<45;i++)h.step();}
    if(reason==='stall'){
      // Freeze the clock while the observer timer continues.
      h.master.currentTime=0;
      Object.defineProperty(h.master,'currentTime',{get:()=>0,set(){}});
      for(let i=0;i<45;i++)h.step();
    }
    h.clean();assert.equal(h.rows.length,0);
  });
}

for (const [cause, expected] of [
  ['visibilitychange', 'Visibility changed'], ['webglcontextlost', 'Context lost'],
  ['gap', 'Timer gap'], ['error', 'Media error'], ['texture', 'Texture detached']
]) {
  test('incomplete soak preserves progress and allows retry after '+cause,t=>{
    const h=soakHarness(t);
    h.buttons[0].onclick();
    for(let i=0;i<125;i++) h.step();
    const textures=new Map(h.viewer._videoTextures);
    if(cause==='visibilitychange') h.doc.dispatchEvent(new Event(cause));
    if(cause==='webglcontextlost') h.canvas.dispatchEvent(new Event(cause));
    if(cause==='error') h.master.error={};
    if(cause==='texture') h.viewer._videoTextures.clear();
    h.step(cause==='gap'?2100:cause==='texture'?750:50);
    h.clean();
    assert.equal(h.rows.length,0);
    assert.equal(h.status.textContent,'Full stage · Incomplete · '+expected+' · 6 s · 1 loop');
    h.viewer._videoTextures=textures;
    delete h.master.error;
    h.buttons[1].onclick();
    h.step();
    assert.match(h.status.textContent,/LED only · 0 \/ 900 s · 0 loops/);
    h.buttons[2].onclick();
    h.clean();
    assert.equal(h.rows.length,0);
  });
}

test('soak separates loop intervals from asynchronous rewind events',t=>{
  const h=soakHarness(t);
  const emit = type => h.master.dispatchEvent(new Event(type));
  h.buttons[0].onclick();
  emit('seeked'); // startup, before first loop
  emit('playing');
  for(let n=1;n<=18000;n++){
    h.step();
    if(n%100===1){
      h.master.seeking=true;
      emit('seeked');
      h.master.seeking=false;
    }
    if(n%100===2 && n>100 && n!==202) {
      emit('seeked');
      emit('seeked'); // only first completion counts
    }
    if(n%100===3 && n>100) emit('playing');
  }
  h.clean();
  assert.match(h.rows[0],/Mean loop excess 0.0 ms \(179 intervals\)/);
  assert.match(h.rows[0],/ended → seeked p95 100.0 ms \(178\/180\)/);
  assert.match(h.rows[0],/ended → playing p95 150.0 ms \(179\/180\)/);
});

test('soak timing excludes startup and does not invent missing seek events',t=>{
  const h=soakHarness(t);
  h.master.duration=4.976;
  h.buttons[1].onclick();
  for(let n=0;n<18000;n++) h.step();
  h.clean();
  assert.match(h.rows[0],/Mean loop excess 24.0 ms \(179 intervals\)/);
  assert.match(h.rows[0],/ended → seeked p95 unavailable \(0\/180\)/);
  assert.match(h.rows[0],/ended → playing p95 unavailable \(0\/180\)/);
});

test('adaptive trial is opt-in, labelled and removed on interruption or finish',t=>{
  const h=soakHarness(t);
  h.buttons[0].onclick();
  assert.equal(h.sync.loopTrial,undefined);
  h.doc.dispatchEvent(new Event('visibilitychange'));
  h.adaptive.checked=true;
  for(const interrupt of [true,false]){
    h.buttons[1].onclick();
    assert.equal(h.adaptive.disabled,true);
    assert.deepEqual(h.sync.loopTrial,{eligible:0,shortened:0});
    if(interrupt)h.doc.dispatchEvent(new Event('visibilitychange'));
    else for(let n=0;n<18000;n++)h.step();
    h.clean();
    assert.equal(h.adaptive.disabled,false);
    assert.equal(h.sync.loopTrial,undefined);
  }
  assert.equal(h.rows.length,1);
  assert.match(h.rows[0],/LED only \(adaptive\).*Shortened delays 0\/0/);
});

test('a wall-time rate just below 25 does not round up to target',()=>{
  for(const frames of [22498,22499,22500]){
    const m=new Clip();
    const report=api.measureDrops(m);
    m.total+=frames;
    assert.ok(report(900).includes((frames<22500?'<25':'25.00')+' non-dropped frames/s'));
  }
});

for(const fault of ['paused','seeking','ended','low readiness','frozen','invalid']){
  test('a stalled follower after healthy loops makes the soak incomplete: '+fault,t=>{
    const h=soakHarness(t);
    h.adaptive.checked=true;
    h.buttons[1].onclick();
    for(let i=0;i<205;i++)h.step();
    if(fault==='low readiness')h.follower.readyState=1;
    else if(fault==='frozen'||fault==='invalid'){
      const time=fault==='invalid'?NaN:h.follower.currentTime;
      Object.defineProperty(h.follower,'currentTime',{get:()=>time,set(){},configurable:true});
    }else h.follower[fault]=true;
    for(let i=0;i<42;i++)h.step();
    assert.match(h.status.textContent,/Incomplete · Follower stalled/);
    assert.equal(h.rows.length,0);
    assert.equal(h.sync.loopTrial,undefined);
    assert.equal(h.adaptive.disabled,false);
    h.clean();
  });
}

test('a rewind cannot stand in for movement in a short clip',t=>{
  const h=soakHarness(t);
  h.follower.duration=.6;
  h.buttons[0].onclick();
  for(let i=0;i<99;i++)h.step();
  assert.ok(!h.master.paused);
  Object.defineProperty(h.follower,'currentTime',{get:()=>.1,set(){},configurable:true});
  for(let i=0;i<101;i++)h.step();
  assert.match(h.status.textContent,/Incomplete · No follower progress/);
  assert.equal(h.rows.length,0);
  h.clean();
  delete h.follower.currentTime;
  h.follower.duration=3;
  h.buttons[1].onclick();
  for(let i=0;i<18000;i++)h.step();
  assert.equal(h.rows.length,1);
  h.clean();
});

test('brief follower buffering and long intentional holds are allowed',t=>{
  const h=soakHarness(t);
  h.follower.duration=.6;
  h.buttons[0].onclick();
  for(let i=1;i<=18000;i++){
    h.follower.paused=i%100<4||i%100>=12;
    h.step();
  }
  assert.match(h.status.textContent,/Recorded/);
  assert.equal(h.rows.length,1);
  h.clean();
});

test('missing loop evidence cannot enter the completed list',t=>{
  const h=soakHarness(t);
  h.buttons[0].onclick();
  t.mock.method(h.master,'dispatchEvent',()=>true);
  for(let i=0;i<18000;i++)h.step();
  assert.equal(h.rows.length,0);
  assert.match(h.status.textContent,/Insufficient playback data/);
  h.clean();
});

test('two loop events between observations leave an unmeasured loop',t=>{
  const h=soakHarness(t);
  h.buttons[0].onclick();
  for(let i=0;i<99;i++)h.step();
  h.master.dispatchEvent(new Event('ended'));
  h.step();
  assert.equal(h.rows.length,0);
  assert.match(h.status.textContent,/Incomplete · No follower progress/);
  h.clean();
});

for (const [mode, seconds, event, label] of [
  [0, 691, 'visibilitychange', 'Full stage'],
  [1, 641, 'visibilitychange', 'LED only'],
  [1, 31, 'webglcontextlost', 'LED only']
]) {
  test('interrupted ' + label + ' at ' + seconds + 's keeps only a partial diagnostic', t => {
    const h = soakHarness(t);
    h.buttons[mode].onclick();
    for (let i = 1; i <= seconds * 20; i++) {
      if (i % 20 === 0) {
        h.master.total += 25;
        h.follower.total += 15;
      }
      h.step();
    }
    // Later browser counters must not change an already sampled checkpoint.
    h.master.total += 900;
    h.master.dropped += 500;
    if (event === 'visibilitychange') h.doc.dispatchEvent(new Event(event));
    else h.canvas.dispatchEvent(new Event(event));
    h.clean();
    assert.deepEqual(h.rows, []);
    const partial = h.status.textContent;
    const at = Math.floor(seconds / 30) * 30;
    assert.ok(partial.startsWith(label + ' · Incomplete'));
    assert.ok(partial.includes('Partial only · ' + at + '.00 s'));
    assert.ok(partial.includes('Master dropped 0/' + at * 25 + ' '));
    assert.ok(partial.includes('Follower dropped 0/' + at * 15 + ' '));
    assert.match(partial, /peak 0.00 ms/);
    assert.match(partial, /Mean loop excess/);
    h.buttons[1 - mode].onclick();
    h.doc.dispatchEvent(new Event('visibilitychange'));
    assert.doesNotMatch(h.status.textContent, /Partial only|dropped/);
    h.clean();
  });
}

test('failed counter reads at checkpoints never freeze the final frame count', t => {
  const h = soakHarness(t);
  const read = h.master.getVideoPlaybackQuality.bind(h.master);
  let reads = 0;
  h.master.getVideoPlaybackQuality = () => {
    reads++;
    if (reads > 1 && h.master.total === 10) throw Error('counter unavailable');
    return read();
  };
  h.buttons[0].onclick();
  for (let i = 0; i < 17999; i++) h.step();
  assert.equal(reads, 30); // baseline and 29 checkpoints
  h.master.total += 22500;
  h.step();
  h.clean();
  assert.equal(reads, 31);
  assert.equal(h.rows.length, 1);
  assert.match(h.rows[0], /Master dropped 0\/22500/);
  assert.doesNotMatch(h.rows[0], /Partial only/);
});

test('late timer gap cannot inflate sample time or erase a prior clock spike', t => {
  const h = soakHarness(t);
  h.buttons[1].onclick();
  let time = 0;
  Object.defineProperty(h.follower, 'currentTime', {
    get: () => time === 1 ? 1.06 : time,
    set: v => { time = v; }
  });
  for (let i = 0; i < 17999; i++) h.step();
  h.step(3000);
  h.clean();
  assert.deepEqual(h.rows, []);
  assert.match(h.status.textContent, /Incomplete · Timer gap.*Partial only · 870.00 s/);
  assert.match(h.status.textContent, /174 over 40 ms · peak 60.00 ms/);
});
