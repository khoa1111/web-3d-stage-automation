import { i18n } from '../src/i18n.js';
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

const flush = () => new Promise(resolve => setImmediate(resolve));

for (const phase of ['headers','body','backoff','data']) {
  for (const action of ['scene','replace','pending']) {
    test('cancel obsolete media during '+phase+' on '+action,async t=>{
      t.mock.timers.enable({apis:['setTimeout']});
      const {store,editor,entries,loads}=fixture(false);
      entries[0].data=phase==='data'?'data:image/png;base64,WA==':'/test/asset';
      let signal, calls=0, waiting=false;
      const warning=t.mock.method(console,'warn',()=>{});
      t.mock.method(globalThis,'fetch',async (url,options)=>{
        calls++;
        signal=options?.signal;
        const wait=()=>new Promise((_,reject)=>{
          waiting=true;
          signal?.addEventListener('abort',()=>reject(signal.reason),{once:true});
        });
        if(phase==='backoff')return {ok:false,status:404};
        if(phase==='body')return {ok:true,blob:wait};
        return wait();
      });
      const task=store._restoreGroupMedia(entries);
      await flush();
      assert.equal(waiting,phase!=='backoff');
      let newer;
      if(action==='scene')editor.setGroupsMap(new Map());
      if(action==='replace')editor.setMapledImage({},{name:'fresh'});
      if(action==='pending')newer=editor.beginMapledImport('');
      assert.equal(signal?.aborted,true);
      assert.equal(await Promise.race([task,flush().then(()=>'pending')]),action!=='scene');
      t.mock.timers.tick(10000);
      await flush();
      assert.equal(calls,1);
      assert.deepEqual(loads,action==='scene'?[]:['two']);
      if(newer){assert.ok(newer.current());newer.finish()}
      if(action==='replace')assert.equal(editor.getGroupsMap().get('')._sourceFile.name,'fresh');
      assert.equal(warning.mock.callCount(),0);
      assert.equal(editor._pendingImports.size,0);
    });
  }
}

test('replacing a queued group leaves the active download and its retry intact',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {store,editor,entries,loads}=fixture(false);
  const calls=[];
  for(const e of entries)e.data='/test/'+e.name;
  t.mock.method(globalThis,'fetch',async(url,{signal,cache})=>{
    calls.push({url,signal,cache});
    if(calls.length===1)return {ok:false,status:503};
    return {ok:true,blob:async()=>new Blob(['ok'])};
  });
  const task=store._restoreGroupMedia(entries);
  await flush();
  editor.setMapledImage({},{name:'fresh'},null,false,'wing');
  assert.equal(calls[0].signal?.aborted,false);
  t.mock.timers.tick(399);
  await flush();
  assert.equal(calls.length,1);
  t.mock.timers.tick(1);
  assert.equal(await task,true);
  assert.deepEqual(calls.map(c=>c.url),['/test/one','/test/one']);
  assert.ok(calls.every(c=>c.cache==='no-store'));
  assert.deepEqual(loads,['one']);
  assert.equal(editor.getGroupsMap().get('wing')._sourceFile.name,'fresh');
  assert.equal(editor._pendingImports.size,0);
});

test('a pre-cancelled request never fetches an asset',async t=>{
  const {store}=fixture(false);
  const fetch=t.mock.method(globalThis,'fetch',async()=>({ok:true}));
  const controller=new AbortController();
  controller.abort();
  for(const url of [new Blob(['x']),'data:text/plain,x','/test/asset'])
    assert.equal(await store._fetchAssetWithRetry(url,5,controller.signal),null);
  assert.equal(fetch.mock.callCount(),0);
});

test('model loads still retry with the original schedule without a signal',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {store}=fixture(false);
  let calls=0,loaded;
  store._hooks.loadModelFromFile=file=>{loaded=file};
  t.mock.method(globalThis,'fetch',async()=>{
    calls++;
    if(calls===1)throw Error('network');
    if(calls<5)return {ok:false,status:calls===2?404:500};
    return {ok:true,blob:async()=>new Blob(['model'])};
  });
  const task=store._loadEmbeddedModel({name:'test.glb',data:'/test/mesh'});
  for(const ms of [400,800,1600,3000]){
    await flush();
    const before=calls;
    t.mock.timers.tick(ms-1);await flush();
    assert.equal(calls,before);
    t.mock.timers.tick(1);await flush();
    assert.equal(calls,before+1);
  }
  await task;
  assert.equal(loaded.name,'test.glb');
  assert.equal(await loaded.text(),'model');
});

