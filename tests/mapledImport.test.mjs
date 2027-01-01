import test from 'node:test';
import assert from 'node:assert/strict';
import { Editor2D, GROUP_ALL } from '../src/editor2d.js';
import { importMapledFile } from '../src/mapledImport.mjs';

class Video extends EventTarget {
  paused = true;
  videoWidth = 400;
  videoHeight = 200;
}
globalThis.HTMLVideoElement = Video;
class Editor extends Editor2D {
  _bind() {}
  render() {}
  resize() {}
}
const image = () => ({ width: 400, height: 200 });
function setup() {
  const urls = [];
  const callbacks = {};
  const leds = [
    { group: '', map2d: { x: 20, y: 10, w: 800, h: 400, rotation: 0 } },
    { group: 'wing', map2d: { x: 900, y: 100, w: 200, h: 100, rotation: 0 } }
  ];
  const editor = new Editor({ getContext() {}, parentElement: {} }, {
    list: () => leds, listGroups: () => leds.map(l => l.group),
    on(name, fn) { callbacks[name] = fn; }
  });
  function start(name, restoring = false) {
    let resolve, reject;
    const done = importMapledFile(editor, { name }, restoring, urls, () =>
      new Promise((res, rej) => { resolve = res; reject = rej; }));
    return {
      done,
      fail: () => { reject(new Error(name)); return done; },
      finish(media = image(), url) { resolve({ media, url }); return done; }
    };
  }
  return { editor, urls, leds, callbacks, start, group: (key = '') => editor.getGroupsMap().get(key) };
}

for (const reverse of [true, false]) {
  test('different groups finish independently, reverse=' + reverse, async () => {
    const { editor, start, group } = setup();
    const changes = [];
    editor.addEventListener('mapled-changed', e => changes.push(e.detail.group));
    const center = start('center');
    editor.setActiveGroup('wing');
    const wing = start('wing');
    for (const task of reverse ? [wing, center] : [center, wing]) await task.finish();
    assert.equal(editor.activeGroup, 'wing');
    assert.equal(group()._sourceFile.name, 'center');
    assert.equal(group('wing')._sourceFile.name, 'wing');
    assert.deepEqual([group().x, group().y, group().scale], [20, 10, 2]);
    assert.deepEqual(editor.mapled, { x: 900, y: 100, scale: .5 });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(changes.sort(), ['', 'wing']);
  });

  test('last request wins within one group, reverse=' + reverse, async () => {
    const { start, group } = setup();
    const first = start('old'), second = start('new');
    for (const task of reverse ? [second, first] : [first, second]) await task.finish();
    assert.equal(await first.done, null);
    assert.equal(group()._sourceFile.name, 'new');
  });
}

for (const reason of ['scene', 'scene round trip', 'model', 'forget', 'rename', 'direct replacement']) {
  test('pending request discarded on ' + reason, async () => {
    const { editor, start, group, leds, callbacks } = setup();
    editor.setActiveGroup('wing');
    const old = editor.getGroupsMap();
    const pending = start('late');
    if (reason.startsWith('scene')) editor.setGroupsMap(new Map());
    if (reason === 'scene round trip') editor.setGroupsMap(old);
    if (reason === 'model') editor.cancelMapledImports();
    if (reason === 'forget') editor.forgetGroup('wing');
    if (reason === 'rename') { leds[1].group = 'left'; callbacks.change(); }
    if (reason === 'direct replacement') editor.setMapledImage(image(), { name: 'direct' });
    assert.equal(await pending.finish(), null);
    assert.equal(group('wing')?._sourceFile?.name, reason === 'direct replacement' ? 'direct' : undefined);
  });
}

test('restoring preserves layout after selection changes', async () => {
  const { editor, start, group } = setup();
  editor.mapled = { x: 15, y: 12, scale: .7 };
  const pending = start('restored', true);
  editor.setActiveGroup(GROUP_ALL);
  await pending.finish();
  assert.deepEqual([group().x, group().y, group().scale], [15, 12, .7]);
  assert.equal(editor.activeGroup, GROUP_ALL);
});

test('inactive video respects audio without displacing the active listener or drag', async () => {
  const { editor, start, urls } = setup();
  editor.setGroupAudio('', true);
  editor.setMasterAudio(true);
  editor.setMasterVolume(.35);
  const pending = start('center');
  editor.setActiveGroup('wing');
  const wing = new Video(), center = new Video();
  editor.setMapledImage(wing);
  editor._mode = 'mapled-drag';
  editor._dragOrigin = { pointerId: 3 };
  await pending.finish(center, 'blob:center');
  assert.equal(editor._video, wing);
  assert.equal(editor._mode, 'mapled-drag');
  assert.equal(center.muted, false);
  assert.equal(center.volume, .35);
  assert.deepEqual(urls, ['blob:center']);
  editor.setActiveGroup('');
  assert.equal(editor._video, center);
});

