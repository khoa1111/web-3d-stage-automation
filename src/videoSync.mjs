import { requestPlaybackTick } from './playbackTick.mjs';
// Use the same end position for playback, manual scrubbing and pause.
function holdTime(duration) {
  return Math.max(0, duration - 0.01);
}

export function followerAction(t, duration, currentTime, paused, seeking, threshold = 0.12) {
  if (seeking) return 'none';
  if (!Number.isFinite(t) || t < 0) return 'none';
  if (!Number.isFinite(duration) || duration <= 0) return 'none';
  if (!Number.isFinite(currentTime) || currentTime < 0) return 'none';

  if (t >= duration) {
    const onLastFrame = currentTime >= holdTime(duration) - 1e-6;
    if (!paused || !onLastFrame) return 'hold';
    return 'none';
  }

  if (paused) return 'resume';
  if (Math.abs(t - currentTime) > threshold) return 'align';
  return 'none';
}

// After three consistent slow seeks, a one-frame lead at 25 fps can bring
// the remaining lag into the muted rate correction range (up to 120 ms).
function seekOffset(first, second, third) {
  const earliest = Math.min(first, second, third);
  const latest = Math.max(first, second, third);
  if (!Number.isFinite(earliest) || !Number.isFinite(latest)) return 0;
  if (earliest < .119999 || latest > .160001 || latest - earliest > .020001) return 0;
  // Avoid rounding a residual of exactly 120 ms above the hard seek threshold.
  return .04 + 1e-9;
}

// Offsets are master minus follower in seconds. Estimate the lead without
// the previous delay, using the largest observed offset to protect sync.
function nextLoopDelay(delay, samples) {
  const FALLBACK = 22;

  if (
    !Number.isFinite(delay) || delay < 0 || delay > FALLBACK + 2 ||
    !Array.isArray(samples) || samples.length !== 3 ||
    !samples.every(s => Number.isFinite(s) && Math.abs(s) <= 0.040 + 1e-9)
  ) return FALLBACK;

  const maxOff = Math.max(...samples);
  const minOff = Math.min(...samples);
  if (maxOff - minOff > 0.008 + 1e-9) return FALLBACK;

  return Math.min(FALLBACK, Math.max(0, Math.ceil(delay + 1000 * maxOff - 1e-7)));
}

export class VideoSync {
  constructor(editor, $, formatTime) {
    this.editor=editor;
    this._intentSeq = 0;
    this._reviewClock = null;
    this.formatTime=formatTime;
    this._blocked = new WeakMap();
    this._failedSeeks = new WeakSet();

    this._nextAlign=new WeakMap();
    this._samples = new WeakMap();
    this._trim = new Map();
    this._pendingStarts = [];
    this._previousClock = null;
    this._loopTiming = null;
    this._waitingClock = null;
    this._tabReturn = null;
    this._hiddenClock = null;
    if (typeof editor?.addEventListener === 'function') {
      editor.addEventListener('group-audio-toggled', ({ detail }) => {
        this._retryAudio(editor.getVideoFor(detail.group));
      });
      editor.addEventListener('master-audio-changed', () => {
        for (const video of this.videos) this._retryAudio(video);
      });
      editor.addEventListener('before-video-unmute', ({ detail: video }) => {
        this._loopTiming = null;
        if (this._pendingStarts.includes(video)) this._flushStarts(true);
        this._samples.delete(video);
        this._restoreRate(video);
      });
    }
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
      if (this._running && this._playbackClock()?.error) return this._abortFollowers();
      this._renderControls();
      if (this._running && this._timeline().length) this._startTick();
      return;
    }
    this._cleanupListeners();
    this._tabReturn = null;
    // When the browser paused the clock we held every other file, so
    // removing a group can leave no moving element to signal play intent.
    const held = this._running && this._waitingClock &&
      this._waitingClock === this._hiddenClock && vs.every(v => this.videos.includes(v));
    this.videos = vs;
    if (!seen.has(this._hiddenClock)) this._hiddenClock = null;
    if (!seen.has(this._reviewClock)) this._reviewClock = null;
    if (!seen.has(this._previousClock)) this._previousClock = null;
    if (this._waitingClock && this._waitingClock !== this._master()) this._waitingClock = null;
    this._flushStarts(true);
    this._running = !!(held && this._waitingClock) || this._timeline().some(v=>!v.paused&&!v.ended);

