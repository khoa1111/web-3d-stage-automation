// Application bootstrap. Wires the file loader, 3D viewer, 2D editor,
// LED manager, undo stack, sections manager and the surrounding UI together.

import { LedManager } from './ledManager.js';
import { Viewer3D } from './viewer3d.js';
import { Editor2D, GROUP_ALL } from './editor2d.js';
import { UI } from './ui.js';
import { UndoStack } from './undoStack.js';
import { SectionsManager } from './sectionsManager.js';
import { SceneManager } from './scenes.js';
import { loadModelFromFile } from './fileLoader.js';
import { $, looksLikeLed, readFileAsDataURL, setStatus, toast } from './utils.js';
import { i18n, t } from './i18n.js';

// ============ Module instances ============

// Tracks the most recently-loaded model File. Set by handle3DFile() below;
// read by SectionsManager when "Save with assets" is requested. Declared at
// the top so the SectionsManager closure can capture it before initialization.
let _currentModelFile = null;

const ledManager = new LedManager();
const threeContainer = $('#three-container');
const viewer = new Viewer3D(threeContainer, ledManager);
const canvas2d = $('#canvas2d');
const editor = new Editor2D(canvas2d, ledManager);
const ui = new UI(ledManager, viewer, editor);
ledManager.on('structure', () => {
  viewer.refreshMeshIndex();
  ui.setModel(viewer.modelRoot);
});
const undo = new UndoStack(ledManager, editor, { max: 5 });
const sections = new SectionsManager(ledManager, viewer, editor, undo, {
  getModelFile: () => _currentModelFile,
  loadModelFromFile: (file) => handle3DFile(file, true),
  loadMapledFromFile: (file) => loadMapledFile(file),
  loadMapledFromUrl: (groupName, url, kind) => loadMapledFromUrl(groupName, url, kind),
  getScenes: () => scenes, // SceneManager (declared below); read at save/load time
});

// 3D mapled overlay (depends on editor; construct after both exist).
viewer.attachEditor(editor);

// Make toast() reachable from undoStack and the UI without circular import.
window.__toast = toast;

// Wire editor "transaction-start" → undo snapshot.
editor.addEventListener('transaction-start', (e) => {
  undo.pushSnapshot(e.detail?.kind || 'edit-2d');
});

// ============ i18n bootstrap ============
document.documentElement.setAttribute('lang', i18n.lang);
i18n.applyTo(document);

function refreshLangToggle() {
  const isVi = i18n.lang === 'vi';
  $('#lang-opt-vi')?.classList.toggle('is-active', isVi);
  $('#lang-opt-en')?.classList.toggle('is-active', !isVi);
}
refreshLangToggle();
$('#btn-lang').addEventListener('click', () => {
  i18n.toggle();
  refreshLangToggle();
  toast(t('toast.langChanged'), 'info', 1800);
  updateModeStatus();
  updateFreezeAllLabel();
  rebuildGroupDropdown();
});

// ============ Mode switching ============

function setMode(mode) {
  const v3 = $('#view-3d'), v2 = $('#view-2d');
  const b3 = $('#mode-3d'), b2 = $('#mode-2d');
  const isThree = _viewerMode || mode === '3d';
  v3.classList.toggle('view-active', isThree);
  v2.classList.toggle('view-active', !isThree);
  b3.classList.toggle('active', isThree);
  b2.classList.toggle('active', !isThree);
  b3.setAttribute('aria-selected', String(isThree));
  b2.setAttribute('aria-selected', String(!isThree));
  updateModeStatus();

  viewer.setActive(isThree);
  if (isThree) requestAnimationFrame(() => viewer.resize());
  else requestAnimationFrame(() => { editor.resize(); });
}

function updateModeStatus() {
  const v2 = $('#view-2d');
  const isThree = !v2.classList.contains('view-active');
  $('#status-mode').textContent = `${t('status.mode')}: ${isThree ? t('status.mode.3d') : t('status.mode.2d')}`;
}
$('#mode-3d').addEventListener('click', () => setMode('3d'));
$('#mode-2d').addEventListener('click', () => setMode('2d'));

// ============ 3D file handling ============
async function handle3DFile(file, propagateError = false) {
  if (!file) return;
  showLoading(`${t('toast.loaded')} ${file.name}…`);
  try {
    const { root, fileName, modelFile = file } = await loadModelFromFile(file);
    _currentModelFile = modelFile;
    afterModelLoaded(root, fileName);
    toast(`${t('toast.loaded')} ${fileName}`, 'success');
  } catch (err) {
    console.error(err);
    toast(err.message || 'Failed to load 3D file', 'error', 6000);
    setStatus(`Error: ${err.message}`);
    if (propagateError) throw err;
  } finally {
    hideLoading();
  }
}

function afterModelLoaded(root, fileName) {
  ledManager.setModelRoot(root);
  viewer.setModel(root);
  ui.setModel(root);
  undo.clear();
  setStatus(`${t('toast.loaded')}: ${fileName} · ${countMeshes(root)} ${t('stat.leds')}`);
  setMode('3d');
}

function countMeshes(root) {
  let n = 0;
  root.traverse((o) => { if (o.isMesh) n++; });
  return n;
}

$('#file-3d').addEventListener('change', (e) => {
  const input = e.currentTarget;
  const file = input.files[0];
  input.value = '';
  handle3DFile(file);
});

// ============ Mapled image / video ============
let _mapledObjectUrls = []; // we keep a few for per-group videos

$('#file-mapled').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try { await loadMapledFile(file); }
  catch (err) { toast(err.message, 'error'); }
});

// Open a file picker scoped to a specific LED group: switch to that group so
// the loaded image/video is assigned to it, then trigger the hidden input.
function importMapledForGroup(groupName) {
  editor.setActiveGroup(groupName);
  const dd = $('#group-active');
  if (dd) dd.value = groupName;
  const input = $('#file-mapled');
  input.value = '';
  input.click();
}