test('stale errors are ignored and a current failure keeps the previous image', async () => {
  const { editor, start, group } = setup();
  const original = image();
  editor.setMapledImage(original);
  const stale = start('stale'), current = start('current');
  assert.equal(await stale.fail(), null);
  await assert.rejects(current.fail(), /current/);
  assert.equal(group().image, original);
  assert.equal(editor._pendingImports.size, 0);
});

test('an unused video URL is released exactly once', async t => {
  const { start, urls, editor } = setup();
  const revoke = t.mock.method(URL, 'revokeObjectURL', () => {});
  const stale = start('stale');
  editor.forgetGroup('');
  assert.equal(await stale.finish(new Video(), 'blob:late'), null);
  assert.deepEqual(urls, []);
  assert.deepEqual(revoke.mock.calls.map(c => c.arguments), [['blob:late']]);
});

test('default video decoder handles decode failure and releases its URL', async t => {
  const { editor, urls } = setup();
  const revoke = t.mock.method(URL, 'revokeObjectURL', () => {});
  t.mock.method(URL, 'createObjectURL', () => 'blob:failed');
  const video = new Video();
  globalThis.document = { createElement: () => video };
  t.after(() => { delete globalThis.document; });
  const done = importMapledFile(editor, { type: '', name: 'test.MP4' }, false, urls);
  video.dispatchEvent(new Event('error'));
  await assert.rejects(done, /Could not read video/);
  assert.deepEqual(urls, []);
  assert.deepEqual(revoke.mock.calls.map(c => c.arguments), [['blob:failed']]);
});

for (const mode of ['camera','clear','generated image','remote video']) {
  test('replacing a local source drops its saved file for '+mode,()=>{
    const { editor,group }=setup();
    const file={name:'local.png'};
    editor.setMapledImage(image(),file);
    editor.setMapledImage(image(),file,null,false,'wing');
    const media=mode==='clear'?null:mode==='generated image'?image():new Video();
    const stream=mode==='remote video'?{url:'https://example.invalid/live',kind:'url'}:null;
    editor.setMapledImage(media,null,stream);
    assert.equal(group()._sourceFile,null);
    assert.equal(group()._streamUrl,stream?.url??null);
    assert.equal(group()._streamKind,stream?.kind??null);
    assert.equal(group('wing')._sourceFile,file);
    const clone=Editor2D.cloneGroupsMap(editor.getGroupsMap());
    assert.equal(clone.get('')._sourceFile,null);
    assert.equal(clone.get('wing')._sourceFile,file);
  });
}

test('reapplying an unchanged element keeps its file or stream descriptor',()=>{
  const {editor,group}=setup();
  const file={name:'local.mp4'}, video=new Video();
  const stream={url:'https://example.invalid/feed',kind:'whep'};
  editor.setMapledImage(video,file);
  editor.setMapledImage(video);
  assert.equal(group()._sourceFile,file);
  editor.setMapledImage(video,null,stream);
  editor.setMapledImage(video);
  assert.equal(group()._sourceFile,null);
  assert.equal(group()._streamUrl,stream.url);
  assert.equal(group()._streamKind,stream.kind);
  editor.setMapledImage(video,file,stream);
  assert.equal(group()._sourceFile,file);
  assert.equal(group()._streamUrl,null);
  assert.equal(group()._streamKind,null);
});

test('clearing a group never keeps a descriptor, even if a file was passed',()=>{
  const {editor,group}=setup();
  editor.setMapledImage(null,{name:'previous.mp4'},{url:'https://example.invalid',kind:'url'});
  assert.equal(group()._sourceFile,null);
  assert.equal(group()._streamUrl,null);
  assert.equal(group()._streamKind,null);
});