    // A removed clock may promote a previously failed follower.
    const newMaster = this._playbackClock();
    if (this._running && newMaster && (newMaster.error || this._failedSeeks.has(newMaster) || this._blocked.has(newMaster))) {
      this._abortFollowers();
    }

    if (!this.videos.length) {
      this._dom.ctrls.classList.add('hidden');
      this._stopTick();
      return;
    }
    this._dom.ctrls.classList.remove('hidden');

    // Wire per-video listeners so the play/pause icon and seek bar reflect state.
    for (const v of this.videos) {
      const onState = event => {
        if (event.type === 'waiting') return this._waitForClock(v);
        // A browser can suspend only the hidden video clock while an
        // audible follower keeps playing. Hidden frames may never tick.
        if (event.type === 'pause' && this._running && this._suspendedRestore(v) &&
            v === this._master()) this._holdFollowers(v);
        if (event.type === 'playing' && this._running && this._waitingClock === v &&
            v === this._master() && !v.paused && !v.seeking && v.readyState >= 3) {
          // Resume on this event rather than waiting for a throttled frame.
          this._stopTick();
          return this._tick();
        }
        if (event.type === 'error') return this._mediaFailure(v);
        if (event.type === 'seeked') this._recordSeek(v);
        if (event.type === 'play' && v === this._master() && !v.paused) {
          this._running = true;
          if (this._playbackClock()?.error) return this._abortFollowers();
          this._startTick();
        }
        if(event.type==='ended' && v===this._master() && v.ended && this._running){
          if (this._playbackClock()?.error) return this._abortFollowers();
          this._playTimeline(true);
        }
        this._renderControls();
      };
      v.addEventListener('waiting',  onState); this._listeners.push([v, 'waiting', onState]);
      v.addEventListener('playing',  onState); this._listeners.push([v, 'playing', onState]);
      v.addEventListener('error',    onState); this._listeners.push([v, 'error', onState]);
      v.addEventListener('play',     onState); this._listeners.push([v, 'play', onState]);
      v.addEventListener('pause',    onState); this._listeners.push([v, 'pause', onState]);
      v.addEventListener('ended',    onState); this._listeners.push([v, 'ended', onState]);
      v.addEventListener('seeked',   onState); this._listeners.push([v, 'seeked', onState]);
    }
    this._renderControls();
    if (this._running && this._timeline().length) this._startTick();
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

  _master(exclude = null) {
    let best = null;
    for (const v of this.videos) {
      if (v === exclude || v._isLive || !Number.isFinite(v.duration) || v.duration <= 0) continue;
      if (!best || v.duration > best.duration) best = v;
    }
    return best;
  }

  _lostDuration(v) {
    return !Number.isFinite(v.duration) || v.duration <= 0;
  }

  // A decode failure can clear duration before the error event arrives.
  // Keep the last clock for failure handling, but never use its invalid
  // duration for the timeline UI. refresh() drops detached references.
  _playbackClock() {
    const current = this._master();
    const previous = this._previousClock;
    if (this._running && previous && previous !== current && !previous._isLive &&
        this._lostDuration(previous)) {
      return previous.error ? previous : current;
    }
    this._previousClock = this._running ? current : null;
    return current;
  }

  currentTime(){return this._master()?.currentTime || 0;}

  // A replaced video may reject a seek while other groups still need the clock.
  _seekFollower(v, t) {
    if (this._failedSeeks.has(v)) return false;
    try {
      v.currentTime = t;
      return true;
    } catch {
      this._failedSeeks.add(v);
      this._restoreRate(v);
      try { v.pause(); } catch { /* Already detached. */ }
      return false;
    }
  }

  // A decode error may arrive long after the play promise has resolved.
  _mediaFailure(v) {
    if (v._isLive || !v.error || !this.videos.includes(v)) return;
    this._loopTiming = null;
    if (this._playbackClock() === v || this._waitingClock === v) {
      this._abortFollowers();
      return;
    }
    if (!v.paused) v.pause();
    this._samples.delete(v);
    this._restoreRate(v);
    this._renderControls();
  }

  // Keep the clock playing so the browser can refill its buffer. A
  // follower waiting for data must never stall the other tracks.
  _waitForClock(v, joining = false) {
    if (this._loopTiming?.follower === v && v.readyState < 3) this._loopTiming = null;
    const pendingSeek = joining && v.seeking;
    if (!this._running || v !== this._master() || v.paused || v.ended ||
        v.error || (v.readyState >= 3 && !pendingSeek)) return;
    this._holdFollowers(v);
    this._startTick();
  }