test('embedded media retain their bytes and never need network retries',async()=>{
  const {store}=fixture(false);
  const {signal}=new AbortController();
  const data=await store._fetchAssetWithRetry('data:text/plain;base64,bWFw',5,signal);
  assert.equal(await data.text(),'map');
  const original=new Blob(['video']);
  const local=await store._fetchAssetWithRetry(original,5,signal);
  assert.equal(await local.blob(),original);
});

for(const status of [400,403,410]){
  test('permanent HTTP '+status+' lets the next group load without retry',async t=>{
    const {entries,store,loads,editor}=fixture(false);
    entries[0].data='/test/bad';
    const warning=t.mock.method(console,'warn',()=>{});
    const fetch=t.mock.method(globalThis,'fetch',async()=>({ok:false,status}));
    assert.equal(await store._restoreGroupMedia(entries),true);
    assert.equal(fetch.mock.callCount(),1);
    assert.equal(warning.mock.callCount(),1);
    assert.deepEqual(loads,['two']);
    assert.equal(editor._pendingImports.size,0);
  });
}

test('a genuine decode failure still reports a warning after the fetch hands off',async t=>{
  const {entries,store,loads,editor}=fixture(false);
  const warning=t.mock.method(console,'warn',()=>{});
  const load=store._hooks.loadMapledFromFile;
  store._hooks.loadMapledFromFile=file=>file.name==='one'
    ?importMapledFile(editor,file,true,[],async()=>{throw Error('bad decode')})
    :load(file);
  assert.equal(await store._restoreGroupMedia(entries),true);
  assert.equal(warning.mock.callCount(),1);
  assert.match(warning.mock.calls[0].arguments[1].message,/bad decode/);
  assert.deepEqual(loads,['two']);
});

function openFixture(t,lang='en') {
  t.mock.timers.enable({apis:['setTimeout']});
  const x=fixture(true), notes=[];
  const prior=globalThis.document, original=i18n.lang;
  globalThis.document={
    getElementById:()=>({appendChild:el=>notes.push([el.className,el.textContent])}),
    createElement:()=>({dataset:{}})
  };
  i18n.lang=lang;
  t.after(()=>{i18n.lang=original;globalThis.document=prior});
  t.mock.method(console,'warn',()=>{});
  x.store.undo={pushSnapshot(){},clear(){}};
  x.store._apply=()=>{};
  x.store._currentModelCovers=()=>true;
  return {...x,notes,open:()=>x.store._applyWithModel(x.snap,'demo.fsp')};
}

for(const lang of ['vi','en']){
  for(const phase of ['fetch','body','decode','stream']){
    test('one partial restore warning for '+phase+' in '+lang,async t=>{
      const {store,snap,notes,open,scenes,entries,navigation}=openFixture(t,lang);
      const error=()=>{throw Error('private detail /asset/123')};
      if(phase==='stream'){
        snap.scenes[0].groups.wing.streamUrl='https://example.invalid/feed';
        store._hooks.loadMapledFromUrl=error;
      }else if(phase==='decode'){
        const load=store._hooks.loadMapledFromFile;
        store._hooks.loadMapledFromFile=file=>file.name==='two'?error():load(file);
      }else{
        store._fetchAssetWithRetry=async data=>data!==entries[1].data
          ?{blob:async()=>data}:phase==='body'?{blob:error}:null;
      }
      await open();
      assert.equal(notes.length,1);
      assert.equal(notes[0][0],'toast warn');
      assert.match(notes[0][1],lang==='vi'?/cảnh 1/i:/scene 1/i);
      assert.match(notes[0][1],/wing/);
      assert.doesNotMatch(notes[0][1],/private|asset|example.invalid/);
      assert.equal(scenes.scenes[0].groups.get('')._sourceFile.name,'one');
      assert.equal(scenes.scenes[1].groups.get('')._sourceFile.name,'three');
      assert.equal(navigation.at(-1),1);
    });
  }
}

