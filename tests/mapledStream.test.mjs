import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { Editor2D } from '../src/editor2d.js';
import { openMapledStream } from '../src/mapledStream.mjs';

class Editor extends Editor2D {
  _bind() {}
  render() {}
  resize() {}
}
class Video extends EventTarget {
  paused = true;
  readyState = 0;
  duration = Infinity;
  canPlayType() { return ''; }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  removeAttribute(name) { delete this[name]; }
  load() { this.reset = true; }
}
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { resolve, promise };
}
function setup(t) {
  t.mock.timers.enable({apis:['setTimeout']});
  const videos = [], peers = [], requests = [];
  const editor = new Editor({getContext(){},parentElement:{}},{on(){},listGroups:()=>['a','b']});
  const ice = {state:'complete'};
  class Peer extends EventTarget {
    iceGatheringState = ice.state;
    localDescription = {sdp:'synthetic'};
    closes = 0;
    constructor(){ super(); peers.push(this); }
    addTransceiver() {}
    async createOffer() { return {}; }
    async setLocalDescription() {}
    async setRemoteDescription() { this.answered = true; }
    close() { this.closes++; }
  }
  const mocks = {
    HTMLVideoElement:Video, RTCPeerConnection:Peer,
    MediaStream:class {
      tracks = [];
      addTrack(track){ this.tracks.push(track); }
      getTracks(){ return this.tracks; }
    },
    document:{createElement(){ const video=new Video(); videos.push(video); return video; }},
    fetch:async(url,opts)=>{
      requests.push({url,opts});
      return {ok:true,text:async()=>'answer'};
    }
  };
  for(const [name,value] of Object.entries(mocks)){
    const descriptor=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,writable:true,configurable:true});
    t.after(()=>{
      if(descriptor)Object.defineProperty(globalThis,name,descriptor);
      else delete globalThis[name];
    });
  }
  const apply = key => (video,live,info)=>{
    video._isLive = live;
    editor.setMapledImage(video,null,info,true,key);
  };
  return {editor,videos,peers,requests,ice,apply};
}
const mp4='https://example.invalid/local.mp4';
const hls='https://example.invalid/live.m3u8?test';
const whep='webrtc://example.invalid/feed';

for(const action of ['scene','model','remove','replace','newer']){
  test('cancel metadata wait on '+action,async t=>{
    const {editor,videos,apply}=setup(t);
    const pending=openMapledStream(editor,'a',mp4,'url',apply('a'));
    const video=videos[0];
    assert.equal(getEventListeners(video,'loadedmetadata').length,1);
    let next;
    if(action==='scene')editor.setGroupsMap(new Map());
    if(action==='model')editor.cancelMapledImports();
    if(action==='remove')editor.forgetGroup('a');
    if(action==='replace')editor.setMapledImage({},{name:'new'},null,false,'a');
    if(action==='newer')next=editor.beginMapledImport('a');
    assert.equal(await pending,null);
    assert.ok(video.paused&&video.reset&&!video.src);
    assert.equal(getEventListeners(video,'loadedmetadata').length,0);
    assert.equal(getEventListeners(video,'error').length,0);
    video.dispatchEvent(new Event('loadedmetadata'));
    assert.equal(editor.getVideoFor('a'),null);
    if(next){assert.ok(next.current());next.finish()}
    assert.equal(editor._pendingImports.size,0);
  });
}

test('replacement cancels only its own pending stream',async t=>{
  const {editor,videos,apply}=setup(t);
  const old=openMapledStream(editor,'a',mp4,'url',apply('a'));
  const other=openMapledStream(editor,'b',mp4,'url',apply('b'));
  const latest=openMapledStream(editor,'a',mp4,'url',apply('a'));
  videos[2].duration=5;
  for(const v of videos.slice(1))v.dispatchEvent(new Event('loadedmetadata'));
  assert.equal(await old,null);
  assert.equal(await latest,videos[2]);
  assert.equal(await other,videos[1]);
  assert.ok(videos[1]._isLive&&!videos[2]._isLive);
  assert.equal(editor.getVideoFor('a'),videos[2]);
  assert.equal(editor.getVideoFor('b'),videos[1]);
  assert.equal(editor._pendingImports.size,0);
  t.mock.timers.tick(16000);
  assert.ok(!videos[2].reset&&!videos[1].reset);
});

test('a cancelled HLS module import cannot attach late',async t=>{
  const {editor,videos,apply}=setup(t);
  const gate=deferred();
  let initialized=false;
  const pending=openMapledStream(editor,'a',hls,'url',apply('a'),()=>gate.promise);
  editor.forgetGroup('a');
  assert.equal(await pending,null);
  gate.resolve(class {static isSupported(){initialized=true;return true}});
  await Promise.resolve();
  assert.ok(!initialized&&videos[0].reset);
});

test('a synchronous HLS setup failure also destroys the player',async t=>{
  const {editor,videos,apply}=setup(t);
  let destroyed=0;
  class Hls {
    static isSupported(){return true}
    loadSource(){throw Error('invalid playlist')}
    destroy(){destroyed++}
  }
  await assert.rejects(openMapledStream(editor,'a',hls,'url',apply('a'),async()=>Hls),/invalid playlist/);
  assert.equal(destroyed,1);
  assert.ok(!videos[0]._hls&&videos[0].reset);
});