for(const [name,mime] of [
  ['a.PNG','image/png'],['a.b.JpG','image/jpeg'],['a.JPEG','image/jpeg'],
  ['a.webp','image/webp'],['a.svg','image/svg+xml']
]){
  test('restore missing MIME for '+name+' without losing the saved file',async t=>{
    const {editor,urls,group}=setup();
    const file=new File(['sample'],name);
    let read;
    globalThis.FileReader=class {
      readAsDataURL(blob){read=blob;this.result='data:'+blob.type+';base64,c2FtcGxl';this.onload()}
    };
    globalThis.Image=class { set src(v){this.data=v;this.onload()} };
    t.after(()=>{delete globalThis.FileReader;delete globalThis.Image;});
    editor.mapled={x:30,y:20,scale:.5};
    const result=await importMapledFile(editor,file,true,urls);
    assert.equal(read.type,mime);
    assert.equal(await read.text(),'sample');
    assert.equal(result.data,'data:'+mime+';base64,c2FtcGxl');
    assert.equal(group()._sourceFile,file);
    assert.equal(file.type,'');
    assert.deepEqual(editor.mapled,{x:30,y:20,scale:.5});
  });
}

test('extension inference needs a real suffix and never overrides declared non-image types',async()=>{
  const {mapledImageSource}=await import('../src/mapledImport.mjs');
  for(const name of ['png','design.ai','a.constructor','a.__proto__','photo.png.txt','svg.']){
    assert.equal(mapledImageSource(new File([],name)),null);
  }
  assert.equal(mapledImageSource(new File([],'a.png',{type:'text/plain'})),null);
  const image=new File([],'a',{type:'image/png'});
  assert.equal(mapledImageSource(image),image);
});

for(const delay of ['permission','prepare'])for(const op of ['scene','forget','newer','replace','model','error','success']){
  test('camera '+delay+' / '+op,async()=>{
    const {importMapledCamera}=await import('../src/mapledImport.mjs');
    const {editor,group}=setup();
    const stops=[0,0];
    const stream={getTracks:()=>[
      {stop(){stops[0]++;throw Error('already ended')}},
      {stop(){stops[1]++}}
    ]};
    let release, pending, newer, prepared=0, applied=0;
    const gate=new Promise(r=>{release=r});
    const waiting=new Promise(r=>{pending=r});
    const video=new Video();
    video.pause=()=>{video.paused=true};
    const result=importMapledCamera(editor,'wing',async()=>{
      if(delay==='permission'){pending();await gate}
      return stream;
    },async input=>{
      prepared++;
      if(delay==='prepare'){pending();await gate}
      if(op==='error')throw Error('cannot attach');
      video.srcObject=input;
      video.paused=false;
      return video;
    },v=>{
      applied++;
      editor.setMapledImage(v,null,null,false,'wing');
    });
    // Reject quickly if the helper failed before reaching the gate.
    await Promise.race([waiting,result]);
    if(op==='scene')editor.setGroupsMap(new Map());
    if(op==='forget')editor.forgetGroup('wing');
    if(op==='newer')newer=editor.beginMapledImport('wing');
    if(op==='replace')editor.setMapledImage(image(),{name:'file'},null,false,'wing');
    if(op==='model')editor.cancelMapledImports();
    release();
    if(op==='error')await assert.rejects(result,/cannot attach/);
    else assert.equal(await result,op==='success'?video:null);
    assert.equal(applied,op==='success'?1:0);
    if(op==='success'){
      assert.equal(group('wing').image,video);
      assert.equal(video.srcObject,stream);
      assert.deepEqual(stops,[0,0]);
      editor.forgetGroup('wing');
    }else if(delay==='permission'&&op!=='error')assert.equal(prepared,0);
    assert.deepEqual(stops,[1,1]);
    assert.ok(!video.srcObject);
    if(op==='replace')assert.equal(group('wing')._sourceFile.name,'file');
    if(newer){assert.ok(newer.current());newer.finish()}
    assert.equal(editor._pendingImports.size,0);
  });
}

test('camera permission rejection leaves current media untouched and allows retry',async()=>{
  const {importMapledCamera}=await import('../src/mapledImport.mjs');
  const {editor,group}=setup();
  editor.setMapledImage(image(),{name:'keep'});
  const error=new Error('declined');
  await assert.rejects(importMapledCamera(editor,'',async()=>{throw error}),error);
  assert.equal(group()._sourceFile.name,'keep');
  assert.equal(editor._pendingImports.size,0);
});

test('camera attachment failure releases all tracks even if pause throws',async()=>{
  const {importMapledCamera}=await import('../src/mapledImport.mjs');
  const {editor}=setup();
  let stops=0;
  const stream={getTracks:()=>[{stop:()=>stops++}]};
  const video={srcObject:stream,pause(){throw Error('detached')}};
  const error=new Error('apply failed');
  await assert.rejects(importMapledCamera(editor,'wing',async()=>stream,async()=>video,
    ()=>{throw error}),error);
  assert.equal(stops,1);
  assert.equal(video.srcObject,null);
  assert.equal(editor._pendingImports.size,0);
});
