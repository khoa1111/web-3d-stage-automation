import test from 'node:test';
import assert from 'node:assert/strict';
import { SectionsManager } from '../src/sectionsManager.js';
import { i18n } from '../src/i18n.js';

function project(t, {reserve, enable, failPut, light=false}={}) {
  const store=Object.create(SectionsManager.prototype);
  store._capture=name=>({name,leds:[]});
  const file=name=>new File([name],name);
  store._hooks={
    getModelFile:()=>light ? null : file('stage.glb'),
    getScenes:()=>({scenes: light ? [] : ['main','wing'].map(group=>({
      groups:new Map([[group,{_sourceFile:file(group+'.mp4')}]])
    }))})
  };
  const calls=[], progress=[], uploads=[];
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original});
  globalThis.fetch=async (url,{method,body})=>{
    calls.push(method);
    if(method==='POST'){
      const {slug,assets}=JSON.parse(body);
      const data={ok:true,slug,uploads:assets.map(({key})=>({key,url:'https://storage.invalid/'+key})).reverse()};
      return reserve ? reserve(data) : Response.json(data,{status:201});
    }
    if(method==='PUT'){
      uploads.push([url,body.name]);
      return new Response(null,{status:failPut && uploads.length===2 ? 503 : 200});
    }
    if(method==='PATCH') {
      assert.deepEqual(JSON.parse(body),{enabled:true});
      return enable ? enable() : Response.json({ok:true,slug:'demo'});
    }
    assert.equal(method,'DELETE');
    return Response.json({ok:true});
  };
  const publish=()=>store._publish('Demo','demo',(_,p)=>progress.push(p));
  return {publish,calls,progress,uploads,store};
}

for(const light of [false,true]) test('confirmed publication, light='+light,async t=>{
  const {publish,calls,progress,uploads}=project(t,{light});
  await publish();
  assert.deepEqual(calls,light?['POST','PATCH']:['POST','PUT','PUT','PUT','PATCH']);
  assert.deepEqual(uploads,light?[]:[
    ['https://storage.invalid/model.glb','stage.glb'],
    ['https://storage.invalid/media-s0-0-main.mp4','main.mp4'],
    ['https://storage.invalid/media-s1-1-wing.mp4','wing.mp4']
  ]);
  assert.equal(progress.at(-1),1);
  assert.ok(progress.slice(0,-1).every(p=>p<1));
});

for(const [name,mutate] of Object.entries({
  missing:u=>u.shift(), duplicate:u=>u[0].key=u[1].key, unknown:u=>u[0].key='oops',
  blank:u=>u[0].url=' ', malformed:u=>u[0].url='https://', insecure:u=>u[0].url='http://storage.invalid/',
  extra:u=>u.push({...u[0]}), nullEntry:u=>u[0]=null
})) test('reject invalid upload plan before first PUT: '+name,async t=>{
  const {publish,calls,progress}=project(t,{reserve:data=>{
    mutate(data.uploads);
    return Response.json(data,{status:201});
  }});
  await assert.rejects(publish());
  assert.deepEqual(calls,['POST','DELETE']);
  assert.ok(!progress.includes(1));
});

for(const [name,reserve] of Object.entries({
  conflict:()=>Response.json({error:'taken'},{status:409}),
  html:()=>new Response('<html>login</html>'),
  wrong:data=>Response.json({...data,slug:'other'},{status:201}),
  denied:data=>Response.json({...data,ok:false},{status:201})
})) test('no rollback without confirmed reservation: '+name,async t=>{
  const {publish,calls}=project(t,{reserve});
  await assert.rejects(publish());
  assert.deepEqual(calls,['POST']);
});

test('failed second upload rolls back without enabling',async t=>{
  const {publish,calls}=project(t,{failPut:true});
  await assert.rejects(publish());
  assert.deepEqual(calls,['POST','PUT','PUT','DELETE']);
});

for (const [name,enable] of Object.entries({
  denied:()=>Response.json({error:'Unauthorized'},{status:401}),
  unavailable:()=>new Response(null,{status:503}),
  html:()=>new Response('<html>login</html>'),
  dropped:()=>{throw new TypeError('lost reply')},
  wrong:()=>Response.json({ok:true,slug:'other'}),
  refused:()=>Response.json({ok:false,slug:'demo'})
})) test('unconfirmed PATCH never completes or deletes: '+name,async t=>{
  const {publish,calls,progress,store}=project(t,{enable});
  const lang=i18n.lang;
  t.after(()=>{i18n.lang=lang});
  i18n.lang='en';
  await assert.rejects(publish(),err=>/confirm publication/i.test(store._publishError(err)));
  assert.deepEqual(calls,['POST','PUT','PUT','PUT','PATCH']);
  assert.ok(!progress.includes(1));
});