  _holdFollowers(v) {
    this._loopTiming = null;
    this._waitingClock = v;
    this._flushStarts();
    this._restoreRates();
    for (const follower of this._timeline()) {
      if (follower !== v && !follower.paused) follower.pause();
    }
  }

  _start(v) {
    if (this._waitingClock && !v._isLive && v !== this._waitingClock) return;
    if (!v._isLive && v.error) return;
    if (!v.paused || this._blocked.has(v) || this._failedSeeks.has(v)) return;
    const attempt = this._blocked;
    const muted = v.muted;
    v.play().catch(err => {
      if (err?.name === 'AbortError' || attempt !== this._blocked || !this.videos.includes(v) || (!v._isLive && !this._running)) return;
      // Only a policy denial may be retried when the effective mute changes.
      this._blocked.set(v, err?.name === 'NotAllowedError' ? muted : null);
      // play() can reject before a media error is available.
      const lostClock = v === this._previousClock && !v._isLive && this._lostDuration(v);
      if (this._running && (lostClock || this._master() === v)) {
        this._abortFollowers();
      }
    });
  }

  // A sound control can give a policy-blocked LED clip another chance to
  // join the running timeline. Never restart the group or an idle transport.
  _retryAudio(v) {
    const deniedMute = this._blocked.get(v);
    if (typeof deniedMute !== 'boolean' || deniedMute === v.muted) return;
    if (!this._running || this._waitingClock || !this.videos.includes(v)) return;
    if (!v.paused || v._isLive || v.ended || v.error || this._lostDuration(v) ||
        this._failedSeeks.has(v)) return;
    const master = this._master();
    if (!master || master === v || master.paused || master.ended || master.error ||
        master.readyState < 3 || master.seeking) return;
    const t = master.currentTime;
    if (!Number.isFinite(t) || t < 0 || t >= v.duration) return;
    if (!this._seekFollower(v, t)) return;
    this._blocked.delete(v);
    this._start(v);
  }

  _abortFollowers() {
    this._hiddenClock = null;
    this._tabReturn = null;
    this._loopTiming = null;
    this._waitingClock = null;
    this._flushStarts();
    this._running = false;
    this._previousClock = null;
    for (const v of this._timeline()) {
      if (!v.paused) v.pause();
    }
    this._stopTick();
    this._renderControls();
  }

  isPlaying() {
    return this.videos.some(v => !v.paused && !v.ended);
  }

  // Edge can start a muted video-only track ahead of a track with decoded audio.
  // Give the audio clock a short lead without delaying an audible user gesture.
  _startTogether(clips, t, delay) {
    this._flushStarts(false);
    const allPaused = clips.every(v => v.paused);
    const noLive   = clips.every(v => Number.isFinite(v.duration));
    const mixed = t === 0 && allPaused && noLive && !this.benchmarkActive
      && clips.some(v => v.webkitAudioDecodedByteCount > 0)
      && clips.some(v => v.muted === true && v.webkitAudioDecodedByteCount === 0);
    if (mixed) {
      const timing = this._loopTiming;
      if (timing) timing.started = performance.now();
      for (const v of clips)
        if (v.muted === true && v.webkitAudioDecodedByteCount === 0) this._pendingStarts.push(v);
        else this._start(v);
      // Keep the fixed lead unless the follower actually advances on this rewind.
      this._startTimer = setTimeout(() => this._flushStarts(true), 22);
      if (timing && delay < 22)
        this._startProbe = setTimeout(() => this._tryEarlyStart(timing), Math.max(4, delay));
    } else {
      for (const v of clips) this._start(v);
    }
  }
  _tryEarlyStart(timing) {
    if (this._loopTiming !== timing || !this._running || !this.loopTrial) return;
    const {master, follower} = timing;
    if (!this._pendingStarts.includes(master) || !master.paused || master.error ||
        !master.muted || !follower.muted || master.playbackRate !== 1 || follower.playbackRate !== 1 ||
        follower.paused || follower.ended || follower.seeking || follower.error || follower.readyState < 3)
      return;
    const t = follower.currentTime;
    const elapsed = performance.now() - timing.started;
    if (!(t > 0 && t <= .04 && elapsed >= 0 && elapsed < 22)) return;
    timing.delay = elapsed;
    this.loopTrial.shortened++;
    this._flushStarts(true);
  }
  _flushStarts(run = false) {
    clearTimeout(this._startTimer); this._startTimer = null;
    clearTimeout(this._startProbe); this._startProbe = null;
    if (!this._pendingStarts.length) return;
    const pending = this._pendingStarts.splice(0);
    if (!run || !this._running) return;
    if (this._playbackClock()?.error) return this._abortFollowers();
    // Timer jitter can look like extra decoder lag on the master.
    // Discard late starts rather than advancing the next loop by mistake.
    const timing = this._loopTiming;
    if (timing) {
      const elapsed = performance.now() - timing.started;
      if (elapsed > timing.delay + 2) this._loopTiming = null;
      else timing.delay = Math.max(timing.delay, elapsed);
    }
    pending.filter(v => this.videos.includes(v)).forEach(v => this._start(v));
    this._startTick();
  }

