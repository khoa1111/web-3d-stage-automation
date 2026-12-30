import test from 'node:test';
import assert from 'node:assert/strict';
import {followFrames} from '../src/followFrames.mjs';
function makeVideo(){
 const pending=new Map();let id=0;
 return {pending,requestVideoFrameCallback(cb){pending.set(++id,cb);return id},
 cancelVideoFrameCallback(key){pending.delete(key)},
 frame(){const list=[...pending.values()];pending.clear();for(const cb of list)cb()}};
}
test('legacy or partial frame API falls back to polling',()=>{
 for(const v of [undefined,{}, {requestVideoFrameCallback(){throw Error('partial')}}])
   assert.equal(followFrames(v,()=>{}),null);
});
test('one render request per frame and no idle work',()=>{
 const v=makeVideo();let n=0;
 const stop=followFrames(v,()=>n++);
 assert.equal(n,0);
 for(let i=0;i<250;i++)v.frame();
 assert.equal(n,250);assert.equal(v.pending.size,1);
 const late=[...v.pending.values()][0];stop();stop();late();
 assert.equal(v.pending.size,0);assert.equal(n,250);
});
test('untracking one source leaves the other active',()=>{
 const a=makeVideo(),b=makeVideo();let n=0;
 const endA=followFrames(a,()=>n++),endB=followFrames(b,()=>n++);
 a.frame();b.frame();endA();a.frame();b.frame();endB();assert.equal(n,3);
});
test('untrack while handling a frame',()=>{
 const v=makeVideo(),stop=followFrames(v,()=>stop());v.frame();
 assert.equal(v.pending.size,0);
});
