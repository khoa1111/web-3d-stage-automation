import test from 'node:test';
import assert from 'node:assert/strict';
import { VideoSync } from '../src/videoSync.mjs';
import { Editor2D } from '../src/editor2d.js';
import { openMapBatch } from '../src/mapBatch.js';
import { importMapledFile } from '../src/mapledImport.mjs';

class Editor extends Editor2D {
  _bind() {}
  render() {}
  resize() {}
}

class Element extends EventTarget {
  disabled = false;
  children = [];
  append(...nodes) { this.children.push(...nodes); }
  add(node) { this.append(node); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute() {}
}
class Dialog extends Element {
  buttons = [new Element(), new Element()];
  fields = {};
  querySelector(name) { return this.fields[name] ??= new Element(); }
  querySelectorAll() { return this.buttons; }
  showModal() { this.open = true; }
  close() { this.open = false; this.onclose(); }
  remove() {}
}
class Video extends Element {
  paused = true;
  videoWidth = 400;
  videoHeight = 200;
  pause() { this.paused = true; }
}
class Picture extends Element {
  width = 400;
  height = 200;
}

function fixture(t, useSync=false) {
  globalThis.HTMLVideoElement = Video;
  const groups = ['center','wing','floor',''];
  const callbacks = {}, decoded = [], urls = [], revoked = [], calls = [], changes = [];
  const ledManager = {
    listGroups: () => groups.slice(),
    list: () => groups.map((group,i) => ({
      group, map2d: { x: i*900, y: 0, w: 800/(i+1), h: 400/(i+1), rotation: 0 }
    })),
    on: (name,fn) => { callbacks[name]=fn; }
  };
  const editor = new Editor({getContext(){},parentElement:{}},ledManager);
  const control = () => ({classList:{toggle(){},add(){},remove(){}},addEventListener(){}});
  const videoSync = useSync ? new VideoSync(editor,control,String) : {pause(){calls.push('pause')}, refresh(){calls.push('refresh')}, seek(t){calls.push(t)}};
  if(useSync)editor.addEventListener('group-changed',()=>videoSync.refresh());
  editor.setActiveGroup('floor');
  editor.setGroupAudio('floor',true);
  editor.addEventListener('group-changed',()=>changes.push(editor.activeGroup));
  const register = media => { decoded.push(media); return media; };
  const dialog = new Dialog();
  globalThis.Image = class extends Picture { constructor(){ super(); register(this); } };
  globalThis.Option = class { constructor(text,value){Object.assign(this,{text,value})} };
  globalThis.document = {
    documentElement: {lang:'en'}, body: new Element(),
    createElement: name => name==='dialog'?dialog:name==='video'?register(new Video()):new Element()
  };
  t.after(()=>{ for (const k of ['document','Image','Option','HTMLVideoElement']) delete globalThis[k]; });
  let seq=0;
  t.mock.method(URL,'createObjectURL',()=> 'blob:'+ ++seq);
  t.mock.method(URL,'revokeObjectURL',url=>revoked.push(url));
  openMapBatch({editor,ledManager,videoSync,urls,rebuild:key=>calls.push(key)});
  const input=dialog.fields.input, sound=dialog.fields['.master'], apply=dialog.buttons[1];
  const files=[{name:'center.mp4',type:'video/mp4'},{name:'wing.png',type:'image/png'}];
  function select(master='0') {
    input.files=files;
    input.onchange();
    sound.value=master;
    return dialog.fields['.map-rows'].children.map(row=>row.children[1]);
  }
  async function load(index,ok=true) {
    const media=decoded[index];
    if(!media)return;
    if(!ok)media.onerror();
    else (media.onloadeddata ?? media.onload)?.();
    await Promise.resolve();
  }
  const group=key=>editor.getGroupsMap().get(key);
  return {editor,videoSync,urls,revoked,calls,changes,decoded,files,select,load,group,
    dialog,apply,sound,groups,callbacks,run:()=>apply.onclick()};
}

for(const mode of ['keep','none','0','1'])test('batch assigns by group with audio '+mode,async t=>{
  const x=fixture(t);
  x.files[1]={name:'wing.webm',type:'video/webm'};
  x.select(mode);
  const done=x.run();
  await x.load(0);
  assert.deepEqual(x.calls,[]);
  await x.load(1);await done;
  assert.deepEqual(x.calls,['pause','center','refresh',0]);
  assert.deepEqual(x.changes,['center']);
  assert.deepEqual(x.urls,['blob:1','blob:2']);
  assert.equal(x.editor.getGroupAudio('floor'),mode==='keep');
  for(const [i,key] of ['center','wing'].entries()){
    const g=x.group(key);
    assert.equal(g._sourceFile,x.files[i]);
    assert.equal(g.image.muted,mode!==String(i));
    assert.deepEqual([g.x,g.y,g.scale],[900*i,0,2/(i+1)]);
  }
  assert.equal(x.editor._video,x.decoded[0]);
  assert.equal(x.dialog.open,false);
});

for(const mode of ['model','scene','roundtrip','forget','remove and recreate','direct','pending single','rename']){
  test('an outdated batch cannot touch media, sound or playback after '+mode,async t=>{
    const x=fixture(t),e=x.editor;
    x.select();
    const done=x.run();
    await x.load(0);
    const scene=e.getGroupsMap();
    let finish,single;
    if(mode==='model')e.cancelMapledImports();
    if(mode==='scene'||mode==='roundtrip')e.setGroupsMap(new Map());
    if(mode==='roundtrip')e.setGroupsMap(scene);
    if(mode==='forget')e.forgetGroup('wing');
    if(mode==='remove and recreate'){
      x.groups.splice(1,1);x.callbacks.change();x.groups.splice(1,0,'wing');x.callbacks.change();
    }
    if(mode==='direct')e.setMapledImage(new Picture(),{name:'new'},null,false,'wing');
    if(mode==='pending single'){
      e.setActiveGroup('wing');
      single=importMapledFile(e,{name:'new'},false,x.urls,()=>new Promise(r=>{finish=r}));
    }
    if(mode==='rename')x.groups[1]='new';
    const active=e.activeGroup;
    await x.load(1);await done;
    if(single){finish({media:new Picture()});await single;}
    assert.deepEqual(x.calls,[]);
    assert.equal(e.activeGroup,active);
    assert.equal(x.group('center')?.image,undefined);
    if(single||mode==='direct')assert.equal(x.group('wing')._sourceFile.name,'new');
    if(mode!=='scene')assert.ok(e.getGroupAudio('floor'));
    assert.deepEqual(x.revoked,['blob:1','blob:2']);
    assert.deepEqual(x.urls,[]);
    assert.equal(x.dialog.open,true);
    assert.ok(x.dialog.fields['[role=status]'].textContent);
    assert.equal(e._pendingImports.size,0);
  });
}

test('opening the dialog does not reserve groups, a model change before Apply cancels it',async t=>{
  const x=fixture(t);
  x.select();
  assert.equal(x.editor._pendingImports.size,0);
  x.editor.cancelMapledImports();
  const done=x.run();
  await x.load(0);await x.load(1);await done;
  assert.equal(x.decoded.length,0);
  assert.deepEqual(x.calls,[]);
});

test('batch stops after the first stale file and leaves the newer request usable',async t=>{
  const x=fixture(t);
  x.select();
  const done=x.run();
  x.editor.setActiveGroup('wing');
  const newer=x.editor.beginMapledImport();
  await x.load(0);await x.load(1);await done;
  assert.equal(newer.current(),true);
  assert.equal(x.decoded.length,1);
  assert.deepEqual(x.revoked,['blob:1']);
  newer.finish();
  assert.equal(x.editor._pendingImports.size,0);
});

test('a batch supersedes older file reads only for its own groups',async t=>{
  const x=fixture(t);
  const floor=x.editor.beginMapledImport();
  x.editor.setActiveGroup('wing');
  const wing=x.editor.beginMapledImport();
  x.select();
  const done=x.run();
  const oldStillCurrent=wing.current();
  wing.finish();
  await x.load(0);await x.load(1);await done;
  assert.equal(oldStillCurrent,false);
  assert.equal(floor.current(),true);
  assert.equal(x.group('wing')._sourceFile,x.files[1]);
  assert.deepEqual(x.revoked,['blob:2']);
  floor.finish();
  assert.equal(x.editor._pendingImports.size,0);
});

test('a decode error releases both files, and retry retains the assigned video',async t=>{
  const x=fixture(t);
  x.select();
  let done=x.run();
  await x.load(0);await x.load(1,false);await done;
  assert.deepEqual(x.revoked,['blob:1','blob:2']);
  assert.equal(x.editor._pendingImports.size,0);
  assert.equal(x.editor.getGroupAudio('floor'),true);
  assert.deepEqual(x.calls,[]);
  done=x.run();
  await x.load(2);await x.load(3);await done;
  assert.deepEqual(x.revoked,['blob:1','blob:2','blob:4']);
  assert.deepEqual(x.urls,['blob:3']);
  assert.equal(x.dialog.open,false);
  assert.equal(x.editor._pendingImports.size,0);
});

test('file extension fallback, empty group and named group share one transport',async t=>{
  const x=fixture(t);
  x.files[0]={name:'clip.MP4',type:''};
  x.files[1]=new File(['wing'],'wing.png');
  const picks=x.select();
  picks[0].value='3';
  picks[0].onchange();
  const done=x.run();
  await x.load(0);await x.load(1);await done;
  assert.ok(x.sound.children.some(option=>option.value==='0'));
  assert.equal(URL.createObjectURL.mock.calls[1].arguments[0].type,'image/png');
  assert.equal(x.editor.activeGroup,'');
  assert.equal(x.group('').image.muted,false);
  assert.equal(x.group('wing')._sourceFile,x.files[1]);
  assert.deepEqual(x.calls,['pause','','refresh',0]);
});

test('duplicate assignments do not interrupt another pending import',async t=>{
  const x=fixture(t);
  x.editor.setActiveGroup('center');
  const original=x.editor.beginMapledImport();
  const picks=x.select();
  picks[1].value='0';
  await x.run();
  assert.ok(x.apply.disabled&&original.current());
  original.finish();
  assert.equal(x.decoded.length,0);
});

test('removing and recreating ungrouped LEDs invalidates a pending batch',async t=>{
  const x=fixture(t);
  const picks=x.select();
  picks[0].value='3';
  const done=x.run();
  await x.load(0);
  x.groups.pop();x.callbacks.change();
  x.groups.push('');x.callbacks.change();
  await x.load(1);await done;
  assert.deepEqual(x.calls,[]);
  assert.deepEqual(x.revoked,['blob:1','blob:2']);
});

test('a decoder timeout cannot leave group reservations or object URLs',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const x=fixture(t);
  x.select();
  const done=x.run();
  t.mock.timers.tick(30001);
  await done;
  assert.deepEqual(x.revoked,['blob:1']);
  assert.equal(x.editor._pendingImports.size,0);
  assert.deepEqual(x.calls,[]);
  assert.equal(x.apply.disabled,false);
});