  // A slow project restore must respect playback commands issued while
  // groups load. Refreshing the list of videos leaves this check intact.
  capturePlaybackIntent() {
    const seq = this._intentSeq;
    return () => this._intentSeq === seq;
  }

  play() {
    this._intentSeq++;
    // A ready clock no longer needs a hold. Start audible tracks in the
    // user's Play gesture instead of deferring them to a frame callback.
    if (this._waitingClock?.readyState >= 3 && !this._waitingClock.seeking) this._waitingClock = null;
    this._reviewClock = null;
    this._previousClock = null;
    this._failedSeeks = new WeakSet();
    this._playTimeline();
  }

  // Automatic loops keep failed sources isolated until the user retries.
  _playTimeline(restart = false) {
    this._tabReturn = null;
    const prior = this._loopTiming;
    this._loopTiming = null;
    if (!this.videos.length) return;
    const timeline = this._timeline();
    // A fresh map invalidates late rejections. Preserve settled refusals on
    // automatic rewinds, including an audible policy denial (false).
    const previous = this._blocked;
    this._blocked = new WeakMap();
    if (restart) {
      for (const v of this.videos) {
        if (previous.has(v)) this._blocked.set(v, previous.get(v));
      }
    }
    this._running=timeline.length>0;
    const master=this._playbackClock();
    if (this._waitingClock !== master) this._waitingClock = null;
    if (master?.error || this._blocked.has(master)) {
      this._abortFollowers();
      for (const v of this._live()) this._start(v);
      return;
    }
    if (master && (master.ended || master.currentTime >= master.duration)) {
      if (this.seek(0, restart) === false) return;
    }
    const t=this.currentTime();
    const clips=[];
    for(const v of timeline){
      if (v.error || this._blocked.has(v) || this._failedSeeks.has(v)) continue;
      if (t >= v.duration) {
        v.pause();
        if (v !== master && !v.seeking && Number.isFinite(v.duration) && v.duration > 0) {
          const target = holdTime(v.duration);
          if (v.currentTime < target - 1e-6) this._seekFollower(v, target);
        }
        continue;
      }
      if (v !== master && Math.abs(v.currentTime - t) > .04 && !this._seekFollower(v, t)) continue;
      clips.push(v);
    }
    // Only a repeat rewind of the same muted pair can reuse clock samples.
    // Keep the original lead on user play and the first automatic loop.
    let delay = 22;
    if (this.loopTrial && restart && t === 0 && timeline.length === 2 && clips.length === 2 &&
        !this.benchmarkActive && master?.webkitAudioDecodedByteCount === 0 &&
        clips.every(v => v.paused && v.muted === true && v.playbackRate === 1)) {
      const follower = clips.find(v => v !== master);
      if (follower?.webkitAudioDecodedByteCount > 0) {
        if (prior?.master === master && prior.follower === follower)
          delay = nextLoopDelay(prior.delay, prior.samples);
        this.loopTrial.eligible++;
        this._loopTiming = {master, follower, delay: 22, samples: [], last: 0};
      }
    }
    this._startTogether(clips,t,delay);
    for(const v of this._live())this._start(v);
    if(timeline.length)this._startTick();
  }

  pause() {
    this._hiddenClock = null;
    this._tabReturn = null;
    this._intentSeq++;
    this._loopTiming = null;
    this._flushStarts();
    this._running = false;
    this._previousClock = null;
    this._stopTick();
    for (const v of this.videos) v.pause();

    // Freeze the review frame against the paused master, not the last RAF.
    this._reviewClock = this._master();
    this._alignPaused(this._reviewClock);
    this._renderControls();
  }

