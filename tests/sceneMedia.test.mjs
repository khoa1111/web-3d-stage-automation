import test from 'node:test';
import assert from 'node:assert/strict';
import { SceneManager } from '../src/scenes.js';
import { Editor2D } from '../src/editor2d.js';

class Editor extends Editor2D { _bind(){} render(){} resize(){} }
class Clip extends EventTarget {
  constructor(src='') {
    super();
    this.src=src;
    this.paused=false;
    this.stops=this.closes=this.destroys=this.loads=0;
    this.srcObject={getTracks:()=>[{stop:()=>this.stops++}]};
    this._pc={close:()=>this.closes++};
    this._hls={destroy:()=>this.destroys++};
  }
  pause(){this.paused=true}
  removeAttribute(name){if(name==='src')this.src=''}
  load(){this.loads++}
  counts(){return [this.stops,this.closes,this.destroys,this.loads]}
}
globalThis.HTMLVideoElement=Clip;
const scene=(...clips)=>({name:'Demo',groups:new Map(clips.map((image,i)=>[String(i),{image}]))});
function setup(urls=[]){
  const editor=new Editor({getContext(){},parentElement:{}},{on(){},listGroups:()=>[]});
  return new SceneManager(editor,{containers:[],mediaUrls:urls});
}

test('project replacement releases active and background videos exactly once',()=>{
  const sm=setup(), a=new Clip('https://example.invalid/v'), b=new Clip();
  sm.setScenes([scene(a,a),scene(b,a)]);
  sm.next();sm.prev();
  assert.deepEqual(a.counts(),[0,0,0,0]);
  assert.deepEqual(b.counts(),[0,0,0,0]);
  sm.setScenes([scene(null)]);
  for(const clip of [a,b]){
    assert.deepEqual(clip.counts(),[1,1,1,1]);
    assert.equal(clip.srcObject,null);
    assert.equal(clip.src,'');
    assert.ok(clip.paused);
  }
});

test('partial replacement or deletion retains shared elements and clone URLs',t=>{
  const revoked=[];
  t.mock.method(URL,'revokeObjectURL',url=>revoked.push(url));
  const urls=['blob:a','blob:b'];
  const sm=setup(urls), a=new Clip('blob:a'), clone=new Clip('blob:a'), b=new Clip('blob:b');
  sm.setScenes([scene(a,b),scene(a,clone),scene(b)]);
  sm.removeScene(0);
  assert.deepEqual(a.counts(),[0,0,0,0]);
  assert.deepEqual(b.counts(),[0,0,0,0]);
  assert.deepEqual(revoked,[]);
  sm.setScenes([scene(clone)]);
  assert.deepEqual(clone.counts(),[0,0,0,0]);
  assert.equal(clone.src,'blob:a');
  assert.deepEqual(revoked,['blob:b']);
  assert.deepEqual(urls,['blob:a']);
  sm.setScenes([scene()]);
  assert.deepEqual(revoked,['blob:b','blob:a']);
  assert.deepEqual(urls,[]);
});

test('ignored changes and ordinary navigation never retire media',()=>{
  const sm=setup(), v=new Clip();
  sm.setScenes([scene(v)]);
  sm.setScenes([]);
  sm.setScenes(null);
  assert.equal(sm.removeScene(0),false);
  sm.go(0,true);
  assert.deepEqual(v.counts(),[0,0,0,0]);
});

test('cleanup errors do not prevent closing later resources or revoke external URLs',t=>{
  const revoked=[];
  t.mock.method(URL,'revokeObjectURL',url=>revoked.push(url));
  const sm=setup(), bad=new Clip('blob:external'), good=new Clip();
  bad.load=bad.pause=bad._pc.close=()=>{throw Error('detached')};
  sm.setScenes([scene(bad),scene(good)]);
  sm.setScenes([scene()]);
  assert.equal(bad.destroys,1);
  assert.deepEqual(good.counts(),[1,1,1,1]);
  assert.deepEqual(revoked,[]);
});

for (const removed of [0,2]) test('removing background scene '+removed+' preserves playback and pending import',()=>{
  const sm=setup(), a=new Clip(), b=new Clip(), c=new Clip();
  sm.setScenes([scene(a),scene(b),scene(c)],1);
  const current=sm.currentScene;
  const request=sm.editor.beginMapledImport('wing');
  b.paused=false;
  sm.removeScene(removed);
  assert.equal(sm.currentScene,current);
  assert.equal(b.paused,false);
  assert.ok(request.current());
  request.finish();
  assert.deepEqual((removed===0?a:c).counts(),[1,1,1,1]);
});

for (const action of ['video','image','clear','forget']) {
  test('retire last file reference on group '+action,t=>{
    const revoked=[];
    t.mock.method(URL,'revokeObjectURL',url=>revoked.push(url));
    const urls=[], sm=setup(urls), editor=sm.editor;
    const a=new Clip('blob:a'), b=new Clip('blob:b');
    editor.setMapledImage(a,null,null,true,'wing');
    urls.push(a.src,a.src);
    editor.setMapledImage(a,null,null,true,'wing');
    assert.deepEqual(a.counts(),[0,0,0,0]);
    if(action==='forget')editor.forgetGroup('wing');
    else editor.setMapledImage(action==='video'?b:action==='image'?{}:null,null,null,true,'wing');
    assert.deepEqual(a.counts(),[1,1,1,1]);
    assert.deepEqual(revoked,['blob:a']);
    assert.deepEqual(urls,[]);
    assert.deepEqual(b.counts(),[0,0,0,0]);
    if(action==='video')assert.equal(b.src,'blob:b');
  });
}

test('a clone in another scene keeps the same URL until both media are gone',t=>{
  const revoked=[];
  t.mock.method(URL,'revokeObjectURL',url=>revoked.push(url));
  const urls=['blob:file'], sm=setup(urls), a=new Clip('blob:file'), b=new Clip('blob:file');
  sm.setScenes([scene(a),scene(b)]);
  sm.editor.forgetGroup('0');
  assert.deepEqual(a.counts(),[1,1,1,1]);
  assert.deepEqual(revoked,[]);
  assert.deepEqual(urls,['blob:file']);
  sm.next();
  sm.editor.setMapledImage({},null,null,false,'0');
  assert.deepEqual(revoked,['blob:file']);
  assert.deepEqual(b.counts(),[1,1,1,1]);
  assert.deepEqual(urls,[]);
});

for(const mode of ['standalone','groups','scenes'])test('protect shared video in '+mode,t=>{
  const v=new Clip('blob:external');
  const editor=new Editor({getContext(){},parentElement:{}},{on(){},listGroups:()=>[]});
  const sm=mode==='standalone'?null:new SceneManager(editor,{containers:[]});
  if(mode==='scenes') sm.setScenes([scene(v),scene(v)]);
  else editor.setGroupsMap(scene(v,v).groups);
  v.paused=false;
  editor.setMapledImage(null,null,null,false,'0');
  assert.deepEqual(v.counts(),[0,0,0,0]);
  assert.equal(v.paused,false);
  if(mode==='scenes')sm.next();
  editor.forgetGroup(mode==='scenes'?'0':'1');
  assert.deepEqual(v.counts(),[1,1,1,1]);
  assert.equal(v.paused,true);
});
