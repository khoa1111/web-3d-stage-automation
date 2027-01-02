import test from 'node:test';
import assert from 'node:assert/strict';
import {Editor2D, GROUP_ALL} from '../src/editor2d.js';
import {VideoSync} from '../src/videoSync.mjs';

let id = 0;
const raf = new Map();
globalThis.requestAnimationFrame = cb => { raf.set(++id, cb); return id; };
globalThis.cancelAnimationFrame = key => raf.delete(key);

class Clip extends EventTarget {
  constructor(duration) {
    super();
    Object.assign(this, {duration, currentTime:0, paused:true, readyState:4, pending:new Map()});
  }
  play() { this.paused=false; this.dispatchEvent(new Event('play')); return Promise.resolve(); }
  pause() { this.paused=true; this.dispatchEvent(new Event('pause')); }
  requestVideoFrameCallback(cb) { this.pending.set(++id, cb); return id; }
  cancelVideoFrameCallback(key) { this.pending.delete(key); }
}
globalThis.HTMLVideoElement = Clip;
class Editor extends Editor2D {
  _bind() {}
  resize() {}
  render() { this.draws = (this.draws || 0) + 1; }
  _emitMapledChanged() {}
}
function setup() {
  raf.clear();
  const e = new Editor({getContext(){}}, {on(){}});
  const a = new Clip(6), b = new Clip(3);
  e.setMapledImage(a);
  e.setActiveGroup('wing');
  e.setMapledImage(b);
  e.setActiveGroup('');
  return {e,a,b};
}

test('selection preserves master, follower, time and audio', () => {
  const {e,a,b} = setup();
  const controls = () => ({classList:{toggle(){},remove(){}}, addEventListener(){}});
  const sync = new VideoSync(e,controls,String);
  e.setGroupAudio('',true);
  e.setMasterVolume(.45);
  sync.refresh();
  sync.play();
  a.currentTime=b.currentTime=1;
  for (const group of ['wing',GROUP_ALL,'']) {
    e.setActiveGroup(group);
    sync.refresh();
    assert.equal(sync._master(), a);
    assert.equal(sync.currentTime(), 1);
    assert.ok(!a.paused && !b.paused);
    assert.deepEqual([a.muted,b.muted,a.volume,b.volume],[false,true,.45,.45]);
    assert.equal(a.pending.size+b.pending.size, group===GROUP_ALL ? 0 : 1);
  }
  sync.pause();
  assert.equal(a.pending.size+b.pending.size,0);
});

test('inactive clip ending cannot freeze the active map', () => {
  const {a,b} = setup();
  a.play(); b.play(); b.pause(); b.dispatchEvent(new Event('ended'));
  assert.equal(a.pending.size,1);
});

test('paused seek redraws once for the selected map only', () => {
  const {e,a,b} = setup();
  const before=e.draws;
  b.dispatchEvent(new Event('seeked'));
  assert.equal(e.draws,before);
  a.dispatchEvent(new Event('seeked'));
  assert.equal(e.draws,before+1);
});

test('scene replacement pauses old media and attaches the new video', () => {
  const {e,a,b} = setup();
  a.play(); b.play();
  const c = new Clip(5);
  e.setGroupsMap(new Map([['',{image:c}]]));
  assert.ok(a.paused && b.paused);
  c.play();
  assert.equal(c.pending.size,1);
  a.dispatchEvent(new Event('pause'));
  assert.equal(c.pending.size,1);
  e.setMapledImage(null);
  assert.ok(c.paused);
  assert.equal(c.pending.size,0);
});

for (const legacy of [true,false]) test('late callback after A-B-A cannot duplicate loop, legacy='+legacy, () => {
  const {e,a} = setup();
  if (legacy) a.requestVideoFrameCallback=undefined;
  const queue = legacy ? raf : a.pending;
  a.play();
  const late = [...queue.values()][0];
  e.setActiveGroup('wing');
  e.setActiveGroup('');
  if (a.paused) a.play();
  const before=e.draws;
  late();
  assert.equal(e.draws,before);
  assert.equal(queue.size,1);
  a.pause();
  assert.equal(queue.size,0);
});

test('removing active group detaches its video callbacks', () => {
  const {e,a} = setup();
  a.play();
  e.forgetGroup('');
  assert.ok(a.paused);
  a.play();
  assert.equal(a.pending.size,0);
});

test('repeated selection keeps a single live redraw subscription', () => {
  const {e,a,b} = setup();
  a.play(); b.play();
  for (let i=0; i<500; i++) {
    e.setActiveGroup(i%2 ? '' : 'wing');
    const v = i%2 ? a : b;
    assert.equal(a.pending.size+b.pending.size,1);
    const [[key,frame]] = v.pending;
    v.pending.delete(key);
    const before=e.draws;
    frame();
    assert.equal(e.draws,before+1);
    assert.equal(v.pending.size,1);
  }
  a.dispatchEvent(new Event('pause')); // stale event after resume
  assert.equal(a.pending.size,1);
  e.setActiveGroup(GROUP_ALL);
  assert.equal(a.pending.size+b.pending.size,0);
  assert.ok(!a.paused && !b.paused);
});

function fitWing(angle) {
  const {e,a,b}=setup();
  e.ledManager.list=()=>[
    {group:'',map2d:{x:0,y:0,w:3840,h:1024,rotation:0}},
    {group:'wing',map2d:{x:-400,y:30,w:320,h:640,rotation:0}},
    {group:'wing',hidden:true,map2d:{x:-5000,y:0,w:30,h:30,rotation:0}},
  ];
  const first=e.mapled;
  e.setActiveGroup('wing');
  Object.assign(b,{videoWidth:1280,videoHeight:640});
  e.rotateMapled(angle);
  e.flipMapled('h');
  e.setGroupAudio('wing',true);
  e.setMasterVolume(.35);
  assert.ok(e.autoFitMapled());
  const fit=e.mapled;
  assert.equal(e.getGroupsMap().get('wing').flipH,true);
  e.setActiveGroup('');
  assert.deepEqual(e.mapled,first);
  assert.ok(a.muted && !b.muted && b.volume===.35);
  return fit;
}