  _suspendedRestore(prior) {
    if (!prior || prior !== this._hiddenClock || !prior.paused || prior.ended || prior.error) return false;
    if (this._blocked.has(prior) || this._failedSeeks.has(prior)) return false;
    const t = prior.currentTime, d = prior.duration;
    return Number.isFinite(t) && t >= 0 && Number.isFinite(d) && t < d;
  }

  // During restore, refresh() can promote a longer, still-paused clip.
  // Take the time from the old clock before the next tick sees the new one.
  joinRestored(video, restored) {
    if (!this.videos.includes(video) || !this.videos.every(v => restored.has(v))) return;
    if (!video.paused || video.ended || video.error || this._blocked.has(video) ||
        this._failedSeeks.has(video)) return;
    const prior = this._master(video);
    if (this._suspendedRestore(prior)) {
      // refresh() sees paused elements and loses the running state. Keep
      // the same scene's position without starting media in a hidden tab.
      if (video === this._master()) {
        if (!this._seekFollower(video, prior.currentTime)) return this._abortFollowers();
        this._hiddenClock = video;
      }
      this._running = true;
      // The old clock's pause event may still be queued after promotion.
      this._holdFollowers(this._hiddenClock);
      return;
    }
    if (!this.isPlaying()) return;
    if (video._isLive) {
      this._start(video);
      return;
    }
    if (this._lostDuration(video)) return;

    if (prior && (!this._running || prior.paused || prior.ended || prior.error)) return;
    // When only live streams were playing, the first finite clip begins at zero.
    if (!prior && !this._live().some(v => !v.paused && !v.ended && !v.error)) return;
    const t = prior ? prior.currentTime : 0;
    if (!Number.isFinite(t) || t < 0) return;
    if (t >= video.duration) {
      this._seekFollower(video, holdTime(video.duration));
      return;
    }
    if (Math.abs(video.currentTime - t) > .04 && !this._seekFollower(video, t)) {
      if (video === this._master()) this._abortFollowers();
      return;
    }
    this._running = true;
    this._start(video);
    if (prior && prior === this._hiddenClock && video === this._master()) this._hiddenClock = video;
    // The new clock can still be seeking when play() returns. Hold the
    // other clips now, without relying on a later waiting event.
    if (video.seeking || video.readyState < 3) this._waitForClock(video, true);
    this._startTick();
    this._renderControls();
  }

  // A longer clip may have become the master after the user paused or
  // scrubbed. Keep the original review position if the scene still owns it.
  alignRestored(restored) {
    const clock = this._reviewClock;
    if (!clock || this._running || !this.videos.includes(clock)) return;
    if (!this.videos.every(v => v.paused && restored.has(v))) return;
    this._alignPaused(clock);
    this._renderControls();
  }

  _alignPaused(master) {
    const t = master?.currentTime;
    if (master && !master.error && Number.isFinite(t) && t >= 0) {
      for (const v of this._timeline()) {
        if (v === master || v.error || !Number.isFinite(v.duration) || v.duration <= 0) continue;
        const target = t >= v.duration ? holdTime(v.duration) : t;
        if (t >= v.duration ? v.currentTime >= target - 1e-6 : Math.abs(target - v.currentTime) <= 0.040001) continue;
        this._seekFollower(v, target);
      }
    }
  }

  toggle() {
    if (this.isPlaying()) this.pause();
    else this.play();
  }

