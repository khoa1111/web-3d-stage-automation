import { requestPlaybackTick } from './playbackTick.mjs';
export function qualityDelta(a, b) {
  const ok = v => Number.isSafeInteger(v) && v >= 0;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 2 || b.length !== 2) return null;
  if (![...a, ...b].every(ok)) return null;
  if (a[1] > a[0] || b[1] > b[0]) return null;
  const total = b[0] - a[0];
  const dropped = b[1] - a[1];
  if (total <= 0 || dropped < 0 || dropped > total) return null;
  return { total, dropped, percent: dropped / total * 100 };
}

export function measureDrops(video) {
  const snap = () => {
    try { const q = video.getVideoPlaybackQuality(); return q ? [q.totalVideoFrames, q.droppedVideoFrames] : null; }
    catch { return null; }
  };
  const a = snap();
  let cache;
  return () => {
    if (cache !== undefined) return cache;
    const d = qualityDelta(a, snap());
    cache = d
      ? `dropped ${d.dropped}/${d.total} (${d.percent < 1 && d.percent.toFixed(3) === "1.000" ? "<1" : d.percent.toFixed(3)}%, ${d.percent < 1 ? 'under' : 'at least'} 1%)`
      : 'quality unavailable';
    return cache;
  };
}

function measurePair(master, short) {
  const [sM, sW] = [measureDrops(master), measureDrops(short)];
  return () => `Master ${sM()} | Follower ${sW()} (browser counters only)`;
}

export function trimRate(delta) {
  if (!Number.isFinite(delta) || Math.abs(delta) <= 0.012) return 1;
  const raw = 1 + delta * 0.8;
  return Math.min(1.04, Math.max(0.96, raw));
}

// Opt-in synthetic test only. Measurements stay in this tab.
export function summarize(samples) {
  if (!samples.length) return 'no samples';
  const sorted=[...samples].sort((a,b)=>a-b);
  const p=q=>sorted[Math.ceil(sorted.length*q)-1].toFixed(1);
  return samples.length+' samples · median '+p(.5)+' · p95 '+p(.95)+' · max '+p(1)+' ms';
}

export function mountBenchmark(sync){
  const master=sync._master(), short=sync._timeline().find(v=>v!==master);
  if(!master||!short)return;
  const panel=document.createElement('dialog');
  panel.className='map-batch';
  panel.innerHTML='<h2>Sync test · 2 × 512 × 256</h2><p>6 loops · muted clips · media clocks + video counters</p><p role="status"></p><ol></ol><footer><button>Close</button></footer>';
  const status=panel.querySelector('[role=status]');
  const results=panel.querySelector('ol');
  let endPair;
  let deferredStart;
  let raf,loop=0,samples=[],start=0,skipped=0;
  const groups=[[],[]];
  let nextTrim=0;
  const draw=()=>{
    const t=master.currentTime;
    if(sync.trimEnabled && performance.now()>=nextTrim){
      nextTrim=performance.now()+100;
      const rate=short.muted&&!short.paused&&!short.seeking&&!master.seeking&&t<short.duration?
        trimRate(t-short.currentTime):1;
      if(Math.abs(short.playbackRate-rate)>.002 || rate===1&&short.playbackRate!==1)short.playbackRate=rate;
    }
    if(t>=.2&&t<short.duration-.12){
      if(!master.paused&&!short.paused&&!master.seeking&&!short.seeking&&master.readyState>=2&&short.readyState>=2)
        samples.push(Math.abs(t-short.currentTime)*1000);
      else skipped++;
    }
    raf=requestPlaybackTick(draw);
  };
  const result=text=>{
    const li=document.createElement('li');
    li.textContent=text;results.append(li);
  };
  const modes=['R10','Trim'];
  function reset(){
    sync.benchmarkActive = false;
    short.playbackRate=1;sync.pause();sync.trimEnabled=false;raf?.();
    if (deferredStart) document.removeEventListener('visibilitychange', deferredStart);
    master.removeEventListener('ended', finish, { capture: true });
    deferredStart = null;
    document.removeEventListener('visibilitychange',visibility);
  }
  function visibility(){
    if(document.hidden){reset();status.textContent='Test interrupted · reload in foreground';}
  }
  function finish(){
    short.playbackRate=1;
    const mode=loop%2;
    result(modes[mode]+' · '+summarize(samples)+' · skipped '+skipped);
    groups[mode].push(...samples);
    samples=[];skipped=0;loop++;
    if(loop===6){
      result(endPair()); endPair = null;
      reset();
      status.textContent='Complete · '+((performance.now()-start)/1000).toFixed(1)+' s';
      groups.forEach((g,i)=>result(modes[i]+' total · '+summarize(g)));
      return;
    }
    sync.trimEnabled=!!(loop%2);
    status.textContent='Loop '+(loop+1)+' / 6 · '+modes[loop%2];
  }
  sync.pause();sync.seek(0);sync.trimEnabled=false;
  sync.benchmarkActive = true;
  document.body.append(panel);panel.showModal();
  panel.querySelector('button').onclick=()=>panel.close();
  panel.onclose=()=>{reset();panel.remove();};
  document.addEventListener('visibilitychange',visibility);
  master.addEventListener('ended',finish,true);
  status.textContent='Loop 1 / 6 · R10';
  if(document.hidden){
    status.textContent='Bring this tab to the foreground to start';
    document.removeEventListener('visibilitychange',visibility);
    const startVisible=()=>{
      if(document.hidden)return;
      document.removeEventListener('visibilitychange',startVisible);
      if(!panel.open)return;
      document.addEventListener('visibilitychange',visibility);
      status.textContent='Loop 1 / 6 · R10';start=performance.now();
      endPair = measurePair(master, short);
      sync.play();draw();
    };
    deferredStart = startVisible;
    document.addEventListener('visibilitychange', deferredStart);
  }else{
    start=performance.now();
    endPair = measurePair(master, short);
    sync.play();draw();
  }
}
