import { getEventListeners } from 'node:events';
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

class Picture extends EventTarget { complete=false; naturalWidth=0; naturalHeight=0; }
function cloneFixture(t){
  t.mock.timers.enable({apis:['setTimeout']});
  globalThis.Image=globalThis.HTMLImageElement=Picture;
  globalThis.document={createElement(){return Object.assign(new Clip(),{readyState:0,videoWidth:0,videoHeight:0,paused:true})}};
  t.after(()=>{delete globalThis.Image;delete globalThis.HTMLImageElement;delete globalThis.document});
  const sm=setup(), e=sm.editor;
  const video=Object.assign(new Clip('blob:file'),{readyState:4,srcObject:null,_pc:null,_hls:null});
  const art=Object.assign(new Picture(),{src:'data:image/png;base64,AA==',complete:true});
  sm.setScenes([scene(video,art)]);
  const changes=[];
  e.addEventListener('mapled-changed',ev=>changes.push(ev.detail.group));
  sm.addScene();
  changes.length=0;
  const media=[...e.getGroupsMap().values()].map(g=>g.image);
  assert.notEqual(media[0],video);
  assert.notEqual(media[1],art);
  return {sm,e,changes,media};
}

for(const kind of ['video','image'])for(const op of ['ready','switch','return','replace','forget','error']){
  test('late '+kind+' on cloned scene after '+op,t=>{
    const {sm,e,changes,media}=cloneFixture(t);
    const key=kind==='video'?'0':'1', m=media[+key];
    const event=kind==='video'?'loadeddata':'load';
    if(op==='switch'||op==='return')sm.prev();
    if(op==='return')sm.next();
    if(op==='replace')e.setMapledImage(null,null,null,false,key);
    if(op==='forget')e.forgetGroup(key);
    if(op==='error')m.dispatchEvent(new Event('error'));
    t.mock.timers.tick(1);changes.length=0;
    const renders=[];
    e.render=()=>renders.push(e._mapledNaturalSize(m));
    Object.assign(m,{complete:true,naturalWidth:640,naturalHeight:320,readyState:2,videoWidth:640,videoHeight:320});
    m.dispatchEvent(new Event(event));m.dispatchEvent(new Event(event));
    t.mock.timers.tick(1);
    const current=op==='ready'||op==='return';
    assert.deepEqual(changes,current?[key]:[]);
    assert.deepEqual(renders,current?[{w:640,h:320}]:[]);
    assert.equal(getEventListeners(m,event).length,0);
    assert.equal(getEventListeners(m,'error').length,0);
  });
}

test('queued callback from a previous visit cannot consume the new listener',t=>{
  const {sm,changes,media}=cloneFixture(t);
  const [old]=getEventListeners(media[0],'loadeddata');
  sm.prev();sm.next();
  changes.length=0;
  old();
  t.mock.timers.tick(1);
  assert.deepEqual(changes,[]);
  assert.equal(getEventListeners(media[0],'loadeddata').length,1);
  media[0].readyState=2;
  media[0].dispatchEvent(new Event('loadeddata'));
  t.mock.timers.tick(1);
  assert.deepEqual(changes,['0']);
  sm.prev();sm.next();
  assert.equal(getEventListeners(media[0],'loadeddata').length,0);
});

function remoteFixture(t,kind){
  const created=[];
  globalThis.document={createElement(){
    const element=Object.assign(new Clip(),{readyState:4,_pc:null,_hls:null,srcObject:null});
    created.push(element);
    return element;
  }};
  t.after(()=>{delete globalThis.document});
  const sm=setup(),e=sm.editor;
  const url='https://example.invalid/'+kind;
  const feed=new Clip(kind==='whep'||kind==='camera'?'':kind.startsWith('hls')?'blob:media-source':url);
  feed.readyState=4;
  feed._isLive=!['mp4','hls-vod'].includes(kind);
  if(!kind.startsWith('hls'))feed._hls=null;
  if(kind!=='whep')feed._pc=null;
  if(kind!=='whep'&&kind!=='camera')feed.srcObject=null;
  e.setMapledImage(feed,null,kind==='camera'?null:{url,kind:kind==='whep'?'whep':'url'},true,'wing');
  e.setMasterVolume(.35);
  e.setGroupAudio('wing',true);
  sm.addScene();
  return {sm,e,feed,url,created};
}

for(const kind of ['whep','hls','native','hls-vod']) {
  test('clone '+kind+' keeps attached transport and independent group state',t=>{
    const {sm,e,feed,url,created}=remoteFixture(t,kind);
    assert.equal(e.getVideoFor('wing'),feed);
    assert.equal(created.length,0);
    const copy=sm.currentScene.groups.get('wing');
    assert.equal(copy._streamUrl,url);
    copy.x=765;
    e.setGroupAudio('wing',false);
    assert.ok(feed.muted);
    sm.prev();
    assert.equal(e.getVideoFor('wing'),feed);
    assert.notEqual(sm.currentScene.groups.get('wing').x,765);
    assert.equal(feed.muted,false);
    assert.equal(feed.volume,.35);
    sm.removeScene(1);
    assert.deepEqual(feed.counts(),[0,0,0,0]);
    e.forgetGroup('wing');
    assert.deepEqual(feed.counts(),kind==='whep'?[1,1,0,1]:[0,0,+kind.startsWith('hls'),1]);
  });

  test('replacement silences '+kind+' kept only by an inactive clone',t=>{
    const {sm,e,feed}=remoteFixture(t,kind);
    sm.prev();
    feed.paused=false;
    e.setMapledImage({},null,null,false,'wing');
    assert.equal(feed.paused,true);
    assert.deepEqual(feed.counts(),[0,0,0,0]);
    sm.next();
    assert.equal(e.getVideoFor('wing'),feed);
    assert.equal(feed.muted,false);
    assert.equal(feed.volume,.35);
    sm.setScenes([scene()]);
    assert.equal(feed.loads,1);
  });
}

test('ordinary remote MP4 has an independent playhead',t=>{
  const {feed,e,url}=remoteFixture(t,'mp4');
  assert.notEqual(e.getVideoFor('wing'),feed);
  assert.equal(e.getVideoFor('wing').src,url);
});
test('local camera is not attached to the copied scene',t=>{
  const {e,created}=remoteFixture(t,'camera');
  assert.equal(e.getVideoFor('wing'),null);
  assert.equal(created.length,0);
});