  seek(time, automaticLoop = false) {
    if (!Number.isFinite(time)) return;
    this._tabReturn = null;
    this._intentSeq++;
    this._reviewClock = null;
    const t = Math.max(0, Math.min(this.duration(), time));
    const master = this._playbackClock();
    if (master?.error) {
      this._abortFollowers();
      return false;
    }
    const delayedClock = this._running && this._pendingStarts.includes(master);
    const moving = master && ((!master.paused && !master.ended) || delayedClock);
    // A scrub supersedes the staggered start. Position each clip before starting it.
    this._flushStarts();
    this._restoreRates();
    this._loopTiming = null;
    this._nextAlign = new WeakMap();
    if (master) {
      try {
        master.currentTime = t;
      } catch {
        this._failedSeeks.add(master);
        this._abortFollowers();
        return false;
      }
    }
    for (const v of this._timeline()) {
      if (v === master || v.error || (automaticLoop && this._blocked.has(v))) continue;
      if (!Number.isFinite(v.duration) || v.duration <= 0) continue;
      if (t >= v.duration) {
        v.pause();
        this._seekFollower(v, holdTime(v.duration));
      } else {
        if (!this._seekFollower(v, t)) continue;
        if (moving && v.paused) this._start(v);
      }
    }
    if (!moving) this._reviewClock = master;
    if (delayedClock) this._start(master);
    if (moving) this._startTick();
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
      // Keep the 0..1000 range and the low-write playback indicator.
      // Paused review and input use steps no larger than 10 ms.
      const precision = 10 ** Math.max(0, Math.ceil(Math.log10(D / 10 || 1)));
      const step = String(1 / precision);
      if (this._dom.seek.step !== step) this._dom.seek.step = step;
      const scale = master?.paused ? precision : 1;
      const seekVal = D > 0 ? String(Math.round((t / D) * 1000 * scale) / scale) : '0';
      if (seekVal !== this._dom.seek.value) this._dom.seek.value = seekVal;
    }