test('real VideoSync resets two decoded clips and respects master volume and mute',async t=>{
  const x=fixture(t,true);
  x.editor.setMasterVolume(.35);
  x.files[1]={name:'wing.mp4',type:'video/mp4'};
  x.select('1');
  const done=x.run();
  for (let i=0;i<2;i++){
    Object.assign(x.decoded[i],{currentTime:2,duration:i?3:6});
    await x.load(i);
  }
  await done;
  assert.deepEqual(x.videoSync.videos,x.decoded);
  assert.equal(x.videoSync.duration(),6);
  assert.deepEqual(x.decoded.map(v=>[v.paused,v.currentTime,v.volume,v.muted]),
    [[true,0,.35,true],[true,0,.35,false]]);
  x.editor.setMasterAudio(false);
  assert.ok(x.decoded.every(v=>v.muted));
  x.videoSync.seek(4);
  assert.equal(x.decoded[0].currentTime,4);
  assert.equal(x.decoded[1].currentTime,2.99);
});

for(const action of ['button','escape','close','before close event','scene','superseded','group removed'])
for(const index of [0,1]){
  test('stop pending batch at file '+index+' on '+action,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const x=fixture(t);
    x.select();
    const done=x.run();
    if(index)await x.load(0);
    const el=x.decoded[index];
    const late=el.onloadeddata ?? el.onload;
    const editor=x.editor;
    let replacement;
    if(action==='button'){
      assert.equal(x.dialog.buttons[0].disabled,false);
      x.dialog.buttons[0].onclick();
    }
    if(action==='escape'){
      let blocked=false;
      x.dialog.oncancel({preventDefault(){blocked=true}});
      assert.equal(blocked,false);
      x.dialog.close();
    }
    if(action==='close')x.dialog.close();
    if(action==='before close event'){
      x.dialog.open=false;
      late();
    }
    if(action==='scene')editor.cancelMapledImports();
    if(action==='superseded')replacement=editor.beginMapledImport('center');
    if(action==='group removed'){x.groups.splice(1,1);x.callbacks.change();}
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(editor._pendingImports.size,replacement?1:0);
    if(replacement){assert.ok(replacement.current());replacement.finish();}
    assert.deepEqual(x.revoked,index?['blob:1','blob:2']:['blob:1']);
    assert.equal(el.onloadeddata,null);
    assert.equal(el.onload,null);
    assert.equal(el.onerror,null);
    late();
    t.mock.timers.tick(30001);
    await done;
    assert.equal(x.decoded.length,index+1);
    assert.equal(x.revoked.length,index+1);
    assert.deepEqual(x.urls,[]);
    assert.deepEqual(x.calls,[]);
    assert.equal(editor.getGroupAudio('floor'),true);
    assert.equal(editor.activeGroup,'floor');
  });
}