test('wing auto-fit respects quarter turns without changing other groups',()=>{
  assert.equal(fitWing(0).scale,1);
  for (const angle of [Math.PI/2,-Math.PI/2,3*Math.PI/2]) {
    assert.deepEqual(fitWing(angle),{x:-560,y:190,scale:.5});
  }
});

test('rotated wing covers all four corners with minimal uniform scale',()=>{
  for(let degree=-180;degree<180;degree++) {
    const angle=degree*Math.PI/180;
    const {x,y,scale}=fitWing(angle);
    const cx=x+640*scale, cy=y+320*scale;
    assert.ok(Math.abs(cx+240)<1e-8 && Math.abs(cy-350)<1e-8);
    let edge=0;
    for(const dx of [-160,160]) for(const dy of [-320,320]) {
      const u=dx*Math.cos(angle)+dy*Math.sin(angle);
      const v=dy*Math.cos(angle)-dx*Math.sin(angle);
      edge=Math.max(edge,Math.abs(u)/(640*scale),Math.abs(v)/(320*scale));
    }
    assert.ok(Math.abs(edge-1)<1e-9,'corner coverage at '+degree);
  }
});
for (const mode of ['group', 'master', 'volume', 'already audible', 'benchmark']) {
  test('protect playback rate during ' + mode, () => {
    const {e,a,b} = setup();
    const controls = () => ({classList:{toggle(){},remove(){}}, addEventListener(){}});
    const sync = new VideoSync(e,controls,String);
    e.setMasterAudio(true);
    if (mode === 'master' || mode === 'volume') e.setMasterAudio(false);
    e.setGroupAudio('wing',mode !== 'group' && mode !== 'benchmark');
    sync.refresh();
    sync.play();
    a.currentTime=1; b.currentTime=.946;
    a.playbackRate=b.playbackRate=1;
    if (mode === 'benchmark') sync.benchmarkActive = true;
    sync._fineSync(b,a,'none',0);
    sync._fineSync(b,a,'none',351);
    if (mode !== 'already audible' && mode !== 'benchmark') {
      assert.equal(b.playbackRate,1.025);
      let muted=b.muted;
      Object.defineProperty(b,'muted',{get:()=>muted,set:v=>{
        if(!v) assert.equal(b.playbackRate,1);
        muted=v;
      }});
      if(mode==='group') e.setGroupAudio('wing',true);
      if(mode==='master') e.setMasterAudio(true);
      if(mode==='volume') e.setMasterVolume(.4);
      assert.equal(b.muted,false);
    }
    assert.equal(b.playbackRate,1);
    sync._fineSync(b,a,'none',1000);
    assert.equal(b.playbackRate,1);
    assert.equal(sync._trim.size,0);
    sync.pause();
  });
}

for (const action of ['group mute','group unmute','master mute','master unmute','volume zero','volume up',
    'unchanged','other group','paused','waiting','expired','failed seek','decode error','removed','denied again']) {
  test('policy-blocked follower and audio controls: '+action,async()=>{
    const {e,a,b}=setup();
    const controls=()=>({classList:{toggle(){},remove(){}},addEventListener(){}});
    const sync=new VideoSync(e,controls,String);
    e.setGroupAudio('wing',action!=='group unmute');
    e.setMasterVolume(.55);
    if(action==='master unmute'||action==='volume up')e.setMasterAudio(false);
    sync.refresh();
    let attempts=0;
    b.play=()=>{
      attempts++;
      if(attempts===1||action==='denied again'){
        return Promise.reject({name:action==='decode error'?'NotSupportedError':'NotAllowedError'});
      }
      return Clip.prototype.play.call(b);
    };
    sync.play();
    await Promise.resolve();
    assert.ok(!a.paused&&b.paused&&sync._blocked.has(b));
    a.currentTime=action==='expired'?4:1.25;
    if(action==='removed'){e.forgetGroup('wing');sync.refresh()}
    if(action==='paused')sync.pause();
    if(action==='waiting'){a.readyState=1;a.dispatchEvent(new Event('waiting'))}
    if(action==='failed seek')Object.defineProperty(b,'currentTime',{get(){return 0},set(){throw Error('detached')}});
    switch(action){
      case 'group unmute':e.setGroupAudio('wing',true);break;
      case 'other group':e.setGroupAudio('',true);break;
      case 'volume zero':e.setMasterVolume(0);break;
      case 'unchanged':case 'volume up':e.setMasterVolume(.4);break;
      case 'master unmute':e.setMasterAudio(true);break;
      case 'master mute':case 'removed':e.setMasterAudio(false);break;
      default:e.setGroupAudio('wing',false);
    }
    const retry=['group mute','group unmute','master mute','master unmute','volume zero','volume up','denied again'].includes(action);
    assert.equal(attempts,retry?2:1);
    await Promise.resolve();
    if(retry){
      assert.equal(b.currentTime,1.25);
      assert.equal(b.paused,action==='denied again');
      assert.equal(b.muted,!['group unmute','master unmute','volume up'].includes(action));
      assert.equal(sync._blocked.has(b),action==='denied again');
    }
    if(action==='denied again'){
      for(let i=0;i<10;i++){e.setMasterVolume(.4);sync._tick()}
      assert.equal(attempts,2);
    }
    assert.equal(a.paused,action==='paused');
    assert.equal(a.currentTime,action==='expired'?4:1.25);
    sync.pause();
  });
}
