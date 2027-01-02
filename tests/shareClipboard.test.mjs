import test from 'node:test';
import assert from 'node:assert/strict';
import { SectionsManager } from '../src/sectionsManager.js';
import { i18n } from '../src/i18n.js';

function replace(t,obj,key,value) {
  const old=Object.getOwnPropertyDescriptor(obj,key);
  Object.defineProperty(obj,key,{value,configurable:true,writable:true});
  t.after(()=>old ? Object.defineProperty(obj,key,old) : delete obj[key]);
}

async function setup(t,shared=false) {
  const store=Object.create(SectionsManager.prototype);
  const els=new Map(),timers=[],calls={published:0,links:[],closed:0};
  const q=id=>{
    if(!els.has(id)){
      const hidden=new Set(['hidden']);
      els.set(id,{
        value:id.includes('access')?'view':'demo',style:{},textContent:'',
        classList:{add:k=>hidden.add(k),remove:k=>hidden.delete(k),contains:k=>hidden.has(k),
          toggle:(k,on)=>on?hidden.add(k):hidden.delete(k)},
        addEventListener(evt,handler){this[evt]=handler}
      });
    }
    return els.get(id);
  };
  const dlg={open:false,querySelector:q,querySelectorAll:()=>[],showModal(){this.open=true},
    close(){this.open=false;calls.closed++}};
  replace(t,globalThis,'document',{getElementById:()=>null});
  replace(t,globalThis,'location',{origin:'https://demo.invalid'});
  replace(t,globalThis,'fetch',async()=>Response.json({authenticated:true}));
  replace(t,globalThis,'setTimeout',(fn,ms)=>{timers.push({fn,ms});return timers.length});
  replace(t,globalThis,'clearTimeout',id=>{if(timers[id-1])timers[id-1].cancel=true});
  replace(t,i18n,'lang','en');
  Object.assign(store,{_dlgShare:dlg,_sharedSlug:shared?'existing':null,
    _suggestName:()=>'demo',_publish:async()=>{calls.published++},
    _copyToClipboard:async url=>{calls.links.push(url);return calls.links.length>1}});
  await store.openShareDialog();
  const run=ms=>Promise.all(timers.filter(x=>!x.cancel&&x.ms===ms).map(x=>x.fn()));
  return {store,dlg,q,calls,run,copy:q('#share-copy')};
}

for(const shared of [false,true])for(const edit of [false,true]){
  test('clipboard denied then retried, shared='+shared+' edit='+edit,async t=>{
    const {copy,calls,q,run,dlg}=await setup(t,shared);
    if(edit)q('input[name="share-access"]:checked').value='edit';
    const link='https://demo.invalid/'+(shared?'existing':'demo')+(edit?'?edit=1':'');
    await copy.click();
    await run(1200);
    assert.equal(location.href,undefined);
    assert.equal(dlg.open,true);
    assert.equal(copy.disabled,false);
    assert.equal(q('#share-link-text').textContent,link);
    assert.equal(q('#share-done').classList.contains('hidden'),true);
    assert.match(q('#share-error').textContent,/manually/i);
    await copy.click();
    assert.deepEqual(calls.links,[link,link]);
    assert.equal(calls.published,shared?0:1);
    assert.equal(q('#share-done').classList.contains('hidden'),false);
    await run(1200);
    if(shared)assert.equal(calls.closed,1);
    else assert.equal(location.href,'https://demo.invalid/demo?edit=1');
  });
}

test('late availability cannot unlock a pending upload',async t=>{
  const {store,copy,run}=await setup(t);
  const check=Promise.withResolvers(),upload=Promise.withResolvers();
  store._checkAvailability=()=>check.promise;
  let n=0;
  store._publish=()=>{n++;return upload.promise};
  const pending=run(350);
  const first=copy.click();
  check.resolve({slugTaken:false,nameTaken:false});
  await pending;
  assert.equal(copy.disabled,true);
  const second=copy.click();
  upload.resolve();
  await Promise.all([first,second]);
  assert.equal(n,1);
});

test('old availability result cannot reject a newly typed slug',async t=>{
  const {store,q,run,copy}=await setup(t);
  const check=Promise.withResolvers();
  store._checkAvailability=()=>check.promise;
  const pending=run(350);
  q('#share-slug').value='other';
  q('#share-slug').input();
  check.resolve({slugTaken:true});
  await pending;
  assert.equal(copy.disabled,false);
  assert.equal(q('#share-slug-hint').textContent,'');
});

test('dismissal before delayed redirect leaves current page intact',async t=>{
  const {store,dlg,copy,run}=await setup(t);
  store._copyToClipboard=async()=>true;
  await copy.click();
  dlg.close();
  await run(1200);
  assert.equal(location.href,undefined);
});

for(const legacy of ['ok','denied','throws'])test('copy inside modal and remove helper: '+legacy,async t=>{
  const store=Object.create(SectionsManager.prototype);
  let removed=0,focused=0,appended=0,writes=0;
  const dlg={open:true,appendChild(){appended++}};
  replace(t,globalThis,'document',{
    activeElement:{focus(){focused++}},
    createElement:()=>({style:{},setAttribute(){},focus(){},select(){},setSelectionRange(){},remove(){removed++}}),
    execCommand(){if(legacy==='throws')throw Error('denied');return legacy==='ok'}
  });
  replace(t,globalThis,'navigator',{clipboard:{async writeText(){writes++}}});
  assert.equal(await store._copyToClipboard('demo',dlg),true);
  assert.deepEqual({removed,focused,appended,writes},{removed:1,focused:1,appended:1,writes:legacy==='ok'?0:1});
});

test('reopening Share during publish resumes the same dialog and request',async t=>{
  const {store,dlg,copy,calls}=await setup(t);
  const upload=Promise.withResolvers();
  let starts=0;
  store._publish=()=>{starts++;return upload.promise};
  const first=copy.click();
  dlg.close();
  await store.openShareDialog();
  assert.equal(dlg.open,true);
  const second=copy.click();
  upload.resolve();
  await Promise.all([first,second]);
  assert.equal(starts,1);
  assert.equal(calls.links.length,1);
});

test('repeated denial allows manual copy and change of access without a new save',async t=>{
  const {store,copy,calls,q,run}=await setup(t);
  const selections=[];
  replace(t,globalThis,'window',{getSelection:()=>({removeAllRanges(){},addRange(){}})});
  document.createRange=()=>({selectNodeContents:el=>selections.push(el.textContent)});
  store._copyToClipboard=async()=>false;
  await copy.click();
  q('input[name="share-access"]:checked').value='edit';
  await copy.click();
  await run(1200);
  assert.deepEqual(selections,['https://demo.invalid/demo','https://demo.invalid/demo?edit=1']);
  assert.equal(calls.published,1);
  assert.equal(location.href,undefined);
  assert.equal(q('#share-cancel').disabled,false);
});

test('closed dialog does not copy when a pending save completes',async t=>{
  const {store,dlg,copy,calls,run}=await setup(t);
  const upload=Promise.withResolvers();
  store._publish=()=>upload.promise;
  const first=copy.click();
  dlg.close();
  upload.resolve();
  await first;
  await run(1200);
  assert.equal(calls.links.length,0);
  assert.equal(location.href,undefined);
});