test('combine missing files and streams in restore order and reset for the next open',async t=>{
  const {store,snap,notes,open}=openFixture(t);
  snap.activeScene=0;
  snap.scenes[0].groups.stream={streamUrl:'missing'};
  store._hooks.loadMapledFromUrl=async()=>{throw Error('offline')};
  const fetch=store._fetchAssetWithRetry;
  store._fetchAssetWithRetry=async()=>null;
  await open();
  assert.equal(notes.length,1);
  assert.equal(notes[0][0],'toast warn');
  assert.match(notes[0][1],/4.*scene 2.*Ungrouped/i);
  store._fetchAssetWithRetry=fetch;
  delete snap.scenes[0].groups.stream;
  await open();
  assert.deepEqual(notes.map(n=>n[0]),['toast warn','toast success']);
});

test('cancelling after a failed file leaves no warning on the next scene',async t=>{
  const {store,notes,open,editor}=openFixture(t);
  let calls=0;
  store._fetchAssetWithRetry=async()=>{
    if(++calls===2)editor.setGroupsMap(new Map());
    return null;
  };
  await open();
  assert.deepEqual(notes,[]);
});

test('superseding a pending group does not flag a partial restore',async t=>{
  const {store,editor,open,notes}=openFixture(t);
  let once=true;
  store._fetchAssetWithRetry=async data=>{
    if(once){once=false;editor.setMapledImage({},{name:'manual'},null,false,'wing')}
    return {blob:async()=>data};
  };
  await open();
  assert.deepEqual(notes.map(n=>n[0]),['toast success']);
});

for(const result of ['partial','interrupted','model error','ok']){
  test('shared project reports '+result,async t=>{
    const {store,snap,notes,editor}=openFixture(t);
    t.mock.method(console,'error',()=>{});
    t.mock.method(globalThis,'fetch',async()=>({ok:true,json:async()=>({project:snap})}));
    if(result==='model error'){
      snap.assets.model={name:'demo.glb'};
      store._loadEmbeddedModel=async()=>{throw Error('missing model')};
    }
    if(result==='partial')store._fetchAssetWithRetry=async()=>null;
    if(result==='interrupted')store._fetchAssetWithRetry=async()=>{editor.cancelMapledImports();return null};
    assert.equal(await store.loadFromServer('demo'),['partial','ok'].includes(result));
    const expected={'partial':['toast warn'],'interrupted':[],'model error':['toast error'],ok:['toast success']};
    assert.deepEqual(notes.map(n=>n[0]),expected[result]);
  });
}

for (const multi of [false,true]) {
  test('one playback handoff after the selected scene finishes, multi='+multi,async()=>{
    const {store,editor,snap,loads}=fixture(multi);
    snap.scenes[snap.activeScene].groups.camera={streamUrl:'https://example.invalid/feed'};
    const starts=[];
    store._hooks.loadMapledFromFile=file=>{loads.push(file.name);return {name:file.name}};
    store._hooks.loadMapledFromUrl=key=>{loads.push(key);return {name:key}};
    store._hooks.playRestored=videos=>{
      assert.equal(editor.activeGroup,'wing');
      starts.push([...videos].map(v=>v.name));
      assert.equal(loads.at(-1),'camera');
    };
    assert.equal(await store._restoreScenes(snap),true);
    assert.deepEqual(starts,[multi?['three','camera']:['one','two','camera']]);
  });

  test('no playback after cancellation during final group selection, multi='+multi,async()=>{
    const {store,editor,snap}=fixture(multi);
    snap.view.activeGroup='final';
    const select=editor.setActiveGroup.bind(editor);
    editor.setActiveGroup=key=>{
      select(key);
      if(key==='final')editor.cancelMapledImports();
    };
    store._hooks.playRestored=()=>assert.fail('obsolete scene');
    assert.equal(await store._restoreScenes(snap),false);
  });
}

