import test from 'node:test';
import assert from 'node:assert/strict';
import { SectionsManager } from '../src/sectionsManager.js';
import { Editor2D } from '../src/editor2d.js';
import { importMapledFile } from '../src/mapledImport.mjs';

globalThis.HTMLVideoElement=class extends EventTarget {};
class Editor extends Editor2D {
  _bind(){}
  render(){}
  resize(){}
}

function fixture(multi) {
  const editor=new Editor({getContext(){},parentElement:{}},{on(){},list:()=>[],listGroups:()=>['','wing']});
  const loads=[],navigation=[],streams=[];
  const scenes=multi?{
    setScenes(list,i){this.scenes=list;this.go(i)},
    go(i){navigation.push(i);editor.setGroupsMap(this.scenes[i].groups)}
  }:null;
  const hooks={
    getScenes:()=>scenes,
    loadMapledFromFile(file){
      loads.push(file.name);
      return importMapledFile(editor,file,true,[],async()=>({media:{name:file.name}}));
    },
    loadMapledFromUrl(name){streams.push(name)}
  };
  const store=Object.assign(Object.create(SectionsManager.prototype),{editor,_hooks:hooks});
  const entry=(name,group,scene=0)=>({name,scene,group,type:'image/png',data:new Blob([name])});
  const entries=[entry('one',''),entry('two','wing')];
  const snap={
    view:{activeGroup:'wing'},activeScene:multi?1:0,
    scenes:[{groups:{'':{scale:3},wing:{scale:2}}}],
    assets:{media:{a:entries[0],b:entries[1]}}
  };
  if(multi){
    snap.scenes.push({groups:{'':{scale:4}}});
    snap.assets.media.c=entry('three','',1);
  }
  return {editor,loads,navigation,streams,store,entries,snap,scenes};
}

for(const multi of [false,true]){
  test('restore '+(multi?'multiple scenes':'legacy media')+' with the active scene last',async()=>{
    const {store,editor,loads,scenes,snap}=fixture(multi);
    if(!multi)delete snap.scenes;
    await store._restoreScenes(snap);
    assert.deepEqual(loads,multi?['one','two','three']:['one','two']);
    assert.equal(editor.activeGroup,'wing');
    assert.equal(editor.getGroupsMap().get('')._sourceFile.name,multi?'three':'one');
    if(multi){
      assert.equal(scenes.scenes[0].groups.get('wing').scale,2);
      assert.equal(editor.getGroupsMap().get('').scale,4);
    }
  });

  for(const phase of ['fetch','blob','decode'])test('abandon obsolete restore at '+phase+', multi='+multi,async()=>{
    const {store,editor,loads,navigation,streams,snap}=fixture(multi);
    snap.scenes[0].groups.camera={streamUrl:'https://example.invalid/feed'};
    const next=new Map();
    function swap(){editor.setGroupsMap(next);editor.setActiveGroup('fresh')}
    if(phase==='decode'){
      store._hooks.loadMapledFromFile=async file=>{loads.push(file.name);swap()};
    }else{
      store._fetchAssetWithRetry=async data=>{
        if(phase==='fetch')swap();
        return {async blob(){if(phase==='blob')swap();return data}};
      };
    }
    await store._restoreScenes(snap);
    assert.deepEqual(loads,phase==='decode'?['one']:[]);
    assert.equal(editor.getGroupsMap(),next);
    assert.equal(next.size,0);
    assert.equal(editor.activeGroup,'fresh');
    assert.deepEqual(streams,[]);
    assert.deepEqual(navigation,multi?[1,0]:[]);
    assert.equal(editor._pendingImports.size,0);
  });
}

for(const group of ['','wing'])test('a newer assignment wins during the first fetch for '+(group||'ungrouped'),async()=>{
  const {store,editor,entries,loads}=fixture(false);
  const restoring=store._restoreGroupMedia(entries);
  editor.setMapledImage({},{name:'new'},null,false,group);
  await restoring;
  assert.equal(editor.getGroupsMap().get(group)._sourceFile.name,'new');
  assert.deepEqual(loads,group?['one']:['two']);
  assert.equal(editor._pendingImports.size,0);
});

test('a newer import that is still decoding retains its reservation',async()=>{
  const {store,editor,entries}=fixture(false);
  const restoring=store._restoreGroupMedia(entries);
  const newer=editor.beginMapledImport('wing');
  await restoring;
  assert.ok(newer.current());
  newer.finish();
  assert.equal(editor._pendingImports.size,0);
});

