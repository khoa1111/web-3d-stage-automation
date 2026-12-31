import test from 'node:test';
import assert from 'node:assert/strict';
import {requestPlaybackTick} from '../src/playbackTick.mjs';

for (const mode of ['frame','timer','cancel','hidden','hide during wait']) {
  test('playback tick ' + mode, t => {
    let frame, timer, delay;
    const results=[];
    const cleared=[];
    globalThis.document={hidden:mode==='hidden'};
    globalThis.requestAnimationFrame=f=>{frame=f;return 0};
    globalThis.cancelAnimationFrame=id=>cleared.push(id);
    t.mock.method(globalThis,'setTimeout',(f,ms)=>{timer=f;delay=ms;return 4});
    t.mock.method(globalThis,'clearTimeout',()=>{});
    const cancel=requestPlaybackTick(fallback=>results.push(fallback));
    if(mode==='hidden') assert.equal(timer,undefined);
    else assert.equal(delay,30);
    if(mode==='hide during wait') document.hidden=true;
    if(mode==='cancel') cancel();
    if(mode==='frame') frame();
    timer?.();
    if(document.hidden) assert.deepEqual(results,[]);
    frame();
    cancel();cancel();
    assert.deepEqual(results,mode==='cancel'?[]:[mode==='timer']);
    assert.deepEqual(cleared,[0]);
    delete globalThis.document;
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
}
