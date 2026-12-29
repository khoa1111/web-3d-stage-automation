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
  panel.innerHTML='<h2>Sync test · 2 × 512 × 256</h2><p>6 loops · muted clips · media clocks only</p><p role="status"></p><ol></ol><footer><button>Close</button></footer>';
  const status=panel.querySelector('[role=status]');
  const results=panel.querySelector('ol');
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
    raf=requestAnimationFrame(draw);
  };
  const result=text=>{
    const li=document.createElement('li');
    li.textContent=text;results.append(li);
  };
  const modes=['R10','Trim'];
  function reset(){
    short.playbackRate=1;sync.pause();sync.trimEnabled=false;cancelAnimationFrame(raf);
    master.removeEventListener('ended',finish,true);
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
      reset();
      status.textContent='Complete · '+((performance.now()-start)/1000).toFixed(1)+' s';
      groups.forEach((g,i)=>result(modes[i]+' total · '+summarize(g)));
      return;
    }
    sync.trimEnabled=!!(loop%2);
    status.textContent='Loop '+(loop+1)+' / 6 · '+modes[loop%2];
  }
  sync.pause();sync.seek(0);sync.trimEnabled=false;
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
      status.textContent='Loop 1 / 6 · R10';start=performance.now();sync.play();draw();
    };
    document.addEventListener('visibilitychange',startVisible);
  }else{start=performance.now();sync.play();draw();}
}
