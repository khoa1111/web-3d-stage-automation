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

function readDropsSinceStart(video) {
  const snap = () => {
    try { const q = video.getVideoPlaybackQuality(); return q ? [q.totalVideoFrames, q.droppedVideoFrames] : null; }
    catch { return null; }
  };
  const a = snap();
  return seconds => {
    const d = qualityDelta(a, snap());
    let report = d
      ? `dropped ${d.dropped}/${d.total} (${d.percent < 1 && d.percent.toFixed(3) === "1.000" ? "<1" : d.percent.toFixed(3)}%, ${d.percent < 1 ? 'under' : 'at least'} 1%)`
      : 'quality unavailable';
    if (d && Number.isFinite(seconds) && seconds > 0) {
      const rate = (d.total - d.dropped) / seconds;
      const rounded = rate.toFixed(2);
      report += ' · ' + (rate < 25 && rounded === '25.00' ? '<25' : rounded) + ' non-dropped frames/s';
    }
    return report;
  };
}

export function measureDrops(video) {
  const read = readDropsSinceStart(video);
  let cache;
  return seconds => cache ??= read(seconds);
}

function measurePair(master, short, measure = measureDrops) {
  const [sM, sW] = [measure(master), measure(short)];
  return seconds => `Master ${sM(seconds)} | Follower ${sW()} (browser counters only)`;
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

export function observeClocks(master, follower) {
  let valid = 0, skipped = 0, held = 0, over40 = 0, maxMs = null;

  function sample() {
    const md = master.duration, fd = follower.duration;
    const mt = master.currentTime, ft = follower.currentTime;
    if (!Number.isFinite(md) || !Number.isFinite(fd) || fd <= 0 || md < fd ||
        !Number.isFinite(mt) || mt < 0 || mt > md || master.error || follower.error) {
      skipped++;
      return;
    }
    if (mt >= fd) {
      held++;
      return;
    }
    if (
      !Number.isFinite(ft) || ft < 0 || ft > fd ||
      master.readyState < 2 ||
      follower.readyState < 2 ||
      master.paused ||
      follower.paused ||
      master.ended ||
      follower.ended ||
      master.seeking ||
      follower.seeking
    ) {
      skipped++;
      return;
    }
    valid++;
    const d = Math.abs(mt - ft) * 1000;
    if (d > 40 + 1e-7) over40++;
    if (maxMs === null || d > maxMs) maxMs = d;
    return ft; // Only simultaneous, usable clock samples count as evidence.
  }

  function report() {
    return { valid, skipped, held, over40, maxMs };
  }

  return { sample, report };
}

// Dev sample only. These are media event timings, not presentation times.
// VideoSync's earlier ended listener starts the rewind before we observe it.
function observeRestarts(master) {
  const seek = [], play = [];
  const durationMs = master.duration * 1000;
  let first, last, loops = 0;
  let pendingSeek = false, pendingPlay = false;
  function onEnded() {
    last = performance.now();
    if (!loops) first = last;
    loops++;
    pendingSeek = pendingPlay = true;
  }
  function onSeeked() {
    if (!pendingSeek || master.seeking) return;
    seek.push(performance.now() - last);
    pendingSeek = false;
  }
  function onPlaying() {
    if (!pendingPlay || master.paused || master.seeking) return;
    play.push(performance.now() - last);
    pendingPlay = false;
  }
  master.addEventListener('ended', onEnded);
  master.addEventListener('seeked', onSeeked);
  master.addEventListener('playing', onPlaying);

  function latency(event, samples) {
    const sorted = [...samples].sort((a,b) => a-b);
    const p95 = sorted[Math.ceil(sorted.length * .95) - 1];
    return 'ended → ' + event + ' p95 ' +
      (sorted.length ? p95.toFixed(1) + ' ms' : 'unavailable') +
      ' (' + sorted.length + '/' + loops + ')';
  }
  function report() {
    const intervals = Math.max(0, loops - 1);
    const excess = intervals ? ((last - first) / intervals - durationMs).toFixed(1) + ' ms' : 'unavailable';
    return 'Mean loop excess ' + excess + ' (' + intervals + ' intervals) · ' +
      latency('seeked', seek) + ' · ' + latency('playing', play);
  }
  function dispose() {
    master.removeEventListener('ended', onEnded);
    master.removeEventListener('seeked', onSeeked);
    master.removeEventListener('playing', onPlaying);
  }
  return { get loops() { return loops; }, report, dispose };
}

function reportPlayback(seconds, clocks, restarts, drops) {
  const {valid, skipped, held, over40, maxMs} = clocks.report();
  if (!valid || !restarts.loops) return '';
  return seconds.toFixed(2) + ' s · ' + restarts.loops + ' loops · ' +
    valid + ' clock samples · ' + skipped + ' skipped · ' + held + ' held · ' +
    over40 + ' over 40 ms · peak ' + maxMs.toFixed(2) + ' ms' +
    ' · ' + drops(seconds) + ' · ' + restarts.report();
}

// Keep a single snapshot from a healthy tick. Never read counters after
// visibility loss or mix interrupted runs into the completed results.
function makeCheckpoint(clocks, restarts, drops) {
  let lastBucket = 0, checkpoint = '';
  return elapsedMs => {
    const seconds = elapsedMs / 1000;
    const bucket = Math.floor(seconds / 30);
    if (bucket > lastBucket) {
      lastBucket = bucket;
      const report = reportPlayback(seconds, clocks, restarts, drops);
      if (report) checkpoint = ' · Partial only · ' + report;
    }
    return checkpoint;
  };
}

// Dev sample only. Keep normal VideoSync loop, trim and seek corrections enabled.
export function mountSoak(sync, viewer) {
  const master = sync._master(), follower = sync._timeline().find(v => v !== master);
  if (!master || !follower) throw Error('Two video tracks required');
  const canvas = viewer.renderer.domElement;
  const panel = document.createElement('dialog');
  panel.className = 'map-batch';
  panel.innerHTML = '<h2>15-minute playback check</h2><p>Two synthetic clips · keep this tab visible</p>' +
    '<label><input type="checkbox"> Test adaptive delay on muted loops</label>' +
    '<p role="status">Choose a 3D view to start.</p><ol></ol>' +
    '<footer><button>Full stage</button><button>LED only</button><button>Close</button></footer>';
  const status = panel.querySelector('[role=status]');
  const adaptive = panel.querySelector('input');
  const [full, led, close] = panel.querySelectorAll('button');
  let stop;
  function start(only) {
    if (stop) return;
    viewer.setLedOnly(only);
    const tracked = () => {
      const sources = [...viewer._videoTextures.keys()].map(t => t.image);
      return sources.includes(master) && sources.includes(follower);
    };
    if (document.hidden || !viewer._active || viewer._contextLost || !Number.isFinite(viewer._lastFrame) ||
        !!viewer.ledOnly !== only || sync.benchmarkActive ||
        ![master, follower].every(v => Number.isFinite(v.duration) && v.duration > 0 &&
          !v.error) || !tracked()) {
      status.textContent = 'View or video unavailable. Check the sample and retry.';
      return;
    }
    sync.pause();
    if (sync.seek(0) === false) {
      status.textContent = 'Cannot rewind the sample.';
      return;
    }
    const clocks = observeClocks(master, follower);
    const drops = measurePair(master, follower, readDropsSinceStart);
    const trial = adaptive.checked ? {eligible: 0, shortened: 0} : null;
    if (trial) sync.loopTrial = trial;
    adaptive.disabled = true;
    const label = (only ? 'LED only' : 'Full stage') + (trial ? ' (adaptive)' : '');
    const startTime = performance.now(), wallStart = Date.now();
    let lastTime = startTime, lastProgress = startTime, previous = 0, lastSecond = -1;
    const restarts = observeRestarts(master);
    const checkpoint = makeCheckpoint(clocks, restarts, drops);
    let partial = '';
    // A moving master can hide a stalled second LED. Require forward motion
    // within each completed loop, excluding the shorter clip's final hold.
    let loop = 0, lastFollower, advanced = false, lastAdvance = startTime;
    function checkFollower(now) {
      if (restarts.loops !== loop) {
        if (!advanced || restarts.loops !== loop + 1) return 'No follower progress';
        loop = restarts.loops;
        lastFollower = undefined;
        advanced = false;
        lastAdvance = now;
      }
      const ft = clocks.sample();
      if (master.currentTime >= follower.duration) {
        lastAdvance = now;
        lastFollower = undefined;
        return;
      }
      if (ft !== undefined) {
        if (lastFollower !== undefined && ft > lastFollower) {
          advanced = true;
          lastAdvance = now;
        }
        lastFollower = ft;
      }
      if (now - lastAdvance > 2000) return 'Follower stalled';
    }
    // Partial runs never enter the list of completed measurements.
    const incomplete = reason => {
      const seconds = Math.floor((lastProgress - startTime) / 1000);
      stop?.('Incomplete · ' + reason + ' · ' + seconds + ' s · ' +
        restarts.loops + (restarts.loops === 1 ? ' loop' : ' loops') + partial);
    };
    const interrupt = event => incomplete(event.type === 'webglcontextlost'
      ? 'Context lost' : 'Visibility changed');
    function tick() {
      const now = performance.now();
      const elapsed = now - startTime;
      if (document.hidden) return incomplete('Tab hidden');
      if (viewer._contextLost) return incomplete('Context lost');
      if (!viewer._active || !!viewer.ledOnly !== only) return incomplete('View changed');
      if (sync.benchmarkActive) return incomplete('Benchmark started');
      if (master.error || follower.error) return incomplete('Media error');
      if (sync._master() !== master || !sync._timeline().includes(follower))
        return incomplete('Tracks changed');
      if (now - lastTime > 2000) return incomplete('Timer gap');
      if (Math.abs(Date.now() - wallStart - elapsed) > 2000) return incomplete('Wall clock changed');
      if (now - Math.max(startTime, viewer._lastFrame) > 2000) return incomplete('3D view stalled');
      lastTime = now;
      const sec = Math.floor(elapsed / 1000);
      if (sec !== lastSecond && !tracked()) return incomplete('Texture detached');
      if (master.currentTime !== previous) lastProgress = now;
      previous = master.currentTime;
      if (now - lastProgress > 2000) return incomplete('Clock stalled');
      const failure = checkFollower(now);
      if (failure) return incomplete(failure);
      if (sec !== lastSecond) {
        lastSecond = sec;
        if (elapsed < 900000) partial = checkpoint(elapsed);
        status.textContent = label + ' · ' + sec + ' / 900 s · ' + restarts.loops + ' loops';
      }
      if (elapsed < 900000) return;
      if (!tracked()) return incomplete('Texture detached');
      if (master.paused && !master.ended) return incomplete('Master paused');
      const result = reportPlayback(elapsed / 1000, clocks, restarts, drops);
      if (!result) return incomplete('Insufficient playback data');
      const row = document.createElement('li');
      row.textContent = label + ' · ' + result;
      if (trial) row.textContent += ' · Shortened delays ' + trial.shortened + '/' + trial.eligible;
      panel.querySelector('ol').append(row);
      stop('Recorded · media clocks only');
    }
    full.disabled = led.disabled = true;
    const timer = setInterval(tick, 50);
    stop = reason => {
      clearInterval(timer);
      restarts.dispose();
      if (trial) delete sync.loopTrial;
      adaptive.disabled = false;
      document.removeEventListener('visibilitychange', interrupt);
      canvas.removeEventListener('webglcontextlost', interrupt);
      stop = null;
      sync.pause();
      full.disabled = led.disabled = false;
      status.textContent = label + ' · ' + reason;
    };
    document.addEventListener('visibilitychange', interrupt);
    canvas.addEventListener('webglcontextlost', interrupt);
    try { sync.play(); } catch { stop('Could not start'); }
  }
  full.onclick = () => start(false);
  led.onclick = () => start(true);
  close.onclick = () => panel.close();
  panel.onclose = () => { stop?.('Closed'); panel.remove(); };
  document.body.append(panel);
  panel.showModal();
}
