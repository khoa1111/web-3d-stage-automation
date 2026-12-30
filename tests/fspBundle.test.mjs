import test from 'node:test';
import assert from 'node:assert/strict';
import {pack,unpack} from '../src/fspBundle.mjs';
const snap={format:'fsp',version:1,name:'Đà Nẵng',leds:[{group:'Màn chính'}]};
const input={model:{name:'x.glb',data:new Blob(['glTF'])},media:{
 m0:{type:'video/mp4',scene:0,group:'Màn chính',data:new Blob([Uint8Array.of(0,255,3)])},
 m1:{type:'image/webp',scene:1,group:'Wings',data:new Blob(['image'])}
}};
const file=pack(snap,input);
test('unicode and binary data survive separately across scenes',async()=>{
 const {assets,...project}=await unpack(file);
 assert.deepEqual(snap,project);
 assert.equal(await assets.model.data.text(),'glTF');
 assert.equal(assets.media.m0.group,'Màn chính');
 assert.equal(assets.media.m0.data.type,'video/mp4');
 assert.deepEqual([...new Uint8Array(await assets.media.m0.data.arrayBuffer())],[0,255,3]);
 assert.equal(assets.media.m1.scene,1);
 assert.equal(await assets.media.m1.data.text(),'image');
 assert.ok(input.media.m0.data instanceof Blob);
 assert.ok(!snap.assets);
});
test('legacy JSON stays on the legacy path',async()=>assert.equal(await unpack(new Blob([JSON.stringify(snap)])),null));
test('model optional',async()=>assert.equal((await unpack(pack(snap,{media:{}}))).assets.model,null));
test('reject missing asset',()=>assert.throws(()=>pack(snap,{media:{m0:{}}})));
test('reject unsupported version',async()=>assert.rejects(unpack(new Blob(['FSPB0002xxxx']))));
test('reject truncated header',async()=>assert.rejects(unpack(file.slice(0,11))));
test('reject truncated asset',async()=>assert.rejects(unpack(file.slice(0,file.size-1))));
test('reject trailing bytes',async()=>assert.rejects(unpack(new Blob([file,'x']))));
test('reject invalid data lengths',async()=>{
 for (const data of [-1,1.5,null,'2',Number.MAX_SAFE_INTEGER]){
  const body=JSON.stringify({assets:{media:{m0:{data}}}});
  const bytes=new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0,body.length,true);
  await assert.rejects(unpack(new Blob(['FSPB0001',bytes,body])));
 }
});