async function loadMapledFile(file) {
  const destination = _viewerMode ? { scene: scenes.currentScene, group: editor.activeGroup } : null;
  const destinationIsCurrent = () => !destination ||
    (destination.scene === scenes.currentScene && destination.group === editor.activeGroup);
  const warnDestinationChanged = () => toast(t('viewer.mediaDestinationChanged'), 'warn');
  const applyMedia = (media) => {
    const previous = destination ? editor.getGroupsMap().get(destination.group) : null;
    const previousWidth = previous?.image?.videoWidth || previous?.image?.naturalWidth;
    const placement = previousWidth ? { x: previous.x, y: previous.y, scale: previous.scale } : null;
    editor.setMapledImage(media, file);
    if (placement) {
      const width = media.videoWidth || media.naturalWidth;
      Object.assign(editor.getGroupsMap().get(destination.group), placement, {
        scale: placement.scale * previousWidth / width,
      });
    } else editor.autoFitMapled();
  };
  if (file.type.startsWith('video/') || /\.(mp4|webm|mov|m4v|ogv)$/i.test(file.name)) {
    const url = URL.createObjectURL(file);
    _mapledObjectUrls.push(url);
    const video = document.createElement('video');
    video.src = url;
    video.loop = false;
    video.muted = true;
    video.playsInline = true;
    video.crossOrigin = 'anonymous';
    await new Promise((res, rej) => {
      video.addEventListener('loadeddata', res, { once: true });
      video.addEventListener('error', () => rej(new Error('Could not read video')), { once: true });
    });
    if (!destinationIsCurrent()) {
      URL.revokeObjectURL(url);
      warnDestinationChanged();
      return;
    }
    applyMedia(video);
    videoSync.refresh();
    videoSync.play();
    if (!_viewerMode) setMode('2d');
    toast(t('toast.videoLoaded', { w: video.videoWidth, h: video.videoHeight, time: formatTime(video.duration) }), 'success');
  } else if (file.type.startsWith('image/')) {
    try {
      const url = await readFileAsDataURL(file);
      const img = new Image();
      await new Promise((res, rej) => {
        img.onload = res;
        img.onerror = () => rej(new Error('Could not read image'));
        img.src = url;
      });
      if (!destinationIsCurrent()) { warnDestinationChanged(); return; }
      applyMedia(img);
      videoSync.refresh();
      if (!_viewerMode) setMode('2d');
      toast(t('toast.imageLoaded', { w: img.naturalWidth, h: img.naturalHeight }), 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  } else {
    toast(t('toast.unsupported'), 'warn');
  }
}

// ============ Live stream ingest (camera / WebRTC-WHEP) ============
// Browsers can't read NDI directly; the practical route is an "NDI → virtual
// webcam" tool (NDI Tools Virtual Input / OBS virtual cam) picked up here via
// getUserMedia, or a low-latency WebRTC/WHEP feed (MediaMTX). Both routes funnel
// a live <video> into the SAME per-group mapled path the local-file loader uses —
// the 3D overlay already renders any HTMLVideoElement.

// Set while showing a shared /<slug> link read-only; suppresses edit-oriented
// side effects like auto-switching to the 2D mapping view.
let _viewerMode = false;

// Common tail: assign a ready <video> to the active group and refresh sync.
// streamInfo ({ url, kind }) is set for re-attachable sources (stream URL / WHEP)
// so the project remembers them; null for local capture devices.
function applyMapledVideo(groupName, video, live, streamInfo = null) {
  if (live) video._isLive = true;
  editor.setActiveGroup(groupName);
  const dd = $('#group-active');
  if (dd) dd.value = groupName;
  editor.setMapledImage(video, null, streamInfo); // no File → not embedded on save
  editor.autoFitMapled();
  videoSync.refresh();
  if (!live) videoSync.play();
  if (!_viewerMode) setMode('2d'); // viewer stays in 3D; the 2D view is hidden
  toast(t('toast.streamLoaded', { w: video.videoWidth || '?', h: video.videoHeight || '?' }), 'success');
}

async function attachLiveStream(groupName, stream) {
  const video = document.createElement('video');
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  await new Promise((res, rej) => {
    video.addEventListener('loadedmetadata', res, { once: true });
    video.addEventListener('error', () => rej(new Error('stream error')), { once: true });
  });
  await video.play().catch(() => {});
  applyMapledVideo(groupName, video, true);
}

async function loadMapledFromCamera(groupName) {
  if (!navigator.mediaDevices?.getUserMedia) { toast(t('toast.streamUnsupported'), 'warn'); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    await attachLiveStream(groupName, stream);
  } catch (err) {
    if (err?.name === 'NotAllowedError') return; // user denied / cancelled
    toast(t('toast.cameraFailed', { err: err.message || err.name }), 'error');
  }
}

async function loadMapledFromUrl(groupName, rawUrl, kind) {
  const url = (rawUrl || '').trim();
  if (!url) return;
  // WebRTC/WHEP: explicit kind, a webrtc:// scheme, or a MediaMTX-style /whep
  // path. These are negotiated over a peer connection, not loaded as a src.
  if (kind === 'whep' || /^webrtc:/i.test(url) || /\/whep\/?(\?|$)/i.test(url)) {
    return loadMapledFromWhep(groupName, url.replace(/^webrtc:\/\//i, 'https://'));
  }
  const video = document.createElement('video');
  video.crossOrigin = 'anonymous';
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.loop = false;
  try {
    const isHls = /\.m3u8(\?|$)/i.test(url);
    const nativeHls = video.canPlayType('application/vnd.apple.mpegurl');
    if (isHls && !nativeHls) {
      // hls.js for browsers without native HLS (Chrome/Firefox). Lazy-loaded
      // from CDN to keep the no-build, import-map convention of this project.
      const Hls = (await import('https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.mjs')).default;
      if (!Hls.isSupported()) throw new Error('HLS not supported here');
      const hls = new Hls();
      hls.loadSource(url);
      hls.attachMedia(video);
      video._hls = hls; // keep a reference so it isn't garbage-collected
    } else {
      video.src = url;
    }
    await new Promise((res, rej) => {
      video.addEventListener('loadedmetadata', res, { once: true });
      video.addEventListener('error', () => rej(new Error('Could not open URL')), { once: true });
      setTimeout(() => rej(new Error('Timed out')), 15000);
    });
    await video.play().catch(() => {});
    // A finite-duration URL (a plain file on a server) behaves like a normal
    // video, so let the timeline drive it; an endless stream stays "live".
    const live = !(isFinite(video.duration) && video.duration > 0);
    applyMapledVideo(groupName, video, live, { url, kind: 'url' });
  } catch (err) {
    toast(t('toast.streamFailed', { err: err.message || err.name }), 'error');
  }
}

// ============ WebRTC (WHEP) playback ============
// Pull a live WebRTC track from a WHEP endpoint (e.g. MediaMTX at
// http://host:8889/<path>/whep). WHEP is a single SDP offer/answer over HTTP:
// POST our offer as application/sdp, set the returned answer, attach the track.
// The resulting <video> flows through the same live-mapled path as everything
// else, and the URL is persisted so a shared project link reconnects it.

function _iceGatheringComplete(pc, timeoutMs = 2000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => { pc.removeEventListener('icegatheringstatechange', check); resolve(); };
    const check = () => { if (pc.iceGatheringState === 'complete') finish(); };
    pc.addEventListener('icegatheringstatechange', check);
    setTimeout(finish, timeoutMs); // proceed even if a candidate stalls
  });
}

async function connectWhep(url) {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.addTransceiver('audio', { direction: 'recvonly' });
  const stream = new MediaStream();
  pc.addEventListener('track', (e) => stream.addTrack(e.track));

  await pc.setLocalDescription(await pc.createOffer());
  await _iceGatheringComplete(pc);

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/sdp' },
    body: pc.localDescription.sdp,
  });
  if (!res.ok) throw new Error(`WHEP ${res.status}`);
  const answer = await res.text();
  await pc.setRemoteDescription({ type: 'answer', sdp: answer });
  return { pc, stream };
}

