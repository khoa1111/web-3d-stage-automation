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
