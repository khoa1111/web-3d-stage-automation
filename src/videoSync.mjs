export function followerAction(t, duration, currentTime, paused, seeking) {
  if (seeking) return 'none';
  if (!Number.isFinite(t) || t < 0) return 'none';
  if (!Number.isFinite(duration) || duration <= 0) return 'none';
  if (!Number.isFinite(currentTime) || currentTime < 0) return 'none';

  if (t >= duration) {
    const onLastFrame = currentTime >= duration - 0.05;
    if (!paused || !onLastFrame) return 'hold';
    return 'none';
  }

  if (paused) return 'resume';
  if (Math.abs(t - currentTime) > 0.12) return 'align';
  return 'none';
}

export class VideoSync {
  constructor(editor, $, formatTime) {
    this.editor=editor;
    this.formatTime=formatTime;
    this._blocked=new WeakSet();
    
    this._nextAlign=new WeakMap();
    this._running=false;
    this.videos = [];
    this._listeners = []; // [el, evt, fn] entries
    this._dom = {
      ctrls: $('#video-controls'),
      play:  $('#vid-play'),
      seek:  $('#vid-seek'),
      time:  $('#vid-time'),
      live:  $('#vid-live'),
    };
    this._dom.play.addEventListener('click', () => this.toggle());
    this._dom.seek.addEventListener('input', () => {
      const D = this.duration();
      this.seek((+this._dom.seek.value / 1000) * D);
    });
    this._tick = this._tick.bind(this);
    this._raf = 0;
  }

  refresh() {
    // Collect every group's video element (deduplicated).
    const seen = new Set();
    const vs = [];
    for (const [, g] of this.editor.groupsWithState()) {
      if (g.image instanceof HTMLVideoElement && !seen.has(g.image)) {
        seen.add(g.image);
        vs.push(g.image);
      }
    }
    if (vs.length && vs.length === this.videos.length && vs.every((v, i) => this.videos[i] === v)) {
      this._renderControls();
      if (this.isPlaying() && this._timeline().length) this._startTick();
      return;
    }
    this._cleanupListeners();
    this.videos = vs;
    this._running=this._timeline().some(v=>!v.paused&&!v.ended);

    if (!this.videos.length) {
      this._dom.ctrls.classList.add('hidden');
      this._stopTick();
      return;
    }
    this._dom.ctrls.classList.remove('hidden');

    // Wire per-video listeners so the play/pause icon and seek bar reflect state.
    for (const v of this.videos) {
      const onState = event => {
        if(event.type==='play' && v===this._master()&&!v.paused){this._running=true;this._startTick();}
        if(event.type==='ended' && v===this._master() && v.ended && this._running){
          this.seek(0);
          this.play();
        }
        this._renderControls();
      };
      v.addEventListener('play',     onState); this._listeners.push([v, 'play', onState]);
      v.addEventListener('pause',    onState); this._listeners.push([v, 'pause', onState]);
      v.addEventListener('ended',    onState); this._listeners.push([v, 'ended', onState]);
      v.addEventListener('seeked',   onState); this._listeners.push([v, 'seeked', onState]);
    }
    this._renderControls();
    if (this.isPlaying() && this._timeline().length) this._startTick();
  }

  // Live streams (camera / screen / endless URL) have no seekable timeline, so
  // they're driven separately from finite "timeline" videos.
  _timeline() { return this.videos.filter(v => !v._isLive); }
  _live() { return this.videos.filter(v => v._isLive); }

  duration() {
    let max = 0;
    for (const v of this._timeline()) {
      const d = isFinite(v.duration) ? v.duration : 0;
      if (d > max) max = d;
    }
    return max;
  }

  _master() {
    let master=null;
    for(const v of this.videos){
      if(!v._isLive && Number.isFinite(v.duration) && v.duration>0 &&
          (!master || v.duration>master.duration))master=v;
    }
    return master;
  }

  currentTime(){return this._master()?.currentTime || 0;}

  _start(v) {
    if (!v.paused || this._blocked.has(v)) return;
    const attempt = this._blocked;
    v.play().catch(err => {
      if (err?.name === 'AbortError' || attempt !== this._blocked || !this.videos.includes(v) || (!v._isLive && !this._running)) return;
      this._blocked.add(v);
      if (this._running && this._master() === v) {
        this._abortFollowers();
      }
    });
  }

  _abortFollowers() {
    this._running = false;
    for (const v of this._timeline()) {
      if (!v.paused) v.pause();
    }
    this._stopTick();
    this._renderControls();
  }