test('timeout covers a blocked play promise',async t=>{
  const {editor,videos,apply}=setup(t);
  const gate=deferred();
  const job=openMapledStream(editor,'a',mp4,'url',apply('a'));
  videos[0].play=()=>gate.promise;
  videos[0].dispatchEvent(new Event('loadedmetadata'));
  await Promise.resolve();
  t.mock.timers.tick(15001);
  await assert.rejects(job,/Timed out/);
  gate.resolve();
  assert.ok(videos[0].reset);
  assert.equal(editor.getVideoFor('a'),null);
});

test('aborting ICE gathering closes the peer before any POST',async t=>{
  const {editor,requests,ice,peers,apply}=setup(t);
  ice.state='gathering';
  const job=openMapledStream(editor,'a',whep,'whep',apply('a'));
  await Promise.resolve();await Promise.resolve();
  assert.equal(getEventListeners(peers[0],'icegatheringstatechange').length,1);
  editor.cancelMapledImports();
  assert.equal(await job,null);
  t.mock.timers.tick(16000);
  assert.equal(getEventListeners(peers[0],'icegatheringstatechange').length,0);
  assert.equal(peers[0].closes,1);
  assert.equal(requests.length,0);
});

for(const reason of ['refused','cancel','deadline']){
  test('WHEP cleans up the peer and tracks on '+reason,async t=>{
    const {editor,peers,videos,apply}=setup(t);
    const offer=deferred(),reply=deferred();
    globalThis.fetch=(url,opts)=>{offer.resolve({url,opts});return reply.promise};
    const job=openMapledStream(editor,'a',whep,'whep',apply('a'));
    const {url,opts}=await offer.promise;
    assert.equal(url,'https://example.invalid/feed');
    assert.equal(opts.method,'POST');
    let stops=0;
    const track=()=>peers[0].dispatchEvent(Object.assign(new Event('track'),{track:{stop(){stops++}}}));
    track();
    if(reason==='refused'){
      reply.resolve({ok:false,status:404});
      await assert.rejects(job,/WHEP 404/);
    }else{
      if(reason==='deadline'){
        t.mock.timers.tick(15001);
        await assert.rejects(job,/Timed out/);
      }else{
        editor.setGroupsMap(new Map());
        assert.equal(await job,null);
      }
      reply.resolve({ok:true,text:async()=>'late'});
      await Promise.resolve();await Promise.resolve();
    }
    assert.ok(opts.signal.aborted);
    assert.equal(stops,1);
    assert.equal(peers[0].closes,1);
    assert.ok(!peers[0].answered);
    assert.equal(videos[0].srcObject,null);
    track();
    assert.equal(stops,2);
  });
}

test('native HLS keeps a paused video available for explicit playback',async t=>{
  const {editor,apply}=setup(t);
  t.mock.method(Video.prototype,'canPlayType',()=> 'probably');
  t.mock.method(Video.prototype,'play',async()=>{throw new DOMException('gesture','NotAllowedError')});
  const video=new Video();
  video.readyState=1;
  document.createElement=()=>video;
  const media=await openMapledStream(editor,'b',hls,'url',apply('b'),()=>assert.fail('unexpected HLS module request'));
  assert.equal(media,video);
  assert.equal(video.src,hls);
  assert.ok(video.paused&&!video.reset);
  assert.equal(editor.getVideoFor('b'),video);
});

test('WHEP uses the bounded ICE fallback and keeps the peer until replacement',async t=>{
  const {editor,peers,ice,requests,videos,apply}=setup(t);
  ice.state='gathering';
  const job=openMapledStream(editor,'b','https://example.invalid/whep?sample','url',apply('b'));
  videos[0].readyState=1;
  await Promise.resolve();await Promise.resolve();
  assert.equal(requests.length,0);
  t.mock.timers.tick(2000);
  assert.equal(await job,videos[0]);
  assert.equal(requests.length,1);
  assert.ok(peers[0].answered);
  assert.equal(peers[0].closes,0);
  assert.equal(editor.getGroupsMap().get('b')._streamKind,'whep');
  assert.equal(getEventListeners(requests[0].opts.signal,'abort').length,0);
  editor.setMapledImage({},{name:'new'},null,false,'b');
  assert.equal(peers[0].closes,1);
});

test('blank URL leaves another import untouched',async t=>{
  const {editor,videos,apply}=setup(t);
  const request=editor.beginMapledImport('a');
  assert.equal(await openMapledStream(editor,'a','  ','url',apply('a')),null);
  assert.ok(request.current());
  assert.equal(videos.length,0);
  request.finish();
});

for (const duration of [3, Infinity]) {
  test('deferred URL stays paused after metadata, duration='+duration, async t=>{
    const {editor,videos,apply}=setup(t);
    const job=openMapledStream(editor,'a',mp4,'url',apply('a'),undefined,{deferPlayback:true});
    const video=videos[0];
    video.duration=duration;
    video.dispatchEvent(new Event('loadedmetadata'));
    assert.equal(await job,video);
    assert.equal(editor.getVideoFor('a'),video);
    assert.equal(video.autoplay,false);
    assert.equal(video.paused,true);
    assert.equal(video._isLive,duration===Infinity);
    assert.equal(editor._pendingImports.size,0);
  });
}