test('cancel in the microtask gap after the last video decodes releases both videos',async t=>{
  const x=fixture(t);
  x.files[1]={name:'wing.webm',type:'video/webm'};
  x.select('1');
  const done=x.run();
  await x.load(0);
  const freed=[];
  for(const el of x.decoded){
    el.removeAttribute=name=>{if(name==='src')delete el.src};
    el.load=()=>freed.push(el);
  }
  x.decoded[1].onloadeddata();
  x.dialog.buttons[0].onclick();
  await done;
  assert.deepEqual(freed,x.decoded);
  assert.deepEqual(x.revoked,['blob:1','blob:2']);
  assert.deepEqual(x.calls,[]);
  assert.equal(x.editor._pendingImports.size,0);
});

test('a rejected src assignment releases its handlers and allows a new attempt',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const x=fixture(t);
  x.select();
  Object.defineProperty(Video.prototype,'src',{configurable:true,set(){throw Error('unsupported')}});
  try {await x.run();} finally {delete Video.prototype.src;}
  const bad=x.decoded[0];
  assert.equal(bad.onloadeddata,null);
  assert.equal(bad.onerror,null);
  assert.deepEqual(x.revoked,['blob:1']);
  assert.equal(x.editor._pendingImports.size,0);
  const retry=x.run();
  await x.load(1);await x.load(2);
  await retry;
  t.mock.timers.tick(30001);
  assert.deepEqual(x.urls,['blob:2']);
  assert.deepEqual(x.revoked,['blob:1','blob:3']);
  assert.equal(x.group('center').image,x.decoded[1]);
});