    if (this._dom.live && hasLive !== visibility.hasLive) {
      this._dom.live.classList.toggle('hidden', !hasLive);
      visibility.hasLive = hasLive;
    }
  }

  visibilityChanged(hidden) {
    this._loopTiming = null;
    const master = this._playbackClock();
    if (this._running && master?.error) return this._abortFollowers();
    if (hidden) {
      this._tabReturn = null;
      this._flushStarts(true);
      this._restoreRates();
      this._hiddenClock = this._running && master && !master.paused ? master : null;
      return;
    }
    const previous = this._hiddenClock;
    this._hiddenClock = null;
    if (!master || previous !== master || !this._running || master.error ||
        master.ended || this._blocked.has(master)) return;
    this._nextAlign = new WeakMap();
    this._stopTick();
    // Audible tracks cannot use rate trimming. Check each returning clip
    // once against a single frame at 25 fps after any pending seek settles.
    const pending = new Set(this._timeline().filter(v => v !== master && !v.error &&
      !this._blocked.has(v) && !this._failedSeeks.has(v)));
    this._tabReturn = pending.size ? {master, pending} : null;
    this._start(master);
    this._startTick();
  }

  _restoreRate(video) {
    this._driftSince?.delete(video);
    const orig = this._trim.get(video);
    if (orig === undefined) return;
    video.playbackRate = orig;
    this._trim.delete(video);
  }

  _restoreRates() {
    this._samples = new WeakMap();
    this._driftSince=new WeakMap();
    for (const [video,rate] of this._trim) video.playbackRate=rate;
    this._trim.clear();
  }

  _fineSync(video,master,action,now) {
    if (video.muted !== true || this.benchmarkActive) {
      this._restoreRate(video);
      return;
    }
    const delta=master.currentTime-video.currentTime;
    const active=this._trim.has(video);
    const eligible=action==='none' && !video.paused && !video.seeking &&
      !video.ended && video.readyState>=3 && master.readyState>=3 &&
      master.playbackRate===1 && Number.isFinite(video.duration) &&
      Number.isFinite(delta) && Math.abs(delta)<=.12;
    if(active && (!eligible || Math.abs(delta)<.012)) {
      video.playbackRate=this._trim.get(video);
      this._trim.delete(video);
      this._driftSince.delete(video);
      return;
    }
    if(!eligible || (!active && (video.playbackRate!==1 || Math.abs(delta)<.025))) {
      this._driftSince?.delete(video);
      return;
    }
    this._driftSince ??= new WeakMap();
    if(!this._driftSince.has(video)) this._driftSince.set(video,now);
    if(now-this._driftSince.get(video)<350) return;
    if(!active) this._trim.set(video,video.playbackRate);
    const rate=delta>0?1.025:.975;
    if(video.playbackRate!==rate) video.playbackRate=rate;
  }

  _recordSeek(v) {
    const sample = this._samples.get(v);
    if (!sample || sample.lag !== undefined) return;
    const { master, target } = sample;
    if (!v.muted || v.error || master.error || master !== this._master() || master.paused || master.seeking || v.paused ||
        v.seeking || master.playbackRate !== 1 || v.playbackRate !== 1 ||
        Math.abs(v.currentTime - target) > .04 || this.benchmarkActive) {
      this._samples.delete(v);
      return;
    }
    sample.lag = master.currentTime - v.currentTime;
  }

  _alignmentTarget(v, master, t, now) {
    const prev = this._samples.get(v);
    this._samples.delete(v);
    if (v.muted !== true || this.benchmarkActive || master.error || v.playbackRate !== 1 || master.playbackRate !== 1 ||
        master.readyState < 3 || v.readyState < 3 || t <= v.currentTime) return t;
    const lag = prev && prev.master === master && now - prev.at <= 800 &&
      Math.abs(t - v.currentTime - prev.lag) <= .040001 ? prev.lag : undefined;
    const lead = seekOffset(prev?.second, prev?.first, lag);
    // Leave enough playback time for the existing 2.5% trim to settle.
    if (lead && t + 5 < v.duration) return t + lead;
    this._samples.set(v, { master, target: t, at: now, first: lag, second: prev?.first });
    return t;
  }

  _sampleLoop(master, t) {
    const timing = this._loopTiming;
    if (timing.samples.length === 3 || t < .1) return;
    const v = timing.follower;
    if (master !== timing.master || t > .3 || this.benchmarkActive ||
        master.seeking || v.seeking || v.paused || v.ended || v.error ||
        !master.muted || !v.muted || master.readyState < 3 || v.readyState < 3 ||
        master.playbackRate !== 1 || v.playbackRate !== 1) {
      this._loopTiming = null;
      return;
    }
    if (t - timing.last >= .04 - 1e-9) {
      timing.samples.push(t - v.currentTime);
      timing.last = t;
    }
  }

  _tick(fallback = false){
    this._raf=0;
    if (this._pendingStarts.length) return;
    const master=this._playbackClock();
    if (this._tabReturn && this._tabReturn.master !== master) this._tabReturn = null;
    if (master?.error || this._waitingClock?.error) return this._abortFollowers();
    if(!master||master.paused||master.ended){this._restoreRates();this._renderControls();return;}
    const recovering = this._waitingClock === master;
    if (recovering && (master.readyState < 3 || master.seeking)) {
      this._startTick();
      return;
    }
    this._waitingClock = null;
    if (fallback && !master.seeking) this.onFrameStall?.();
    const t=master.currentTime;
    if (this._loopTiming) this._sampleLoop(master, t);
    if(!master.seeking && this.videos.length>1){
      const now=performance.now();
      const pending = this._tabReturn?.pending;
      for(const v of this.videos){
        if (v.error) this._samples.delete(v);
        if(v===master||v._isLive||v.error||this._blocked.has(v)||this._failedSeeks.has(v)){
          pending?.delete(v);
          continue;
        }
        const returning = pending?.has(v);
        // A paused clip may need play() to load its next frame. Keep the
        // normal resume and end-of-clip handling independent of its buffer.
        if (returning && (v.seeking || (t < v.duration && !v.paused &&
            (master.readyState < 3 || v.readyState < 2)))) continue;
        if (returning) pending.delete(v);
        const action=followerAction(t,v.duration,v.currentTime,v.paused,v.seeking,
          returning ? .040001 : undefined);
        if (action !== 'align' && !v.seeking) this._samples.delete(v);
        this._fineSync(v,master,action,now);
        if(action==='hold'){v.pause();this._seekFollower(v, holdTime(v.duration));}
        if (action === 'resume') {
          const aligned = recovering && !v.ended && Math.abs(v.currentTime - t) <= .040001;
          if (aligned || this._seekFollower(v, t)) this._start(v);
        }
        if(action==='align'&&v.readyState>=2&&now>=(this._nextAlign.get(v)||0)){
          const target = this._alignmentTarget(v, master, t, now);
          if (!this._seekFollower(v, target)) {
            this._samples.delete(v);
            continue;
          }
          this._nextAlign.set(v,now+500);
        }
      }
      if (pending?.size === 0) this._tabReturn = null;
    }
    this._renderControls();
    this._startTick();
  }

  _startTick() {
    if (this._raf) return;
    this._raf = requestPlaybackTick(this._tick);
  }
  _stopTick() {
    this._restoreRates();
    if (this._raf) this._raf();
    this._raf = 0;
  }

  _cleanupListeners() {
    this._loopTiming = null;
    this._restoreRates();
    for (const [el, evt, fn] of this._listeners) el.removeEventListener(evt, fn);
    this._listeners = [];
  }
}