for (const multi of [false,true]) {
  test('playback override survives later sources but expires on the next restore, multi='+multi,async()=>{
    const {store,snap,loads}=fixture(multi);
    let revision=0, starts=0;
    store._hooks.capturePlaybackIntent=()=>{
      const saved=revision;
      return ()=>saved===revision;
    };
    store._hooks.playRestored=()=>starts++;
    const load=store._hooks.loadMapledFromFile;
    store._hooks.loadMapledFromFile=async file=>{
      const media=await load(file);
      if(loads.length===1)revision++;
      return media;
    };
    assert.equal(await store._restoreScenes(snap),true);
    assert.deepEqual(loads,multi?['one','two','three']:['one','two']);
    assert.equal(starts,0);
    assert.equal(await store._restoreScenes(snap),true);
    assert.equal(starts,1);
  });
}

test('only a new selected-scene source can join during a user-started restore',async()=>{
  const {store,snap}=fixture(true);
  snap.scenes[0].groups.other={streamUrl:'https://example.invalid/inactive'};
  snap.scenes[1].groups.wing={streamUrl:'https://example.invalid/active'};
  let changed=false;
  store._hooks.capturePlaybackIntent=()=>()=>!changed;
  store._hooks.loadMapledFromUrl=name=>({name});
  const load=store._hooks.loadMapledFromFile;
  store._hooks.loadMapledFromFile=async file=>{
    const media=await load(file);
    changed=true;
    return media;
  };
  const joined=[];
  store._hooks.joinRestored=(video,restored)=>joined.push([video.name,[...restored].map(v=>v.name)]);
  store._hooks.playRestored=()=>assert.fail('unexpected automatic start');
  assert.ok(await store._restoreScenes(snap));
  assert.deepEqual(joined,[['wing',['three','wing']]]);
});

function interruptedBody() {
  return new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([7,8])); },
    pull(controller) { controller.error(new TypeError('connection lost')); },
  }));
}

for (const outcome of ['recover','exhaust','replace','scene']) {
  test('interrupted mapLED response body: '+outcome,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const {store,editor,entries,loads}=fixture(false);
    entries[0].data='/test/wing-video';
    const warnings=t.mock.method(console,'warn',()=>{});
    const failed=[];
    let calls=0;
    t.mock.method(globalThis,'fetch',async(url,{cache})=>{
      assert.equal(url,entries[0].data);
      assert.equal(cache,'no-store');
      calls++;
      if(calls===2)return new Response(null,{status:503});
      if(calls===3)throw new TypeError('offline');
      if(calls===5&&outcome==='recover')return new Response('complete');
      return interruptedBody();
    });
    const task=store._restoreGroupMedia(entries,undefined,key=>failed.push(key));
    await flush();
    if(outcome==='replace'||outcome==='scene'){
      if(outcome==='replace')editor.setMapledImage({},{name:'override'});
      else editor.setGroupsMap(new Map());
      t.mock.timers.tick(10000);
      assert.equal(await task,outcome==='replace');
      assert.equal(calls,1);
      assert.deepEqual(loads,outcome==='replace'?['two']:[]);
      assert.deepEqual(failed,[]);
      assert.equal(warnings.mock.callCount(),0);
    }else{
      for(const [i,delay] of [400,800,1600,3000].entries()){
        t.mock.timers.tick(delay-1);await flush();
        assert.equal(calls,i+1);
        t.mock.timers.tick(1);await flush();
        assert.equal(calls,i+2);
      }
      assert.equal(await task,true);
      assert.equal(calls,5);
      assert.deepEqual(failed,outcome==='recover'?[]:['']);
      assert.deepEqual(loads,outcome==='recover'?['one','two']:['two']);
      assert.equal(warnings.mock.callCount(),failed.length);
      if(outcome==='recover')assert.equal(await editor.getGroupsMap().get('')._sourceFile.text(),'complete');
    }
    assert.equal(editor._pendingImports.size,0);
  });
}

test('model body retry passes only complete bytes to the loader',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {store}=fixture(false);
  const models=[];
  store._hooks.loadModelFromFile=file=>models.push(file);
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>++calls===1?interruptedBody():new Response('mesh'));
  const task=store._loadEmbeddedModel({name:'mesh.glb',data:'/test/glb'}).catch(err=>err);
  await flush();
  assert.equal(models.length,0);
  t.mock.timers.tick(400);
  assert.equal(await task,undefined);
  assert.equal(calls,2);
  assert.equal(models.length,1);
  assert.equal(await models[0].text(),'mesh');
});

