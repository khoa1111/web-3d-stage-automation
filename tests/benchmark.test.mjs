import {test} from 'node:test';
import assert from 'node:assert/strict';
import {trimRate,summarize} from '../src/benchmark.mjs';
test('jitter and invalid input preserve normal speed',()=>{for(const t of [NaN,Infinity,0,-.012,.012])assert.equal(trimRate(t),1)});
test('late follower speeds up',()=>assert.equal(trimRate(.025),1.02));
test('early follower slows down',()=>assert.equal(trimRate(-.025),.98));
test('limits both corrections',()=>assert.deepEqual([trimRate(4),trimRate(-4)],[1.04,.96]));
test('empty run is explicit',()=>assert.equal(summarize([]),'no samples'));
test('nearest-rank percentiles',()=>assert.equal(summarize(Array.from({length:20},(_,i)=>20-i)),'20 samples · median 10.0 · p95 19.0 · max 20.0 ms'));