async function loadMapledFromWhep(groupName, url) {
  let pc = null;
  try {
    const conn = await connectWhep(url);
    pc = conn.pc;
    const video = document.createElement('video');
    video._pc = pc; // kept for GC + torn down by stopLiveStream on replace
    video.srcObject = conn.stream;
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    await new Promise((res, rej) => {
      video.addEventListener('loadedmetadata', res, { once: true });
      video.addEventListener('error', () => rej(new Error('stream error')), { once: true });
      setTimeout(() => rej(new Error('Timed out')), 15000);
    });
    await video.play().catch(() => {});
    applyMapledVideo(groupName, video, true, { url, kind: 'whep' });
  } catch (err) {
    if (pc) { try { pc.close(); } catch {} }
    toast(t('toast.streamFailed', { err: err.message || err.name }), 'error');
  }
}

// ============ Mapled source menu ============
// Small popup anchored to a Mapled button: pick where the group's media comes
// from. "Local file" reuses the existing picker; the others capture a live feed.
let _mapledMenuEl = null;
function closeMapledMenu() {
  if (_mapledMenuEl) { _mapledMenuEl.remove(); _mapledMenuEl = null; }
  document.removeEventListener('pointerdown', _onMapledMenuOutside, true);
  window.removeEventListener('keydown', _onMapledMenuKey, true);
  window.removeEventListener('resize', closeMapledMenu);
  window.removeEventListener('scroll', closeMapledMenu, true);
}
function _onMapledMenuOutside(e) {
  if (_mapledMenuEl && !_mapledMenuEl.contains(e.target)) closeMapledMenu();
}
function _onMapledMenuKey(e) {
  if (e.key === 'Escape') closeMapledMenu();
}
function openMapledMenu(groupName, anchorEl) {
  closeMapledMenu();
  const items = [
    [t('mapled.menu.file'),   () => importMapledForGroup(groupName)],
    [t('mapled.menu.camera'), () => loadMapledFromCamera(groupName)],
    [t('mapled.menu.whep'),   () => { const u = window.prompt(t('prompt.whepUrl')); if (u) loadMapledFromUrl(groupName, u, 'whep'); }],
  ];
  const menu = document.createElement('ul');
  menu.className = 'scene-menu mapled-source-menu';
  menu.setAttribute('role', 'menu');
  for (const [label, fn] of items) {
    const li = document.createElement('li');
    li.className = 'scene-menu-item';
    li.setAttribute('role', 'menuitem');
    li.textContent = label;
    li.addEventListener('click', () => { closeMapledMenu(); fn(); });
    menu.appendChild(li);
  }
  document.body.appendChild(menu);

  // Anchor under the button, flipped/clamped to stay on-screen.
  const r = anchorEl.getBoundingClientRect();
  menu.style.position = 'fixed';
  menu.style.bottom = 'auto';
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  let left = Math.min(r.left, window.innerWidth - mw - 8);
  let top = r.bottom + 4;
  if (top + mh > window.innerHeight - 8) top = r.top - mh - 4;
  menu.style.left = Math.max(8, left) + 'px';
  menu.style.top = Math.max(8, top) + 'px';
  _mapledMenuEl = menu;

  // Defer listener wiring so the opening click doesn't immediately dismiss it.
  setTimeout(() => {
    document.addEventListener('pointerdown', _onMapledMenuOutside, true);
    window.addEventListener('keydown', _onMapledMenuKey, true);
    window.addEventListener('resize', closeMapledMenu);
    window.addEventListener('scroll', closeMapledMenu, true);
  }, 0);
}

// ============ Multi-video sync ============
// Drives every per-group video from a single play/seek control. The longest
// video defines the global timeline; shorter videos pause at their last frame
// once the timeline scrubs past their duration.