test('a cancelled body that resolves late is discarded without another request',async t=>{
  const {store}=fixture(false);
  const controller=new AbortController();
  let reads=0;
  const fetch=t.mock.method(globalThis,'fetch',async()=>({
    ok:true,async blob(){reads++;controller.abort();return new Blob(['old'])}
  }));
  assert.equal(await store._fetchAssetWithRetry('/test/old',5,controller.signal),null);
  assert.equal(reads,1);assert.equal(fetch.mock.callCount(),1);
});

test('a complete remote body is read once and returned without copying',async t=>{
  const {store}=fixture(false);
  const data=new Blob(['abc']);
  let reads=0;
  t.mock.method(globalThis,'fetch',async()=>({ok:true,async blob(){reads++;return data}}));
  const result=await store._fetchAssetWithRetry('/test/ok');
  assert.equal(await result.blob(),data);
  assert.equal(await result.blob(),data);
  assert.equal(reads,1);
});

function idleClock(t) {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:0});
  t.mock.method(performance,'now',()=>Date.now());
  return async ms=>{ t.mock.timers.tick(ms); await flush(); };
}

for(const phase of ['headers','body'])for(const action of ['recover','replace','scene','exhaust']){
  test('idle '+phase+' during restore: '+action,async t=>{
    const tick=idleClock(t);
    const {store,entries,loads,editor}=fixture(false);
    const failed=[],attempts=[];
    const warning=t.mock.method(console,'warn',()=>{});
    entries[0].data='/synthetic/first';
    t.mock.method(globalThis,'fetch',async(url,{signal})=>{
      attempts.push(signal);
      if(attempts.length>1&&action==='recover')return new Response('ready');
      if(phase==='headers')return new Promise((_,reject)=>{
        signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
      });
      return new Response(new ReadableStream({start(c){
        c.enqueue(new Uint8Array([11]));
        signal.addEventListener('abort',()=>c.error(signal.reason),{once:true});
      }}));
    });
    const task=store._restoreGroupMedia(entries,undefined,key=>failed.push(key));
    await flush();
    await tick(29999);
    assert.equal(attempts[0].aborted,false);
    await tick(1);
    assert.equal(attempts[0].aborted,true);
    if(action==='replace')editor.setMapledImage({},{name:'new'},null,false,'');
    if(action==='scene')editor.setGroupsMap(new Map());
    await tick(399);assert.equal(attempts.length,1);
    await tick(1);
    if(action==='exhaust'){
      assert.equal(attempts.length,2);
      assert.equal(attempts[1].aborted,false);
      await tick(30000);assert.equal(attempts[1].aborted,true);
    }
    assert.equal(await task,action!=='scene');
    await tick(60000);
    assert.equal(attempts.length,['replace','scene'].includes(action)?1:2);
    assert.deepEqual(failed,action==='exhaust'?['']:[]);
    assert.equal(warning.mock.callCount(),failed.length);
    assert.deepEqual(loads,action==='scene'?[]:action==='recover'?['one','two']:['two']);
    if(action==='replace')assert.equal(editor.getGroupsMap().get('')._sourceFile.name,'new');
    assert.equal(editor._pendingImports.size,0);
  });
}

test('continuous progress extends the deadline without changing media bytes',async t=>{
  const tick=idleClock(t);
  const {store}=fixture(false);
  let controller,signal;
  const fetch=t.mock.method(globalThis,'fetch',async(url,opts)=>{
    signal=opts.signal;
    return new Response(new ReadableStream({start(c){controller=c}}),{headers:{'Content-Type':'video/mp4'}});
  });
  const parent=new AbortController();
  const task=store._fetchAssetWithRetry('/synthetic/large',5,parent.signal);
  await flush();
  for(let i=0;i<8;i++){
    await tick(24000);
    assert.equal(signal.aborted,false);
    controller.enqueue(Uint8Array.of(i));
    await flush();
  }
  controller.close();
  const file=await (await task).blob();
  assert.equal(file.type,'video/mp4');
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())],[0,1,2,3,4,5,6,7]);
  await tick(90000);
  assert.equal(signal.aborted,false);
  assert.equal(fetch.mock.callCount(),1);
});