test('a failed fetch releases its reservation and lets the next group load',async t=>{
  const {store,editor,entries,loads}=fixture(false);
  const warning=t.mock.method(console,'warn',()=>{});
  store._fetchAssetWithRetry=async data=>data===entries[0].data?null:{blob:async()=>data};
  await store._restoreGroupMedia(entries);
  assert.equal(warning.mock.callCount(),1);
  assert.deepEqual(loads,['two']);
  assert.equal(editor._pendingImports.size,0);
});

test('selection listeners cannot redirect a restored file to another group',async()=>{
  const {store,editor,entries,loads}=fixture(false);
  editor.addEventListener('group-changed',()=>editor.setActiveGroup('newer'),{once:true});
  await store._restoreGroupMedia(entries);
  assert.deepEqual(loads,['one']);
  assert.equal(editor.getGroupsMap().has('newer'),false);
});

test('duplicate saved keys use only the last entry',async()=>{
  const {store,editor,entries,loads}=fixture(false);
  await store._restoreGroupMedia([...entries,{...entries[0],name:'last'}]);
  assert.deepEqual(loads,['two','last']);
  assert.equal(editor.getGroupsMap().get('')._sourceFile.name,'last');
  assert.equal(editor._pendingImports.size,0);
});

test('scene round trip cancels even with the original media map',async()=>{
  const {store,editor,entries,loads}=fixture(false);
  const original=editor.getGroupsMap();
  const restoring=store._restoreGroupMedia(entries);
  editor.setGroupsMap(new Map());
  editor.setGroupsMap(original);
  await restoring;
  assert.deepEqual(loads,[]);
  assert.equal(editor._pendingImports.size,0);
});

test('do not reconnect the remaining streams or navigate after a switch',async()=>{
  const {store,snap,editor,streams,navigation}=fixture(true);
  snap.scenes[0].groups={a:{streamUrl:'first'},b:{streamUrl:'second'}};
  store._hooks.loadMapledFromUrl=name=>{
    streams.push(name);
    editor.setGroupsMap(new Map());
    editor.setActiveGroup('fresh');
  };
  await store._restoreScenes(snap);
  assert.deepEqual(streams,['a']);
  assert.deepEqual(navigation,[1,0]);
  assert.equal(editor.activeGroup,'fresh');
});

test('an interrupted restore cannot clear the newer undo history',async()=>{
  const {store,snap,editor}=fixture(true);
  let cleared=false;
  store.undo={pushSnapshot(){},clear(){cleared=true}};
  store._apply=()=>{};
  store._currentModelCovers=()=>true;
  store._fetchAssetWithRetry=async data=>{
    editor.cancelMapledImports();
    return {blob:async()=>data};
  };
  await store._applyWithModel(snap,'synthetic.fsp');
  assert.equal(cleared,false);
});

for(const phase of ['fetch','earlier stream'])test('do not reconnect over a newer mapLED assignment during '+phase, async()=>{
  const {editor,store,snap,streams}=fixture(true);
  snap.scenes[0].groups.aux={streamUrl:'first'};
  snap.scenes[0].groups.live={streamUrl:'second'};
  const replace=()=>editor.setMapledImage({}, {name:'newer'},null,false,'live');
  if(phase==='fetch'){
    store._fetchAssetWithRetry=async data=>{replace();return {blob:async()=>data}};
  }else{
    store._hooks.loadMapledFromUrl=async name=>{streams.push(name);replace()};
  }
  await store._restoreScenes(snap);
  assert.deepEqual(streams,['aux']);
  assert.equal(editor._pendingImports.size,0);
});

test('stream restore does not steal an in-flight local import', async()=>{
  const {editor,store,snap,streams}=fixture(false);
  snap.scenes[0].groups.live={streamUrl:'late'};
  const task=store._restoreScenes(snap);
  const newer=editor.beginMapledImport('live');
  await task;
  assert.deepEqual(streams,[]);
  assert.ok(newer.current());
  newer.finish();
  assert.equal(editor._pendingImports.size,0);
});

test('legacy group with both a stream and a stale file uses the stream once',async()=>{
  const {store,snap,streams,loads,editor}=fixture(false);
  snap.scenes[0].groups.wing.streamUrl='https://example.invalid/whep';
  await store._restoreScenes(snap);
  assert.deepEqual(streams,['wing']);
  assert.deepEqual(loads,['one']);
  assert.equal(editor._pendingImports.size,0);
});