class VideoSync {
  constructor() {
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
    for (const [, g] of editor.groupsWithState()) {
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

    if (!this.videos.length) {
      this._dom.ctrls.classList.add('hidden');
      this._stopTick();
      return;
    }
    this._dom.ctrls.classList.remove('hidden');

    // Wire per-video listeners so the play/pause icon and seek bar reflect state.
    for (const v of this.videos) {
      const onState = () => this._renderControls();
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

  // Time used as the global timeline cursor.
  currentTime() {
    // Use the longest unfinished video as the master clock; fall back to max.
    let master = null, maxD = -Infinity;
    for (const v of this._timeline()) {
      const d = isFinite(v.duration) ? v.duration : 0;
      if (d > maxD) { maxD = d; master = v; }
    }
    return master ? master.currentTime : 0;
  }

  isPlaying() {
    return this.videos.some(v => !v.paused && !v.ended);
  }

  play() {
    if (!this.videos.length) return;
    const timeline = this._timeline();
    // If every timeline video has reached its end, rewind to 0 before playing.
    const allEnded = timeline.length > 0 &&
      timeline.every(v => v.ended || v.currentTime >= (v.duration || 0) - 0.05);
    if (allEnded) this.seek(0);
    const t = this.currentTime();
    for (const v of timeline) {
      if (t >= v.duration - 0.05) {
        try { v.pause(); } catch {}
        continue;
      }
      v.play().catch(() => {});
    }
    for (const v of this._live()) v.play().catch(() => {});
    if (timeline.length) this._startTick();
  }

  pause() {
    for (const v of this.videos) { try { v.pause(); } catch {} }
    this._stopTick();
  }

  toggle() {
    if (this.isPlaying()) this.pause();
    else this.play();
  }

  seek(time) {
    const D = this.duration();
    const T = Math.max(0, Math.min(D, time));
    for (const v of this._timeline()) {
      if (T <= v.duration) {
        v.currentTime = T;
      } else {
        try { v.pause(); } catch {}
        v.currentTime = Math.max(0, v.duration - 0.01);
      }
    }
    this._renderControls();
  }

  _renderControls() {
    const hasTimeline = this._timeline().length > 0;
    const hasLive = this._live().length > 0;
    const D = this.duration();
    const t = this.currentTime();
    this._dom.play.textContent = this.isPlaying() ? '⏸' : '▶';
    // Seek bar + clock only make sense for finite videos; a live feed shows
    // a LIVE badge instead (play/pause still freezes/resumes the frame).
    this._dom.seek.classList.toggle('hidden', !hasTimeline);
    this._dom.time.classList.toggle('hidden', !hasTimeline);
    if (hasTimeline) {
      this._dom.time.textContent = `${formatTime(t)} / ${formatTime(D)}`;
      this._dom.seek.value = D > 0 ? String(Math.round((t / D) * 1000)) : '0';
    }
    this._dom.live?.classList.toggle('hidden', !hasLive);
  }

  // Auto-pause shorter videos as the longest plays past their length, and loop
  // the whole timeline back to 0 once the longest video reaches its end.
  _tick() {
    if (!this.isPlaying()) { this._raf = 0; return; }
    const timeline = this._timeline();
    const D = this.duration();
    const t = this.currentTime();
    if (timeline.length && D > 0 && t >= D - 0.05) {
      // Loop: rewind every timeline video and keep playing.
      this.seek(0);
      for (const v of timeline) v.play().catch(() => {});
    } else {
      for (const v of timeline) {
        if (t >= v.duration - 0.05 && !v.paused) {
          try { v.pause(); } catch {}
          v.currentTime = Math.max(0, v.duration - 0.01);
        }
      }
    }
    this._renderControls();
    this._raf = requestAnimationFrame(this._tick);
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

const videoSync = new VideoSync();

// Scene system: each scene stores the per-group media map. Switching scenes
// swaps the editor's media, so refresh the video sync and the 3D overlay.
const scenes = new SceneManager(editor, {
  onApply: () => {
    videoSync.refresh();
    editor.dispatchEvent(new CustomEvent('mapled-changed', { detail: { group: editor.activeGroup } }));
  },
});

const viewerMedia = document.createElement('div');
viewerMedia.className = 'viewer-media';
const viewerMediaGroup = document.createElement('select');
viewerMediaGroup.className = 'scene-current';
const viewerMediaButton = document.createElement('button');
viewerMediaButton.type = 'button';
viewerMediaButton.className = 'scene-current';
viewerMediaGroup.setAttribute('data-i18n-title', 'viewer.mediaGroup');
viewerMediaButton.setAttribute('data-i18n', 'toolbar.import');
viewerMedia.append(viewerMediaGroup, viewerMediaButton);
$('#view-3d .scene-hud .scene-sep').before(viewerMedia);
viewerMediaButton.addEventListener('click', () => importMapledForGroup(viewerMediaGroup.value));

function formatTime(sec) {
  if (!isFinite(sec)) return '00:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// ============ Auto-detect / Clear LEDs ============
$('#btn-autodetect').addEventListener('click', () => {
  if (!viewer.modelRoot) {
    toast(t('toast.import3dFirst'), 'warn');
    return;
  }
  undo.pushSnapshot('auto-detect');

  // Single batched mutation. Without this, each add() emits 'change', which
  // triggers the LED list rebuild + 3D overlay refresh + 2D editor render —
  // O(N²) work for N detected panels and a guaranteed UI freeze on a real
  // stage model. batch() defers all events until the entire detection is
  // done, so the UI only updates once.
  let total = 0;
  ledManager._inBatchAdd = true;
  ledManager.batch(() => {
    const LED_RE = /led|screen|display|panel/i;

    // Pass 1: meshes inside any node whose name contains a LED keyword.
    viewer.modelRoot.traverse((node) => {
      if (!node.isMesh && LED_RE.test(node.name || '')) {
        node.traverse((o) => {
          if (o.isMesh && !ledManager.has(o.uuid)) {
            if (ledManager.add(o)) total++;
          }
        });
      }
    });

    // Pass 2: meshes whose own name / material looks like a LED.
    viewer.modelRoot.traverse((o) => {
      if (o.isMesh && !ledManager.has(o.uuid) && looksLikeLed(o)) {
        if (ledManager.add(o)) total++;
      }
    });

    // Pass 3: meshes the same size as already-marked LEDs.
    if (ledManager.list().length > 0) {
      const pred = ledManager.sizePredicate(0.05);
      viewer.modelRoot.traverse((o) => {
        if (o.isMesh && !ledManager.has(o.uuid) && pred(o)) {
          if (ledManager.add(o)) total++;
        }
      });
    }
  });
  ledManager._inBatchAdd = false;

  if (total) toast(t('toast.detected', { n: total }), 'success');
  else toast(t('toast.detected.none'), 'info', 5000);
});

$('#btn-clear-led').addEventListener('click', () => {
  if (!ledManager.list().length) return;
  if (!confirm(t('toast.confirmClear'))) return;
  undo.pushSnapshot('clear-all-leds');
  ledManager._inBatchAdd = true;
  ledManager.batch(() => {
    for (const led of ledManager.list()) ledManager.remove(led.id);
  });
  ledManager._inBatchAdd = false;
});

// +LEDs: convert the objects currently highlighted in the 3D view into LEDs.
const addLedsBtn = $('#btn-add-leds');
addLedsBtn.addEventListener('click', () => {
  if (!viewer.hasHighlight()) { toast(t('toast.noHighlight'), 'warn'); return; }
  undo.pushSnapshot('add-led');
  const added = viewer.addHighlightedAsLeds();
  if (added.length) toast(t('toast.ledsAdded', { n: added.length }), 'success');
});
// Enable the button only while something is highlighted.
viewer.addEventListener('highlight-changed', () => {
  addLedsBtn.disabled = !viewer.hasHighlight();
});

// ============ 3D camera presets ============
$('#cam-front').addEventListener('click', () => viewer.setCameraPreset('front'));
$('#cam-top').addEventListener('click', () => viewer.setCameraPreset('top'));
$('#cam-left').addEventListener('click', () => viewer.setCameraPreset('left'));
$('#cam-right').addEventListener('click', () => viewer.setCameraPreset('right'));
$('#cam-iso').addEventListener('click', () => viewer.setCameraPreset('iso'));
$('#cam-fit').addEventListener('click', () => viewer.modelRoot && viewer.fitToObject(viewer.modelRoot));

const gridBtn = $('#toggle-grid');
gridBtn.addEventListener('click', () => {
  const on = !gridBtn.classList.contains('active');
  gridBtn.classList.toggle('active', on);
  viewer.setGridVisible(on);
});
const wireBtn = $('#toggle-wire');
wireBtn.addEventListener('click', () => {
  const on = !wireBtn.classList.contains('active');
  wireBtn.classList.toggle('active', on);
  viewer.setWireframe(on);
});
// Backface culling toggle. Active = cull backfaces (FrontSide); off = render
// both sides (DoubleSide) so the inside of single-sided imported geometry shows.
const backfaceBtn = $('#toggle-backface');
backfaceBtn.addEventListener('click', () => {
  const on = !backfaceBtn.classList.contains('active');
  backfaceBtn.classList.toggle('active', on);
  viewer.setBackfaceCulling(on);
});
// Dark material toggle. Active = override all model materials to flat dark gray.
const darkBtn = $('#toggle-dark');
darkBtn.addEventListener('click', () => {
  const on = !darkBtn.classList.contains('active');
  darkBtn.classList.toggle('active', on);
  viewer.setDarkMaterial(on);
});
// Field of view control.
const fovInput = $('#cam-fov');
const fovVal = $('#cam-fov-val');
fovInput.value = String(Math.round(viewer.getFov()));
fovVal.textContent = `${Math.round(viewer.getFov())}°`;
fovInput.addEventListener('input', (e) => {
  const v = parseFloat(e.target.value);
  viewer.setFov(v);
  fovVal.textContent = `${Math.round(v)}°`;
});
// Keep the FOV slider in sync when the camera is restored from a saved project.
window.addEventListener('viewer-camera-changed', () => {
  const f = Math.round(viewer.getFov());
  fovInput.value = String(f);
  fovVal.textContent = `${f}°`;
});

const overlay3dBtn = $('#toggle-overlay-3d');
overlay3dBtn.addEventListener('click', () => {
  const on = !overlay3dBtn.classList.contains('active');
  overlay3dBtn.classList.toggle('active', on);
  editor.setOverlay3dEnabled(on);
});

// Wrap ledManager mutation methods to push undo snapshots.
const _origAdd = ledManager.add.bind(ledManager);
const _origRemove = ledManager.remove.bind(ledManager);
const _origToggleByMesh = ledManager.toggleByMesh.bind(ledManager);
const _origAddGroup = ledManager.addGroup.bind(ledManager);
const _origRemoveGroup = ledManager.removeGroup.bind(ledManager);
const _origToggleGroup = ledManager.toggleGroup.bind(ledManager);

ledManager.add = function (mesh) {
  if (!ledManager.has(mesh.uuid) && !undo.isApplying && !ledManager._inBatchAdd) {
    undo.pushSnapshot('add-led');
  }
  return _origAdd(mesh);
};
ledManager.remove = function (id) {
  if (ledManager.leds.has(id) && !undo.isApplying && !ledManager._inBatchAdd) {
    undo.pushSnapshot('remove-led');
  }
  return _origRemove(id);
};
ledManager.toggleByMesh = function (mesh) {
  if (!undo.isApplying) undo.pushSnapshot('toggle-led');
  return _origToggleByMesh(mesh);
};
ledManager.addGroup = function (group) {
  if (!undo.isApplying) undo.pushSnapshot('add-led-group');
  return _origAddGroup(group);
};
ledManager.removeGroup = function (group) {
  if (!undo.isApplying) undo.pushSnapshot('remove-led-group');
  return _origRemoveGroup(group);
};
ledManager.toggleGroup = function (group) {
  if (!undo.isApplying) undo.pushSnapshot('toggle-led-group');
  return _origToggleGroup(group);
};

// ============ 2D toolbar ============
$('#scale-select').addEventListener('change', (e) => editor.setViewScale(parseFloat(e.target.value)));
const snapBtn = $('#toggle-snap');
snapBtn.addEventListener('click', () => {
  const on = !snapBtn.classList.contains('active');
  snapBtn.classList.toggle('active', on);
  editor.setSnap(on);
});

// Flip horizontal / vertical. Acts on the selected LEDs, or the mapled image
// when the Move tool is active / nothing is selected.
function doFlip(axis) {
  if (editor.flipTarget() === 'leds') {
    undo.pushSnapshot('flip-leds');
    if (!editor.flipSelectedLeds(axis)) toast(t('toast.noSelection'), 'warn');
  } else if (!editor.flipMapled(axis)) {
    toast(t('toast.noMapled'), 'warn');
  }
}
$('#flip-h').addEventListener('click', () => doFlip('h'));
$('#flip-v').addEventListener('click', () => doFlip('v'));

$('#mapled-opacity').addEventListener('input', (e) => editor.setMapledOpacity(+e.target.value / 100));
$('#auto-arrange').addEventListener('click', () => {
  if (!ledManager.list().length) { toast(t('toast.noLeds'), 'warn'); return; }
  undo.pushSnapshot('auto-arrange');
  const shape = $('#shape-mode')?.value || 'auto';
  if (shape === 'auto' && alignStageMapled()) return;
  const report = ledManager.autoAlignShapes(120, shape);
  // After re-positioning every LED, the previously fitted mapled is almost
  // certainly off the new layout — re-fit so the "Mask" preview and the 3D
  // overlay still cover every panel. autoFitMapled() is a no-op when the
  // active group has no mapled image.
  editor.autoFitMapled();
  editor.resetView();
  reportAlign(report);
});

// Pixel bounds in the supplier's 6400 × 2176 map. L3 and R3 use the
// bounding boxes of their open-sided frames, including the interior cutout.
const stageMapRegions = {
  L1: [0, 320, 768, 1536], R1: [5632, 320, 768, 1536],
  L2: [896, 384, 640, 1408], R2: [4864, 384, 640, 1408],
  L3: [768, 0, 1152, 2176], R3: [4480, 0, 1152, 2176],
  LOGO: [2688, 0, 1024, 384], BOXT: [2432, 384, 768, 768],
  BOXL: [2432, 1152, 768, 768], BOXR: [3200, 1152, 768, 768],
  BL: [1920, 1920, 640, 256], B: [2560, 1920, 1280, 256],
  BR: [3840, 1920, 640, 256],
};

function alignStageMapled() {
  const map = editor._currentMapled();
  if (!map?.image?.naturalWidth || map.rotation || map.flipH || map.flipV) return false;
  const { naturalWidth: w, naturalHeight: h } = map.image;
  if (Math.abs(w / h - 6400 / 2176) > 0.015) return false;
  // Distinguish this layout from other maps of the same resolution.
  const canvas = document.createElement('canvas');
  canvas.width = 50;
  canvas.height = 17;
  const ctx = canvas.getContext('2d');
  let pixels;
  try {
    ctx.drawImage(map.image, 0, 0, 50, 17);
    pixels = ctx.getImageData(0, 0, 50, 17).data;
  } catch { return false; }
  const samples = [[2, 5, 0], [47, 5, 0], [13, 7, 2], [35, 7, 2], [23, 1, 1]];
  if (!samples.every(([x, y, channel]) => {
    const i = (y * 50 + x) * 4;
    return pixels[i + channel] > Math.max(pixels[i + (channel + 1) % 3], pixels[i + (channel + 2) % 3]) + 25;
  })) return false;

  const leds = editor._activeGroupLeds().filter(led => !led.hidden && !led.locked);
  const matches = new Map();
  for (const led of leds) {
    const labels = led.name.toUpperCase().split(/[^A-Z0-9]+/).filter(token => Object.hasOwn(stageMapRegions, token));
    if (labels.length !== 1) continue;
    const label = labels[0];
    matches.set(label, matches.has(label) ? null : led);
  }
  let count = 0;
  for (const [label, led] of matches) {
    if (!led) continue;
    const [x, y, width, height] = stageMapRegions[label];
    const sx = w * map.scale / 6400, sy = h * map.scale / 2176;
    Object.assign(led.map2d, { x: map.x + x * sx, y: map.y + y * sy, w: width * sx, h: height * sy, rotation: 0 });
    count++;
  }
  if (count) ledManager._emit('change');
  toast(`Mapled: ${count}/${leds.length} LED`, count === leds.length && count ? 'success' : 'warn');
  return true;
}

// Summarise the auto-align result: detected shapes, any cut edges, and whether
// the validation checks (count / no-overlap) passed.
function reportAlign(report) {
  if (!report || !report.groups.length) { toast(t('toast.aligned'), 'success'); return; }
  const shapes = [...new Set(report.groups.map((g) => g.shape))].join(', ');
  const cuts = report.cuts.length;
  const domeOverlap = report.groups.some((g) => g.shape === 'dome' && !g.checks.noOverlap);
  let msg = t('toast.alignedShapes', { shapes });
  if (cuts) msg += ' · ' + t('toast.alignCuts', { n: cuts });
  if (report.ok && !domeOverlap) {
    toast(msg, 'success');
  } else if (domeOverlap) {
    toast(msg + ' · ' + t('toast.alignDomeWarn'), 'warn');
  } else {
    toast(msg + ' · ' + t('toast.alignWarn'), 'warn');
  }
  console.info('[auto-align]', report);
}
$('#mapled-fit').addEventListener('click', () => {
  if (!editor.autoFitMapled()) {
    toast(t('toast.noLeds'), 'warn');
    return;
  }
  toast(t('toast.fitted'), 'success');
});
$('#reset-2d').addEventListener('click', () => editor.resetView());

// Solo: show only the active group's LEDs in the 2D editor (default on).
const soloBtn = $('#toggle-solo');
soloBtn.classList.toggle('active', editor.getSolo());
soloBtn.addEventListener('click', () => {
  const on = !soloBtn.classList.contains('active');
  soloBtn.classList.toggle('active', on);
  editor.setSolo(on);
});

// Tool toggle.
const toolSelectBtn = $('#tool-select'), toolPanBtn = $('#tool-pan'), toolMapledBtn = $('#tool-mapled');
toolSelectBtn.addEventListener('click', () => switchTool('select'));
toolPanBtn.addEventListener('click', () => switchTool('pan'));
toolMapledBtn.addEventListener('click', () => switchTool('mapled'));
function switchTool(t) {
  editor.setTool(t);
  toolSelectBtn.classList.toggle('active', t === 'select');
  toolPanBtn.classList.toggle('active', t === 'pan');
  toolMapledBtn.classList.toggle('active', t === 'mapled');
}

// Preview mode + Mask toggles.
const previewBtn = $('#toggle-preview'), maskBtn = $('#toggle-mask');
previewBtn.addEventListener('click', () => {
  const on = !previewBtn.classList.contains('active');
  previewBtn.classList.toggle('active', on);
  editor.setRenderMode(on ? 'preview' : 'setup');
});
maskBtn.addEventListener('click', () => {
  const on = !maskBtn.classList.contains('active');
  maskBtn.classList.toggle('active', on);
  editor.setMaskOutside(on);
});

// Undo button (top bar).
$('#btn-undo').addEventListener('click', () => undo.undo());

// ============ Groups & locking ============

// "Group selected" button — assigns currently-selected LEDs to a new group.
$('#btn-group-selected').addEventListener('click', () => {
  if (!ledManager.selection.size) {
    toast(t('toast.noSelection'), 'warn');
    return;
  }
  const suggested = ledManager._nextGroupName();
  const name = window.prompt(t('prompt.groupName'), suggested);
  if (name === null) return;
  const finalName = name.trim() || suggested;
  undo.pushSnapshot('group-selected');
  const result = ledManager.groupSelected(finalName);
  if (result) {
    toast(t('toast.grouped', { n: result.count, g: result.name }), 'success');
    rebuildGroupDropdown(result.name);
    editor.setActiveGroup(result.name);
  }
});

// Active group dropdown — reflects ledManager.listGroups() plus an "All" sentinel.
const groupSelect = $('#group-active');
function rebuildGroupDropdown(activate) {
  const groups = ledManager.listGroups();
  const cur = activate ?? editor.activeGroup;
  groupSelect.innerHTML = '';

  // "All" sentinel
  const optAll = document.createElement('option');
  optAll.value = GROUP_ALL;
  optAll.textContent = t('toolbar.activeGroup.all');
  groupSelect.appendChild(optAll);

  for (const g of groups) {
    const opt = document.createElement('option');
    opt.value = g;
    opt.textContent = g || t('toolbar.activeGroup.ungrouped');
    groupSelect.appendChild(opt);
  }

  groupSelect.value = cur ?? '';
  if (groupSelect.selectedIndex < 0) groupSelect.value = GROUP_ALL;
  if (_viewerMode) {
    const selected = viewerMediaGroup.value;
    viewerMediaGroup.replaceChildren(...groups.map(group =>
      new Option(group || t('toolbar.activeGroup.ungrouped'), group)
    ));
    if (groups.includes(selected)) viewerMediaGroup.value = selected;
    viewerMediaGroup.disabled = viewerMediaButton.disabled = groups.length === 0;
  }
  if (typeof updateImport2dBtn === 'function') updateImport2dBtn();
}
groupSelect.addEventListener('change', () => {
  const value = groupSelect.value;
  editor.setActiveGroup(value === GROUP_ALL ? GROUP_ALL : value);
  videoSync.refresh();
});

// "Import Image / Video" (2D tab): only enabled/highlighted when a specific
// group is active (not "All"), since the import targets the active group.
const import2dBtn = $('#btn-import-2d');
function updateImport2dBtn() {
  const enabled = groupSelect.value !== GROUP_ALL;
  import2dBtn.disabled = !enabled;
  import2dBtn.classList.toggle('active', enabled);
  updateModelUvwBtn();
}

// "Model UVW": per-active-group toggle — map the group's texture using the
// imported model's own UV channel instead of the planar projection.
const modelUvwBtn = $('#toggle-model-uvw');
function updateModelUvwBtn() {
  const g = groupSelect.value;
  const isAll = g === GROUP_ALL;
  modelUvwBtn.disabled = isAll;
  modelUvwBtn.classList.toggle('active', !isAll && editor.getGroupUseModelUVW(g));
}
modelUvwBtn.addEventListener('click', () => {
  const g = groupSelect.value;
  if (g === GROUP_ALL) return;
  editor.setGroupUseModelUVW(g, !editor.getGroupUseModelUVW(g));
  updateModelUvwBtn();
});
import2dBtn.addEventListener('click', () => {
  const v = groupSelect.value;
  if (v === GROUP_ALL) return;
  openMapledMenu(v, import2dBtn);
});
updateImport2dBtn();

// Rename active group
$('#btn-rename-group').addEventListener('click', () => {
  const cur = editor.activeGroup;
  if (cur === GROUP_ALL || !cur) {
    toast(t('toolbar.activeGroup.ungrouped'), 'warn', 1500);
    return;
  }
  const newName = window.prompt(t('prompt.renameGroup'), cur);
  if (!newName || newName.trim() === cur) return;
  undo.pushSnapshot('rename-group');
  if (ledManager.renameGroup(cur, newName.trim())) {
    rebuildGroupDropdown(newName.trim());
    editor.setActiveGroup(newName.trim());
  }
});

// Freeze all / unfreeze all
function updateFreezeAllLabel() {
  const lbl = $('#btn-freeze-all-label');
  if (!lbl) return;
  lbl.textContent = ledManager.allLocked() && ledManager.list().length > 0
    ? t('topbar.unfreezeAll')
    : t('topbar.freezeAll');
}
$('#btn-freeze-all').addEventListener('click', () => {
  if (!ledManager.list().length) { toast(t('toast.noLeds'), 'warn'); return; }
  undo.pushSnapshot('freeze-all');
  const lockAll = !ledManager.allLocked();
  ledManager.setLockedAll(lockAll);
  toast(lockAll ? t('toast.frozen') : t('toast.unfrozen'), 'info');
  updateFreezeAllLabel();
});
ledManager.addEventListener('change', () => {
  updateFreezeAllLabel();
  rebuildGroupDropdown();
});
ledManager.addEventListener('selection', () => {
  // Keep "Group selected" button enabled state in sync (UI also handles it).
});
editor.addEventListener('group-changed', () => { videoSync.refresh(); updateImport2dBtn(); });
editor.addEventListener('mapled-changed', () => videoSync.refresh());

// ============ Save / Open project ============
// Save downloads a .fsp file. Publishing to a shared /<slug> link is handled
// entirely by the Share button.
$('#btn-save-project').addEventListener('click', () => sections.openSaveDialog());
$('#btn-open-project').addEventListener('click', () => sections.openOpenDialog());
// Share → save all current changes + create a sharable link to copy.
$('#btn-share-project').addEventListener('click', () => sections.openShareDialog());

// ============ Drag & drop ============
['dragover', 'drop'].forEach((ev) => {
  document.addEventListener(ev, (e) => {
    e.preventDefault();
    if (ev !== 'drop') return;
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    if (_viewerMode) return;
    if (/\.(png|jpe?g|webp|gif|bmp|mp4|webm|mov|m4v|ogv)$/i.test(f.name) || f.type.startsWith('image/') || f.type.startsWith('video/')) {
      loadMapledFile(f);
    } else {
      handle3DFile(f);
    }
  });
});

// ============ Keyboard shortcuts ============
window.addEventListener('keydown', (e) => {
  const tag = (e.target?.tagName || '').toLowerCase();
  if (['input', 'textarea', 'select'].includes(tag)) return;

  const mod = e.ctrlKey || e.metaKey;
  if (_viewerMode && (mod || ['Delete', 'Backspace'].includes(e.key))) return;
  if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
    e.preventDefault();
    undo.undo();
    return;
  }
  if (mod && e.key.toLowerCase() === 's') {
    e.preventDefault();
    sections.openSaveDialog();
    return;
  }
  if (mod && e.key.toLowerCase() === 'o') {
    e.preventDefault();
    sections.openOpenDialog();
    return;
  }
  if (mod) return;

  if (e.key === 'f' || e.key === 'F') viewer.setCameraPreset('front');
  else if (e.key === 't' || e.key === 'T') viewer.setCameraPreset('top');
  else if (e.key === 'l' || e.key === 'L') viewer.setCameraPreset('left');
  else if (e.key === 'i' || e.key === 'I') viewer.setCameraPreset('iso');
  else if (e.key === 'v' || e.key === 'V') switchTool('select');
  else if (e.key === 'h' || e.key === 'H') switchTool('pan');
  else if (e.key === 'm' || e.key === 'M') switchTool('mapled');
  else if (e.key === 'Delete' || e.key === 'Backspace') {
    // 3D-view-only Del → remove selected LEDs (the 2D editor handles this on its own).
    if (!$('#view-3d').classList.contains('view-active')) return;
    const ids = [...ledManager.selection].filter(id => {
      const led = ledManager.get(id);
      return led && !led.locked;
    });
    if (!ids.length) return;
    e.preventDefault();
    undo.pushSnapshot('delete');
    for (const id of ids) ledManager.remove(id);
  }
  else if (e.key === ' ') {
    if (viewer.modelRoot) viewer.fitToObject(viewer.modelRoot);
    e.preventDefault();
  } else if (e.key === '1') setMode('3d');
  else if (e.key === '2') setMode('2d');
});

// ============ Loading overlay ============
function showLoading(msg) {
  $('#loading-text').textContent = msg || 'Loading…';
  $('#loading-overlay').classList.remove('hidden');
}
function hideLoading() {
  $('#loading-overlay').classList.add('hidden');
}

// ============ Initial render ============
viewer.resize();
editor.resize();
ui.renderObjectTree();
ui.renderLedList();
ui.renderStats();
setStatus(t('status.ready'));
updateModeStatus();
updateFreezeAllLabel();
rebuildGroupDropdown();

// Read-only viewer mode for shared links. Opening a published /<slug> shows the
// project's 3D scene with the live feed projected onto the LEDs, with all editing
// chrome hidden and 3D picking disabled. The owner can bypass with ?edit=1.
function enterViewerMode() {
  _viewerMode = true;
  viewerMediaGroup.setAttribute('aria-label', t('viewer.mediaGroup'));
  viewerMediaButton.textContent = t('toolbar.import');
  rebuildGroupDropdown();
  document.body.classList.add('viewer-mode');
  viewer.pickEnabled = false;
  setMode('3d');
  // Make sure the mapled overlay (the live texture on the LEDs) is showing.
  try { viewer.mapledOverlay?.setVisible?.(true); } catch {}
  // A small "VIEW ONLY" badge next to the brand.
  const brand = document.querySelector('.brand');
  if (brand && !document.getElementById('viewer-badge')) {
    const b = document.createElement('span');
    b.id = 'viewer-badge';
    b.className = 'viewer-badge';
    b.textContent = t('viewer.badge');
    brand.appendChild(b);
  }
}

// Start auto-save. If the URL points at a published project (/<slug>), load it;
// otherwise offer to restore the previous local session.
const _slug = location.pathname.replace(/^\/+|\/+$/g, '');
if (_slug && /^[a-z0-9][a-z0-9-]{0,62}$/.test(_slug)) {
  const _editMode = new URLSearchParams(location.search).has('edit');
  // Record that we're on a published link so the Share dialog switches to
  // "change access only" mode (no re-upload, no reload).
  sections.setSharedContext({ slug: _slug, edit: _editMode });
  if (!_editMode) enterViewerMode();
  else sections.startAutoSave();
  showLoading(t('toast.loaded'));
  sections.loadFromServer(_slug).finally(() => hideLoading());
} else {
  sections.startAutoSave();
  sections.maybeOfferRestore();
}

// Expose for debugging and for the UI's internal handlers (lock toggle uses it).
window.__app = { ledManager, viewer, editor, ui, undo, sections, scenes, importMapledForGroup, openMapledMenu, utils: { toast } };
