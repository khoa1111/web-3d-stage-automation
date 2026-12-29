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