test('a browser without stream transforms keeps cancellation during a slow body',async t=>{
  const tick=idleClock(t);
  const {store}=fixture(false);
  const desc=Object.getOwnPropertyDescriptor(AbortSignal,'any');
  Object.defineProperty(AbortSignal,'any',{value:undefined,configurable:true});
  t.after(()=>Object.defineProperty(AbortSignal,'any',desc));
  const parent=new AbortController();
  let child;
  t.mock.method(globalThis,'fetch',async(url,{signal})=>{
    child=signal;
    return {ok:true,blob:()=>new Promise((_,reject)=>{
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    })};
  });
  const task=store._fetchAssetWithRetry('/synthetic/legacy',5,parent.signal);
  await flush();await tick(90000);
  assert.equal(child.aborted,false);
  parent.abort();
  assert.equal(child.aborted,true);
  assert.equal(await task,null);
});

function delayed() {
  let release;
  const promise=new Promise(resolve=>{release=resolve});
  return {promise,release};
}

for(const phase of ['manifest','json','fetch','body','picker','decode','stale error','stale media']){
  test('new project takes precedence over a late '+phase,async t=>{
    const {store,notes,editor}=openFixture(t);
    t.mock.method(console,'error',()=>{});
    const old={name:'old',leds:[],assets:{media:{}}},next={name:'next',leds:[]};
    const gate=delayed(),applied=[],models=[];
    let cleared=0,observed;
    store.undo.clear=()=>cleared++;
    store._apply=s=>applied.push(s.name);
    if(phase==='picker'){
      old.leds.push({});
      store._currentModelCovers=leds=>!leds.length;
      store._promptForModelFile=async()=>{await gate.promise;return new File(['old'],'old.glb')};
    }else if(phase==='stale media'){
      old.assets.media.a={group:'wing',name:'old.mp4',data:'/test/video'};
    }else if(!['manifest','json'].includes(phase)){
      old.assets.model={data:'/test/model',name:'old.glb'};
    }
    t.mock.method(globalThis,'fetch',async(url,opts)=>{
      if(phase==='manifest'||phase==='fetch'||phase==='stale media'){
        observed=opts?.signal;
        await gate.promise;
      }
      if(url.startsWith('/api/saves/'))return {ok:true,json:async()=>{
        if(phase==='json')await gate.promise;
        return {project:old};
      }};
      return {ok:true,blob:async()=>{
        if(phase==='body')await gate.promise;
        return new Blob(['slow']);
      }};
    });
    store._hooks.loadModelFromFile=async(file,signal)=>{
      if(phase==='decode'||phase==='stale error'){
        observed=signal;
        await gate.promise;
        if(phase==='stale error')throw Error('obsolete');
      }
      if(!signal?.aborted)models.push(file.name);
    };
    const first=['manifest','json'].includes(phase)?store.loadFromServer('demo'):store._applyWithModel(old,'old.fsp');
    await flush();
    assert.equal(await store._applyWithModel(next,'next.fsp'),true);
    gate.release();
    assert.equal(await first,false);
    if(['manifest','fetch','decode','stale media'].includes(phase))assert.ok(observed?.aborted);
    assert.deepEqual(applied,phase==='stale media'?['old','next']:['next']);
    assert.deepEqual(models,[]);
    assert.equal(cleared,1);
    assert.equal(editor._pendingImports.size,0);
    assert.deepEqual(notes.map(n=>n[0]),['toast success']);
  });
}

for (const action of ['skip','cancel','supersede']) {
  test('model picker during project open: '+action, async t=>{
    const {store,notes}=openFixture(t);
    const button=new EventTarget();
    let applied=0,closed=0;
    store._apply=()=>applied++;
    store._currentModelCovers=()=>false;
    store._dlgProjects=Object.assign(new EventTarget(),{
      querySelector:id=>id==='#dlg-pick-skip'?button:new EventTarget(),
      showModal(){},close(){closed++}
    });
    const first=store._applyWithModel({leds:[{}]},'test.fsp');
    if(action==='skip')button.dispatchEvent(new Event('click'));
    if(action==='cancel')store._dlgProjects.dispatchEvent(new Event('cancel'));
    if(action==='supersede')store.beginOpen();
    assert.equal(await first,action==='skip');
    assert.equal(closed,1);
    assert.equal(applied,action==='skip'?1:0);
    assert.equal(notes.length,applied);
  });
}
