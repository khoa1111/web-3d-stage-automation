import test from 'node:test';
import assert from 'node:assert/strict';
import {readLayout} from '../src/layout.mjs';
const fields={x:'-5.5',y:'0',w:'512',h:'256'};
test('signed offsets and fractional layout',()=>assert.deepEqual(readLayout(fields),{x:-5.5,y:0,w:512,h:256}));
for(const [key,value] of [['x',''],['x','0xa'],['y','Infinity'],['w','1e2'],['w','0'],['h','-3'],['x','10000001']])
  test('invalid '+key+' '+value,()=>assert.equal(readLayout({...fields,[key]:value}),null));
