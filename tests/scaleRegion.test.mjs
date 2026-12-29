import test from 'node:test';
import assert from 'node:assert/strict';
import {scaleRegion} from '../src/scaleRegion.mjs';

const scale = (x,y,width,height,w=6784,h=1280) =>
  scaleRegion({x,y,width,height},13568,2560,w,h);

test('half-size footage preserves a 128px panel', () => {
  assert.deepEqual(scale(128,128,128,128), {x:64,y:64,width:64,height:64});
});
test('rounded preview tiles cover both axes with shared edges', () => {
  let bottom=0;
  for(let y=0;y<2560;y+=128){
    let right=0, row;
    for(let x=0;x<13568;x+=128){
      row=scale(x,y,128,128,2048,386);
      assert.equal(row.x,right);
      assert.equal(row.y,bottom);
      right+=row.width;
    }
    assert.equal(right,2048);
    bottom+=row.height;
  }
  assert.equal(bottom,386);
});
test('reject invalid, collapsed and unsafe crops', () => {
  for (const args of [[-1,0,128,128],[0,0,0,128],[0,0,1,1,1,1],[13500,0,128,128],[0,0,1.2,128],[0,0,128,128,Number.MAX_SAFE_INTEGER,386]]) {
    assert.throws(()=>scale(...args),RangeError);
  }
});