  isPlaying() {
    return this.videos.some(v => !v.paused && !v.ended);
  }

  play() {
    if (!this.videos.length) return;
    const timeline = this._timeline();
    this._blocked=new WeakSet();
    this._running=timeline.length>0;
    const master=this._master();
    if(master && (master.ended || master.currentTime>=master.duration))this.seek(0);
    const t=this.currentTime();
    for(const v of timeline){
      if(t>=v.duration){v.pause();continue;}
      if(v!==master && Math.abs(v.currentTime-t)>.04)v.currentTime=t;
      this._start(v);
    }
    for(const v of this._live())this._start(v);
    if(timeline.length)this._startTick();
  }

  pause() {
    this._running = false;
    this._stopTick();
    for (const v of this.videos) v.pause();

    // Freeze the review frame against the paused master, not the last RAF.
    const master = this._master();
    const t = master?.currentTime;
    if (master && !master.error && Number.isFinite(t) && t >= 0) {
      for (const v of this._timeline()) {
        if (v === master || v.error || !Number.isFinite(v.duration) || v.duration <= 0) continue;
        const target = t >= v.duration ? Math.max(0, v.duration - 0.01) : t;
        if (t >= v.duration ? v.currentTime >= target : Math.abs(target - v.currentTime) <= 0.040001) continue;
        try { v.currentTime = target; } catch { /* Media detached while pausing. */ }
      }
    }
    this._renderControls();
  }

  toggle() {
    if (this.isPlaying()) this.pause();
    else this.play();
  }

  seek(time) {
    if(!Number.isFinite(time))return;
    const t=Math.max(0,Math.min(this.duration(),time));
    const master=this._master();
    const moving=master&&!master.paused&&!master.ended;
    for(const v of this._timeline()){
      if(!Number.isFinite(v.duration)||v.duration<=0)continue;
      if(t>=v.duration && v!==master){
        v.pause();
        v.currentTime=Math.max(0,v.duration-.01);
      }else{
        v.currentTime=t;
        if(moving && v.paused && t<v.duration)this._start(v);
      }
    }
    this._renderControls();
  }

  _renderControls() {
    const master = this._master();
    const D = master ? master.duration : 0;
    const t = master?.currentTime || 0;
    const hasTimeline = !!master || this.videos.some(v => !v._isLive);
    const hasLive = this.videos.some(v => v._isLive);

    this._controlVisibility ??= { hasTimeline: null, hasLive: null };
    const visibility = this._controlVisibility;

    const playText = this.isPlaying() ? '⏸' : '▶';
    if (playText !== this._dom.play.textContent) this._dom.play.textContent = playText;

    if (hasTimeline !== visibility.hasTimeline) {
      this._dom.seek.classList.toggle('hidden', !hasTimeline);
      this._dom.time.classList.toggle('hidden', !hasTimeline);
      visibility.hasTimeline = hasTimeline;
    }

    if (hasTimeline) {
      const timeText = `${this.formatTime(t)} / ${this.formatTime(D)}`;
      if (timeText !== this._dom.time.textContent) this._dom.time.textContent = timeText;
      const seekVal = D > 0 ? String(Math.round((t / D) * 1000)) : '0';
      if (seekVal !== this._dom.seek.value) this._dom.seek.value = seekVal;
    }

    if (this._dom.live && hasLive !== visibility.hasLive) {
      this._dom.live.classList.toggle('hidden', !hasLive);
      visibility.hasLive = hasLive;
    }
  }

  _tick(){
    this._raf=0;
    const master=this._master();
    if(!master||master.paused||master.ended){this._renderControls();return;}
    const t=master.currentTime;
    if(!master.seeking && this.videos.length>1){
      const now=performance.now();
      for(const v of this.videos){
        if(v===master||v._isLive||v.error||this._blocked.has(v))continue;
        const action=followerAction(t,v.duration,v.currentTime,v.paused,v.seeking);
        if(action==='hold'){v.pause();v.currentTime=Math.max(0,v.duration-.01);}
        if(action==='resume'){v.currentTime=t;this._start(v);}
        if(action==='align'&&v.readyState>=2&&now>=(this._nextAlign.get(v)||0)){
          v.currentTime=t;
          this._nextAlign.set(v,now+500);
        }
      }
    }
    this._renderControls();
    this._startTick();
  }

  _startTick() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(this._tick);
  }
  _stopTick() {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
  }

  _cleanupListeners() {
    for (const [el, evt, fn] of this._listeners) el.removeEventListener(evt, fn);
    this._listeners = [];
  }
}
