import test from 'node:test';
import assert from 'node:assert/strict';
import {gridCell,gridStats,findGrids,addGrids} from '../src/gridDetect.mjs';
function setup(names=['LED_C001_R001','LED_C003_R001'],layers=2){
 const root={name:'source',traverse(cb){for(const node of this.children)cb(node)}};
 root.children=names.map((name,i)=>({name,parent:root,traverse(cb){for(let j=0;j<layers;j++)cb({uuid:i+'-'+j,isMesh:true})}}));
 const rows=[],undo={total:0,pushSnapshot(){this.total++}};
 const manager={listGroups:()=>['Grid 01'],list:()=>rows,has:id=>rows.some(l=>l.id===id),batch:f=>f(),add:m=>{const led={id:m.uuid,map2d:{}};rows.push(led);return led}};
 return {root,manager,rows,undo,grids:findGrids(root,manager)};
}
test('reads numeric suffix',()=>assert.deepEqual(gridCell('led_C002_R003_17'),{col:2,row:3}));
test('ignores hardware and invalid indices',()=>{for(const n of ['Panning_Bar_LED','04_Khung_LED','LED_C0_R3','LED_C2_R3a',null])assert.equal(gridCell(n),null)});
test('preserves gaps',()=>assert.equal(gridStats(['LED_C1_R1','LED_C3_R1']).missing,1));
test('skips duplicate coordinates',()=>assert.equal(setup(['LED_C1_R1','LED_C1_R1_8']).grids[0].valid,false));
test('skips complex cells',()=>assert.equal(setup(undefined,3).grids[0].valid,false));
test('does not overwrite an existing group',()=>assert.equal(setup().grids[0].group,'Grid 01 (2)'));
test('one mesh per cell and one undo',()=>{const {manager,grids,rows,undo}=setup();assert.equal(addGrids(grids,1,128,manager,undo),2);assert.equal(rows[1].map2d.x,256);assert.deepEqual(rows.map(r=>r.id),['0-1','1-1']);assert.equal(undo.total,1);assert.equal(addGrids(grids,1,128,manager,undo),0)});
test('repeat detection skips other side',()=>{const {root,manager,grids,undo}=setup();addGrids(grids,0,128,manager,undo);assert.equal(findGrids(root,manager)[0].valid,false)});
test('rejects invalid tile pitch',()=>{const {manager,grids,undo}=setup();for(const px of [0,Infinity,2.5,-1,9000])assert.equal(addGrids(grids,0,px,manager,undo),0);assert.equal(undo.total,0)});
test('single mesh remains when choosing second',()=>{const {manager,rows,grids,undo}=setup(undefined,1);addGrids(grids,1,128,manager,undo);assert.equal(rows[0].id,'0-0')});
for(const bottomUp of [false,true])test('number rows from '+(bottomUp?'bottom':'top'),()=>{
 const {manager,rows,grids,undo}=setup(['LED_C1_R1','LED_C1_R3']);
 addGrids(grids,0,128,manager,undo,bottomUp);
 assert.deepEqual(rows.map(r=>r.map2d.y),bottomUp?[256,0]:[0,256]);
 assert.equal(undo.total,1);
});
