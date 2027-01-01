// 2D LED mapping editor.
//
// Core features:
//   * Drag / 8-handle resize / rotate of LED rectangles
//   * Pan tool & view zoom
//   * Mapled tool: drag and uniform-scale the mapled overlay; auto-fit to active group
//   * Per-group mapled state (each LED group has its own image/video/position)
//   * Lock-aware hit-testing (locked LEDs cannot be selected or moved)
//   * Preview render mode (video clipped to LED rectangles, optional dark mask)
//   * Emits 'transaction-start' on pointerdown that starts a mutating gesture
//     (consumed by main.js to push an undo snapshot)
//   * Emits 'mapled-changed' / 'group-changed' for the 3D overlay to consume

import { clamp } from './utils.js';

const HANDLE = 8; // px – size of resize handles
const ROT_HANDLE_OFFSET = 22;

// "All" sentinel — when active, every LED is shown but no per-group mapled is
// drawn. Internally tracked as a special activeGroup value.
export const GROUP_ALL = '__all__';

// Live streams (camera / screen share / WebRTC) back a <video> via srcObject
// rather than src. When such a video is dropped or replaced we must stop its
// MediaStream tracks (otherwise the capture device stays live) and tear down any
// attached WebRTC peer connection or hls.js instance hanging off the element.
export function stopLiveStream(el) {
  if (!el) return;
  const ms = el.srcObject;
  if (ms && typeof ms.getTracks === 'function') {
    for (const tr of ms.getTracks()) { try { tr.stop(); } catch {} }
    el.srcObject = null;
  }
  if (el._pc)  { try { el._pc.close();    } catch {} el._pc = null; }
  if (el._hls) { try { el._hls.destroy(); } catch {} el._hls = null; }
}

export function disposeMapledVideo(video) {
  try { video.pause(); } catch {}
  try { stopLiveStream(video); } catch {}
  try { video.removeAttribute('src'); video.load(); } catch {}
}

function hasRemotePlayer(group) {
  const video = group.image;
  return !!(group._streamUrl && !group._sourceFile && video instanceof HTMLVideoElement &&
    (video._pc || video._hls || video._isLive));
}

export class Editor2D extends EventTarget {
  constructor(canvas, ledManager) {
    super();
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.ledManager = ledManager;
    this.container = canvas.parentElement;

    // View transform.
    this.viewScale = 1;
    this.viewTx = 0;
    this.viewTy = 0;

    // Per-group mapled state. Key is the group name ('' for ungrouped).
    /** @type {Map<string, { image: any, x:number, y:number, scale:number, opacity:number }>} */
    this._groups = new Map();
    this._sceneWaiters = new Map();
    this._pendingImports = new Map();
    this.activeGroup = '';

    // Master audio: a global gain/mute over every group's video. Default ON at
    // 100%. A video actually makes sound only when BOTH master audio is on AND
    // that group's own audio flag is on.
    this.masterAudioOn = true;
    this.masterVolume = 1;

    this._video = null;
    this._videoBound = null;
    this._cancelFrame = null;

    // Tools / render modes.
    this._tool = 'select';            // 'select' | 'pan' | 'mapled'
    this._renderMode = 'setup';       // 'setup' | 'preview'
    this._maskOutside = false;
    this._overlay3dEnabled = true;

    // Editor state.
    this.gridSize = 50;
    this.snapToGrid = true;
    this._mode = null;
    this._dragOrigin = null;
    this._dragLed = null;
    this._dragGroup = null;   // [{led, x0, y0}] for moving a multi-selection together
    this._dragStart = null;
    this._pendingLedMove = null;
    this._ledMoveFrame = null;
    this._ledEdited = false;
    this._lastPointer = null;
    this._marquee = null;     // { wx0, wy0, wx1, wy1, additive, base, moved }

    // Solo: when on, only the active group's LEDs are shown (default on).
    this._solo = true;

    this._mapledEmitTimer = 0;

    this._bind();
    ledManager.on('change', () => {
      if (this._pendingImports.size) {
        const groups = ledManager.listGroups();
        for (const [key, request] of this._pendingImports) {
          if (request.requiresGroup && !groups.includes(key)) this._cancelMapledImport(key);
        }
      }
      this.render();
    });
    ledManager.on('selection', () => this.render());

    this.resize();
    this.render();
  }

  // ============ Per-group mapled accessors ============
  _ensureGroup(name) {
    if (!this._groups.has(name)) {
      this._groups.set(name, { image: null, x: 60, y: 60, scale: 1, opacity: 0.6, overlayHidden: false, flipH: false, flipV: false, rotation: 0, audioOn: false, useModelUVW: true });
    }
    return this._groups.get(name);
  }

  // ============ Per-group audio ============
  // Each group's video is muted by default; turning audio on un-mutes that
  // group only, so several groups can play sound simultaneously. The flag lives
  // on the group entry so it persists per scene and through save/restore.
  setGroupAudio(name, on) {
    const g = this._ensureGroup(name == null ? '' : String(name));
    g.audioOn = !!on;
    this._applyGroupAudio(name == null ? '' : String(name));
    this.dispatchEvent(new CustomEvent('group-audio-toggled', { detail: { group: name, on: g.audioOn } }));
  }
  getGroupAudio(name) {
    return !!this._groups.get(name == null ? '' : String(name))?.audioOn;
  }
  // Push a group's audio flag onto its <video> element. We only set `muted`:
  // an already-playing video starts/stops its sound immediately, and a paused
  // one carries the flag into its next play() (a user gesture, so the browser
  // allows sound). Forcing play() here would desync the shared timeline.
  _applyGroupAudio(name) {
    const g = this._groups.get(name == null ? '' : String(name));
    if (!g || !(g.image instanceof HTMLVideoElement)) return;
    this._applyVideoAudio(g);
  }

  _applyVideoAudio(g) {
    const muted = !(this.masterAudioOn && g.audioOn);
    if (!muted && g.image.muted) {
      this.dispatchEvent(new CustomEvent('before-video-unmute', { detail: g.image }));
    }
    g.image.muted = muted;
    g.image.volume = this.masterVolume;
  }

  // ============ Master audio ============
  // A global on/off + volume applied across every group's video. Effective
  // sound = masterAudioOn && group.audioOn; volume = masterVolume.
  //
  // The slider and the on/off icon are linked: dragging the slider to 0 turns
  // master audio off (without forgetting the level), and turning it back on
  // restores the remembered non-zero level. masterVolume therefore always holds
  // the last non-zero level; masterAudioOn is the mute gate.
  setMasterAudio(on) {
    this.masterAudioOn = !!on;
    // Turning on from a zeroed level would be silent — restore a sensible level.
    if (this.masterAudioOn && !(this.masterVolume > 0)) this.masterVolume = 1;
    this._applyAllAudio();
    this.dispatchEvent(new CustomEvent('master-audio-changed', { detail: { on: this.masterAudioOn, volume: this.masterVolume } }));
  }
  getMasterAudio() { return this.masterAudioOn; }
  setMasterVolume(v) {
    const vol = clamp(+v, 0, 1);
    if (vol <= 0) {
      // Dragging to zero mutes (icon → off) but keeps masterVolume so the level
      // can be restored when the icon is turned back on.
      this.masterAudioOn = false;
    } else {
      this.masterVolume = vol;
      this.masterAudioOn = true;
    }
    this._applyAllAudio();
    this.dispatchEvent(new CustomEvent('master-audio-changed', { detail: { on: this.masterAudioOn, volume: this.masterVolume } }));
  }
  getMasterVolume() { return this.masterVolume; }
  // Mute master audio while remembering a level to restore (used when the slider
  // is dragged to 0 — restore the level from when the drag began, not the tiny
  // value just before 0).
  muteMasterKeeping(vol) {
    if (vol > 0) this.masterVolume = clamp(+vol, 0, 1);
    this.masterAudioOn = false;
    this._applyAllAudio();
    this.dispatchEvent(new CustomEvent('master-audio-changed', { detail: { on: false, volume: this.masterVolume } }));
  }
  // Push master + per-group audio state onto every group's <video>.
  _applyAllAudio() {
    for (const [, g] of this._groups) {
      if (g.image instanceof HTMLVideoElement) {
        this._applyVideoAudio(g);
      }
    }
  }

  // ============ Per-group "use model UVW" ============
  // When on, the 3D mapled overlay maps the group's texture using the imported
  // model's existing UV coordinates instead of a baked planar projection.
  setGroupUseModelUVW(name, on) {
    const g = this._ensureGroup(name == null ? '' : String(name));
    g.useModelUVW = !!on;
    this.dispatchEvent(new CustomEvent('mapled-changed', { detail: { group: name == null ? '' : String(name) } }));
  }
  getGroupUseModelUVW(name) {
    const g = this._groups.get(name == null ? '' : String(name));
    // Default ON for a group that has no explicit state yet (matches the
    // _ensureGroup default), so the toolbar toggle reads as active by default.
    return g ? !!g.useModelUVW : true;
  }

  // Iterate (groupName, state) pairs for every group that has any state.
  groupsWithState() { return [...this._groups.entries()]; }

  // ============ Scene support ============
  // The per-group media map IS the active scene's content; the SceneManager
  // swaps whole maps in/out to change scenes.
  getGroupsMap() { return this._groups; }
  setGroupsMap(map) {
    this.cancelMapledImports();
    this._cancelMapledDrag();
    this._cancelMapledNotifications();
    for (const cancel of this._sceneWaiters.values()) cancel();
    this._unbindVideoListeners();
    // Pause EVERY video in the outgoing scene (not just the active group's) so
    // off-screen scenes stop decoding/uploading frames after a swap.
    for (const [, g] of this._groups) {
      if (g.image instanceof HTMLVideoElement && !g.image.paused) {
        try { g.image.pause(); } catch {}
      }
    }
    this._groups = map instanceof Map ? map : new Map();
    for (const [key, group] of this._groups) this._watchSceneMedia(key, group.image);
    this._bindVideoListeners(this.getVideo());
    this._applyAllAudio(); // re-assert master + per-group audio on the new scene
    this.render();
    this.dispatchEvent(new CustomEvent('mapled-changed', { detail: { group: this._activeKey() } }));
  }

  // A cloned scene can be visible before the new elements have dimensions.
  // Refresh each panel once, even when its group isn't selected in 2D.
  _watchSceneMedia(key, media) {
    const video = media instanceof HTMLVideoElement;
    const image = typeof HTMLImageElement !== 'undefined' && media instanceof HTMLImageElement;
    if (!video && !image) return;
    if (video && (media.readyState >= 2 || media.error)) return;
    if (image && media.complete) return;
    const groups = this._groups;
    const event = video ? 'loadeddata' : 'load';
    const cancel = () => {
      media.removeEventListener(event, ready);
      media.removeEventListener('error', cancel);
      if (this._sceneWaiters.get(key) === cancel) this._sceneWaiters.delete(key);
    };
    const ready = () => {
      if (this._sceneWaiters.get(key) !== cancel) return;
      cancel();
      if (groups !== this._groups || groups.get(key)?.image !== media) return;
      this.render();
      this._emitMapledChanged(key);
    };
    this._sceneWaiters.set(key, cancel);
    media.addEventListener(event, ready);
    media.addEventListener('error', cancel);
  }

  // Files and ordinary finite URLs get independent playheads. A WHEP peer
  // or HLS MediaSource is bound to its player, not a reusable video URL.
  static cloneGroupsMap(src) {
    const out = new Map();
    for (const [name, s] of src.entries()) {
      const c = { x: s.x, y: s.y, scale: s.scale, opacity: s.opacity, overlayHidden: s.overlayHidden, flipH: !!s.flipH, flipV: !!s.flipV, rotation: s.rotation || 0, audioOn: !!s.audioOn, useModelUVW: !!s.useModelUVW, _sourceFile: s._sourceFile, _streamUrl: s._streamUrl || null, _streamKind: s._streamKind || null, image: null };
      if (hasRemotePlayer(s)) {
        c.image = s.image;
      } else if (s.image && s.image.src) {
        if (s.image instanceof HTMLVideoElement) {
          const v = document.createElement('video');
          v.loop = s.image.loop; v.muted = !s.audioOn; v.playsInline = true;
          v.crossOrigin = 'anonymous';
          v.src = s.image.src;
          c.image = v;
        } else {
          const img = new Image();
          img.src = s.image.src;
          c.image = img;
        }
      }
      out.set(name, c);
    }
    return out;
  }

  // Call after updating the map so shared elements stay alive. The scene
  // manager also checks inactive scenes and owns local object URLs.
  _retireVideo(video, remotePlayer) {
    if (!(video instanceof HTMLVideoElement)) return;
    for (const group of this._groups.values()) {
      if (group.image === video) return;
    }
    if (this.onRetireVideo) {
      // A background scene may still own the transport. Never leave its
      // audio playing after the active scene drops the last visible copy.
      if (remotePlayer && !video.paused) {
        try { video.pause(); } catch {}
      }
      this.onRetireVideo(video);
    } else disposeMapledVideo(video);
  }

  // Drop a group's mapled state (used when un-grouping or removing the group).
  forgetGroup(name) {
    this._cancelMapledImport(name);
    const g = this._groups.get(name);
    if (!g) return;
    this._sceneWaiters.get(name)?.();
    this._pendingMapledKeys?.delete(name);
    if (name === this.activeGroup) {
      this._cancelMapledDrag();
      this._unbindVideoListeners();
    }
    this._groups.delete(name);
    this._retireVideo(g.image, hasRemotePlayer(g));
    this.dispatchEvent(new CustomEvent('mapled-changed', { detail: { group: name } }));
  }

  // Per-group overlay visibility for the 3D mapled overlay.
  setGroupOverlayHidden(name, hidden) {
    const g = this._ensureGroup(name);
    g.overlayHidden = !!hidden;
    this.dispatchEvent(new CustomEvent('group-overlay-toggled', { detail: { group: name, hidden: g.overlayHidden } }));
  }
  getGroupOverlayHidden(name) {
    return !!this._groups.get(name)?.overlayHidden;
  }
  _currentMapled() {
    if (this.activeGroup === GROUP_ALL) return null;
    return this._groups.get(this.activeGroup) || null;
  }
  _activeKey() { return this.activeGroup === GROUP_ALL ? '' : this.activeGroup; }

  // Backwards-compatible properties (auto-save / undo read these directly).
  get mapledImage() { return this._currentMapled()?.image || null; }
  get mapled() {
    const g = this._currentMapled();
    return g ? { x: g.x, y: g.y, scale: g.scale } : { x: 60, y: 60, scale: 1 };
  }
  set mapled(v) {
    if (!v) return;
    const g = this._ensureGroup(this._activeKey());
    this._cancelMapledDrag();
    if (typeof v.x === 'number') g.x = v.x;
    if (typeof v.y === 'number') g.y = v.y;
    if (typeof v.scale === 'number') g.scale = v.scale;
    this.render();
  }
  get mapledOpacity() {
    const g = this._currentMapled();
    return g ? g.opacity : 0.6;
  }
  set mapledOpacity(v) {
    const g = this._ensureGroup(this._activeKey());
    g.opacity = clamp(+v, 0, 1);
    this.render();
  }

  setActiveGroup(name) {
    const v = (name == null) ? '' : String(name);
    if (v === this.activeGroup) return;
    this._cancelMapledDrag();

    // VideoSync owns transport across groups. Only change the 2D display.
    this.activeGroup = v;
    this._bindVideoListeners(this.getVideo());

    this.render();
    this.dispatchEvent(new CustomEvent('group-changed', { detail: v }));
  }

  // ============ View transform helpers ============
  _toWorld(px, py) {
    return {
      x: (px - this.viewTx) / this.viewScale,
      y: (py - this.viewTy) / this.viewScale,
    };
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    this.canvas.width = Math.floor(w * dpr);
    this.canvas.height = Math.floor(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.render();
  }

  // Decode can finish after selection changes. Each group owns its latest request.
  _cancelMapledImport(key) {
    const token = this._pendingImports.get(key);
    this._pendingImports.delete(key);
    token?.cancel?.();
  }

  beginMapledImport(target, cancel) {
    const key = target ?? this._activeKey();
    // An explicit empty target means the ungrouped LEDs in a batch. A
    // standalone file can also be loaded before any LEDs have been created.
    const token = { requiresGroup: target != null || key !== '', cancel };
    this._cancelMapledImport(key);
    this._pendingImports.set(key, token);
    const current = () => this._pendingImports.get(key) === token;
    const finish = () => { if (current()) this._pendingImports.delete(key); };
    return { key, current, finish };
  }

  // A round trip back to the same scene can reuse the same media map.
  // A dialog opened before the swap must still expire.
  captureMapledContext() {
    const imports = this._pendingImports;
    return () => this._pendingImports === imports;
  }

  cancelMapledImports() {
    const pending = this._pendingImports;
    this._pendingImports = new Map();
    for (const token of pending.values()) token.cancel?.();
  }

  // streamInfo = { url, kind } for re-attachable live sources (a stream URL or a
  // WebRTC/WHEP endpoint). Persisted in the project so a shared link reconnects
  // the live feed. Local files (sourceFile) and capture devices have none.
  setMapledImage(src, sourceFile = null, streamInfo = null, preserveLayout = false, key = this._activeKey()) {
    this._cancelMapledImport(key);
    const visible = key === this.activeGroup;
    if (visible) {
      this._cancelMapledDrag();
      this._unbindVideoListeners();
    }
    const g = this._ensureGroup(key);
    const previous = g.image;
    const remotePlayer = hasRemotePlayer(g);
    if (previous !== src) this._sceneWaiters.get(key)?.();

    // Save only the current media's source. A camera or cleared group must
    // never carry a file from an earlier assignment into the next project.
    const srcChanged = src !== g.image || src == null;
    g.image = src;
    if (src !== previous) this._retireVideo(previous, remotePlayer);
    if (srcChanged || sourceFile != null || streamInfo != null) {
      g._sourceFile = src ? sourceFile : null;
      const stream = src && !sourceFile ? streamInfo : null;
      g._streamUrl = stream?.url ?? null;
      g._streamKind = stream?.kind ?? null;
    }
    if (src && !preserveLayout) {
      g.x = 60; g.y = 60; g.scale = 1;
    }
    if (src instanceof HTMLVideoElement) {
      // Respect the group's audio flag (default muted) + master audio on the
      // freshly-assigned video.
      this._applyVideoAudio(g);
      if (visible) this._bindVideoListeners(src);
    }
    this.render();
    this._emitMapledChanged(key);
  }

  getVideo() {
    const cur = this._currentMapled();
    return (cur?.image instanceof HTMLVideoElement) ? cur.image : null;
  }
  getVideoFor(groupName) {
    const g = this._groups.get(groupName == null ? '' : String(groupName));
    return (g?.image instanceof HTMLVideoElement) ? g.image : null;
  }

  setMapledOpacity(v) {
    this.mapledOpacity = v;
    this._emitMapledChanged();
  }
  setGridSize(v) { this.gridSize = Math.max(1, +v || 50); this.render(); }
  setSnap(on) { this.snapToGrid = !!on; }

  setTool(tool) {
    if (tool !== 'mapled') this._cancelMapledDrag();
    if (tool === 'pan') this._tool = 'pan';
    else if (tool === 'mapled') this._tool = 'mapled';
    else this._tool = 'select';
    this.container.classList.toggle('tool-pan', this._tool === 'pan');
    this.container.classList.toggle('tool-select', this._tool === 'select');
    this.container.classList.toggle('tool-mapled', this._tool === 'mapled');
    this.dispatchEvent(new CustomEvent('tool-changed', { detail: this._tool }));
    this.render();
  }
  getTool() { return this._tool; }

  setRenderMode(mode) {
    this._renderMode = (mode === 'preview') ? 'preview' : 'setup';
    this.render();
  }
  getRenderMode() { return this._renderMode; }

  setMaskOutside(on) {
    this._maskOutside = !!on;
    this.render();
  }

  setOverlay3dEnabled(on) {
    this._overlay3dEnabled = !!on;
    this.dispatchEvent(new CustomEvent('overlay-3d-toggled', { detail: this._overlay3dEnabled }));
  }
  getOverlay3dEnabled() { return this._overlay3dEnabled; }

  setViewScale(s) {
    const old = this.viewScale;
    this.viewScale = clamp(+s || 1, 0.1, 10);
    const cx = this.canvas.clientWidth / 2;
    const cy = this.canvas.clientHeight / 2;
    this.viewTx = cx - ((cx - this.viewTx) * this.viewScale / old);
    this.viewTy = cy - ((cy - this.viewTy) * this.viewScale / old);
    this.render();
  }

  resetView() {
    this.viewScale = 1; this.viewTx = 0; this.viewTy = 0;
    this.render();
  }

  // ============ Auto-fit mapled to active group ============
  autoFitMapled(key = this.activeGroup) {
    const cur = key === GROUP_ALL ? null : this._groups.get(key);
    if (!cur || !cur.image) return false;
    const leds = this._activeGroupLeds(key).filter(l => !l.hidden);
    if (!leds.length) return false;

    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const led of leds) {
      const cs = this._ledCorners(led);
      for (const c of cs) {
        if (c.x < x0) x0 = c.x;
        if (c.y < y0) y0 = c.y;
        if (c.x > x1) x1 = c.x;
        if (c.y > y1) y1 = c.y;
      }
    }
    const aw = x1 - x0, ah = y1 - y0;
    if (aw <= 0 || ah <= 0) return false;

    const sz = this._mapledNaturalSize(cur.image);
    if (!sz.w || !sz.h) return false;

    // Project the LED bounds onto the rotated source axes. Ignore tiny
    // trig residuals at quarter turns so an exact fit stays pixel-aligned.
    const angle = cur.rotation || 0;
    const cos = Math.abs(Math.cos(angle));
    const sin = Math.abs(Math.sin(angle));
    const c = cos < 1e-12 ? 0 : cos;
    const sAbs = sin < 1e-12 ? 0 : sin;
    const sX = (aw * c + ah * sAbs) / sz.w;
    const sY = (aw * sAbs + ah * c) / sz.h;
    const s = Math.max(sX, sY);
    const finalW = sz.w * s;
    const finalH = sz.h * s;

    if (key === this.activeGroup) this._cancelMapledDrag();
    this.dispatchEvent(new CustomEvent('transaction-start', { detail: { kind: 'mapled-fit' } }));
    cur.scale = s;
    cur.x = x0 + (aw - finalW) / 2;
    cur.y = y0 + (ah - finalH) / 2;
    this.render();
    this._emitMapledChanged(key);
    return true;
  }

  _activeGroupLeds(key = this.activeGroup) {
    if (key === GROUP_ALL) return this.ledManager.list();
    return this.ledManager.list().filter(l => (l.group || '') === key);
  }

  setSolo(on) {
    this._solo = !!on;
    this.render();
    this.dispatchEvent(new CustomEvent('solo-changed', { detail: this._solo }));
  }
  getSolo() { return this._solo; }

  // ============ Flip ============
  // What a flip should act on, given the current tool / selection:
  // the mapled image when the Move tool is active or nothing is selected,
  // otherwise the selected LEDs.
  flipTarget() {
    if (this._tool === 'mapled') return 'mapled';
    if (this.ledManager.selection.size > 0) return 'leds';
    return 'mapled';
  }

  // Rotate the active group's mapled image/video by `rad` (default 90°).
  rotateMapled(rad = Math.PI / 2) {
    const g = this._currentMapled();
    if (!g || !g.image) return false;
    this._cancelMapledDrag();
    g.rotation = ((g.rotation || 0) + rad) % (Math.PI * 2);
    this.render();
    this._emitMapledChanged();
    return true;
  }

  // Mirror the active group's mapled image horizontally / vertically.
  flipMapled(axis) {
    const g = this._currentMapled();
    if (!g || !g.image) return false;
    this._cancelMapledDrag();
    if (axis === 'h') g.flipH = !g.flipH;
    else g.flipV = !g.flipV;
    this.render();
    this._emitMapledChanged();
    return true;
  }

  // Mirror the selected LEDs' positions across their shared bounding box.
  flipSelectedLeds(axis) {
    const ids = [...this.ledManager.selection];
    const leds = ids.map(id => this.ledManager.get(id)).filter(l => l && !l.locked);
    if (!leds.length) return false;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const l of leds) {
      x0 = Math.min(x0, l.map2d.x); y0 = Math.min(y0, l.map2d.y);
      x1 = Math.max(x1, l.map2d.x + l.map2d.w); y1 = Math.max(y1, l.map2d.y + l.map2d.h);
    }
    for (const l of leds) {
      const m = l.map2d;
      if (axis === 'h') m.x = (x0 + x1) - (m.x + m.w);
      else m.y = (y0 + y1) - (m.y + m.h);
      if (axis === 'h') m.flipH = !m.flipH;
      else m.flipV = !m.flipV;
      // Mirror any rotation so the panel orientation flips too.
      if (m.rotation) m.rotation = -m.rotation;
    }
    this.ledManager._emit('change');
    return true;
  }

  // LEDs that should be drawn: skips object-hierarchy-hidden LEDs, and (when
  // Solo is on and a specific group is active) anything outside that group.
  _visibleLeds() {
    const solo = this._solo && this.activeGroup !== GROUP_ALL;
    return this.ledManager.list().filter((led) => {
      if (led.hidden) return false;
      if (solo && (led.group || '') !== this.activeGroup) return false;
      return true;
    });
  }

  // LEDs whose bounding box intersects a world-space rectangle, respecting the
  // same interactivity rules as hit-testing (active group, locks, visibility).
  _ledsInRect(x0, y0, x1, y1) {
    const xa = Math.min(x0, x1), xb = Math.max(x0, x1);
    const ya = Math.min(y0, y1), yb = Math.max(y0, y1);
    const solo = this._solo && this.activeGroup !== GROUP_ALL;
    const out = [];
    for (const led of this.ledManager.list()) {
      if (led.locked || led.hidden) continue;
      if (this.activeGroup !== GROUP_ALL && (led.group || '') !== this.activeGroup) continue;
      if (solo && (led.group || '') !== this.activeGroup) continue;
      const cs = this._ledCorners(led);
      let lx0 = Infinity, ly0 = Infinity, lx1 = -Infinity, ly1 = -Infinity;
      for (const c of cs) { lx0 = Math.min(lx0, c.x); ly0 = Math.min(ly0, c.y); lx1 = Math.max(lx1, c.x); ly1 = Math.max(ly1, c.y); }
      if (lx1 >= xa && lx0 <= xb && ly1 >= ya && ly0 <= yb) out.push(led);
    }
    return out;
  }

  // ============ Hit-testing ============
  _hitTest(wx, wy) {
    if (this._tool === 'mapled') return this._hitTestMapled(wx, wy);

    const list = this.ledManager.list();
    for (let i = list.length - 1; i >= 0; i--) {
      const led = list[i];
      // Locked LEDs and LEDs outside the active group are not interactive.
      if (led.locked) continue;
      if (this.activeGroup !== GROUP_ALL && (led.group || '') !== this.activeGroup) continue;

      const m = led.map2d;
      const local = this._toLocal(led, wx, wy);

      const rotHandleY = -ROT_HANDLE_OFFSET;
      if (
        local.x > m.w / 2 - HANDLE && local.x < m.w / 2 + HANDLE &&
        local.y > rotHandleY - HANDLE && local.y < rotHandleY + HANDLE &&
        this.ledManager.isSelected(led.id)
      ) {
        return { led, kind: 'rotate' };
      }

      const handles = this._handlePositions(m);
      for (const h of handles) {
        if (Math.abs(local.x - h.x) <= HANDLE && Math.abs(local.y - h.y) <= HANDLE) {
          if (this.ledManager.isSelected(led.id)) return { led, kind: `resize-${h.id}` };
        }
      }

      if (local.x >= 0 && local.x <= m.w && local.y >= 0 && local.y <= m.h) {
        return { led, kind: 'drag' };
      }
    }
    return null;
  }

  _hitTestMapled(wx, wy) {
    const cur = this._currentMapled();
    if (!cur || !cur.image) return null;
    const sz = this._mapledNaturalSize(cur.image);
    const w = sz.w * cur.scale, h = sz.h * cur.scale;
    const x = cur.x, y = cur.y;
    const slop = (HANDLE + 4) / this.viewScale;

    const corners = [
      { id: 'NW', x: x,         y: y },
      { id: 'NE', x: x + w,     y: y },
      { id: 'SE', x: x + w,     y: y + h },
      { id: 'SW', x: x,         y: y + h },
      { id: 'N',  x: x + w / 2, y: y },
      { id: 'E',  x: x + w,     y: y + h / 2 },
      { id: 'S',  x: x + w / 2, y: y + h },
      { id: 'W',  x: x,         y: y + h / 2 },
    ];
    for (const c of corners) {
      if (Math.abs(wx - c.x) <= slop && Math.abs(wy - c.y) <= slop) {
        return { kind: `mapled-resize-${c.id}` };
      }
    }
    if (wx >= x && wx <= x + w && wy >= y && wy <= y + h) {
      return { kind: 'mapled-drag' };
    }
    return null;
  }

  _handlePositions(m) {
    return [
      { id: 'NW', x: 0,        y: 0 },
      { id: 'N',  x: m.w / 2,  y: 0 },
      { id: 'NE', x: m.w,      y: 0 },
      { id: 'E',  x: m.w,      y: m.h / 2 },
      { id: 'SE', x: m.w,      y: m.h },
      { id: 'S',  x: m.w / 2,  y: m.h },
      { id: 'SW', x: 0,        y: m.h },
      { id: 'W',  x: 0,        y: m.h / 2 },
    ];
  }

  _toLocal(led, wx, wy) {
    const m = led.map2d;
    const cx = m.x + m.w / 2;
    const cy = m.y + m.h / 2;
    const dx = wx - cx, dy = wy - cy;
    const cos = Math.cos(-m.rotation), sin = Math.sin(-m.rotation);
    const lx = dx * cos - dy * sin + m.w / 2;
    const ly = dx * sin + dy * cos + m.h / 2;
    return { x: lx, y: ly };
  }

  _ledCorners(led) {
    const m = led.map2d;
    const cx = m.x + m.w / 2, cy = m.y + m.h / 2;
    const cos = Math.cos(m.rotation), sin = Math.sin(m.rotation);
    return [[0, 0], [m.w, 0], [m.w, m.h], [0, m.h]].map(([lx, ly]) => {
      const dx = lx - m.w / 2, dy = ly - m.h / 2;
      return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos };
    });
  }

  // Grid snapping was replaced by object (edge/corner) snapping — kept as a
  // pass-through so resize math stays unchanged.
  _snap(v) { return v; }

  // Ids of the LEDs currently being dragged (the whole selection for a group
  // move, otherwise just the primary).
  _draggingIds() {
    if (this._dragGroup && this._dragGroup.length) return new Set(this._dragGroup.map((g) => g.led.id));
    return new Set(this._dragLed ? [this._dragLed.id] : []);
  }

  // Snap the proposed top-left (x,y) of `led` so its edges/centres/corners line
  // up with nearby LEDs. Returns the {dx,dy} nudge to apply. Snaps to the
  // closest matching edge within a pixel threshold on each axis independently
  // (so corner alignment falls out naturally).
  _computeObjectSnap(led, x, y) {
    if (!this.snapToGrid) return { dx: 0, dy: 0 };
    const TH = 8 / this.viewScale;
    const w = led.map2d.w, h = led.map2d.h;
    const movX = [x, x + w / 2, x + w];
    const movY = [y, y + h / 2, y + h];
    const excl = this._draggingIds();
    let bestDx = null, bestDy = null;
    for (const other of this._visibleLeds()) {
      if (excl.has(other.id)) continue;
      const m = other.map2d;
      const oX = [m.x, m.x + m.w / 2, m.x + m.w];
      const oY = [m.y, m.y + m.h / 2, m.y + m.h];
      for (const a of movX) for (const b of oX) {
        const d = b - a;
        if (Math.abs(d) <= TH && (bestDx === null || Math.abs(d) < Math.abs(bestDx))) bestDx = d;
      }
      for (const a of movY) for (const b of oY) {
        const d = b - a;
        if (Math.abs(d) <= TH && (bestDy === null || Math.abs(d) < Math.abs(bestDy))) bestDy = d;
      }
    }
    return { dx: bestDx || 0, dy: bestDy || 0 };
  }

  // ============ Event handling ============
  _bind() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => this._onDown(e));
    c.addEventListener('pointermove', (e) => this._queueMove(e));
    c.addEventListener('pointerup', (e) => this._onUp(e));
    c.addEventListener('pointercancel', (e) => this._onUp(e));
    c.addEventListener('wheel', (e) => this._onWheel(e), { passive: false });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('keydown', (e) => this._onKey(e));
    window.addEventListener('resize', () => this.resize());
    new ResizeObserver(() => this.resize()).observe(this.container);
  }

  _cancelMapledDrag() {
    if (this._mode !== 'mapled-drag' && !this._mode?.startsWith('mapled-resize-')) return;
    const pointerId = this._dragOrigin?.pointerId;
    this._mode = null;
    this._dragOrigin = null;
    if (pointerId != null) {
      try { this.canvas.releasePointerCapture(pointerId); } catch (_) {}
    }
  }

  _isOtherMapledPointer(e) {
    const o = this._dragOrigin;
    return o?.pointerId != null && e.pointerId !== o.pointerId;
  }

  _onDown(e) {
    if (this._isOtherMapledPointer(e)) return;
    this.canvas.setPointerCapture(e.pointerId);
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left, py = e.clientY - rect.top;
    const w = this._toWorld(px, py);
    this._lastPointer = { px, py };

    const panMod = (e.button === 1) || (e.button === 2) || (e.shiftKey && e.altKey) || (this._tool === 'pan');
    if (panMod) {
      this._mode = 'pan';
      this._dragStart = { px, py, tx: this.viewTx, ty: this.viewTy };
      this.container.classList.add('panning');
      return;
    }

    const hit = this._hitTest(w.x, w.y);

    // Mapled tool: drag/resize the mapled overlay.
    if (this._tool === 'mapled') {
      if (!hit) return;
      const cur = this._ensureGroup(this._activeKey());
      this._mode = hit.kind;
      const sz = this._mapledNaturalSize(cur.image);
      this._dragOrigin = {
        pointerId: e.pointerId,
        x: cur.x, y: cur.y, scale: cur.scale,
        natW: sz.w, natH: sz.h,
        worldDown: w,
      };
      this.dispatchEvent(new CustomEvent('transaction-start', { detail: { kind: 'mapled-move' } }));
      return;
    }

    // Empty canvas (select tool): begin a marquee rubber-band selection. A
    // plain click without drag falls through to clearing the selection on up.
    if (!hit) {
      this._mode = 'marquee';
      this._marquee = {
        wx0: w.x, wy0: w.y, wx1: w.x, wy1: w.y,
        additive: e.shiftKey,
        base: new Set(this.ledManager.selection),
        moved: false,
      };
      return;
    }

    this.dispatchEvent(new CustomEvent('transaction-start', { detail: { kind: hit.kind } }));

    if (e.shiftKey) this.ledManager.toggleSelection(hit.led.id);
    else if (!this.ledManager.isSelected(hit.led.id)) this.ledManager.select(hit.led.id, false);

    this._mode = hit.kind;
    this._dragLed = hit.led;
    const m = hit.led.map2d;
    this._dragOrigin = {
      x: m.x, y: m.y, w: m.w, h: m.h, rotation: m.rotation,
      worldDown: w,
    };
    // For a body drag, capture the origin of every selected LED so the whole
    // selection moves together (resize / rotate stay single-LED).
    if (hit.kind === 'drag') {
      this._dragGroup = [...this.ledManager.selection]
        .map((id) => this.ledManager.get(id))
        .filter((l) => l && !l.locked)
        .map((l) => ({ led: l, x0: l.map2d.x, y0: l.map2d.y }));
    } else {
      this._dragGroup = null;
    }
  }

  _queueMove(e) {
    if (!this._dragLed) {
      this._onMove(e);
      return;
    }

    this._pendingLedMove = e;
    if (this._ledMoveFrame !== null) return;
    this._ledMoveFrame = requestAnimationFrame(() => {
      this._ledMoveFrame = null;
      const move = this._pendingLedMove;
      this._pendingLedMove = null;
      this._onMove(move);
    });
  }

  _onMove(e, redraw = true) {
    if (this._isOtherMapledPointer(e)) return;
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left, py = e.clientY - rect.top;
    this._lastPointer = { px, py };
    if (!this._mode) {
      this._updateCursor(px, py);
      return;
    }

    if (this._mode === 'pan') {
      this.viewTx = this._dragStart.tx + (px - this._dragStart.px);
      this.viewTy = this._dragStart.ty + (py - this._dragStart.py);
      this.render();
      return;
    }

    const w = this._toWorld(px, py);

    if (this._mode === 'marquee') {
      const mq = this._marquee;
      mq.wx1 = w.x; mq.wy1 = w.y;
      if (Math.abs(mq.wx1 - mq.wx0) > 2 / this.viewScale || Math.abs(mq.wy1 - mq.wy0) > 2 / this.viewScale) mq.moved = true;
      // Live preview: base selection ∪ LEDs inside the rectangle. Update the
      // selection set silently and only re-draw the canvas — the full UI
      // rebuild (LED list / props) is deferred to pointerup to stay smooth.
      const inside = this._ledsInRect(mq.wx0, mq.wy0, mq.wx1, mq.wy1);
      this.ledManager.selection.clear();
      if (mq.additive) for (const id of mq.base) this.ledManager.selection.add(id);
      for (const led of inside) this.ledManager.selection.add(led.id);
      this.render();
      return;
    }

    if (this._mode === 'mapled-drag' || this._mode.startsWith('mapled-resize-')) {
      this._applyMapledTransform(w);
      this.render();
      this._emitMapledChanged();
      return;
    }

    const led = this._dragLed;
    if (!led) return;
    const m = led.map2d;

    if (this._mode === 'drag') {
      const dx = w.x - this._dragOrigin.worldDown.x;
      const dy = w.y - this._dragOrigin.worldDown.y;
      // Object snapping: align the primary LED's edges/corners to nearby LEDs,
      // then apply the same delta to the rest of the selection so the group
      // moves together and stays relatively aligned.
      let nx = this._dragOrigin.x + dx;
      let ny = this._dragOrigin.y + dy;
      const snap = this._computeObjectSnap(led, nx, ny);
      nx += snap.dx; ny += snap.dy;
      const adx = nx - this._dragOrigin.x;
      const ady = ny - this._dragOrigin.y;
      if (this._dragGroup && this._dragGroup.length > 1) {
        for (const g of this._dragGroup) { g.led.map2d.x = g.x0 + adx; g.led.map2d.y = g.y0 + ady; }
      } else {
        m.x = nx; m.y = ny;
      }
    } else if (this._mode === 'rotate') {
      const cx = this._dragOrigin.x + this._dragOrigin.w / 2;
      const cy = this._dragOrigin.y + this._dragOrigin.h / 2;
      let ang = Math.atan2(w.y - cy, w.x - cx) - Math.atan2(this._dragOrigin.worldDown.y - cy, this._dragOrigin.worldDown.x - cx);
      let rot = this._dragOrigin.rotation + ang;
      if (e.shiftKey) {
        const step = Math.PI / 12;
        rot = Math.round(rot / step) * step;
      }
      m.rotation = rot;
    } else if (this._mode.startsWith('resize-')) {
      this._applyResize(led, this._mode.slice('resize-'.length), w, e.shiftKey);
    }

    this._ledEdited = true;
    if (redraw) this.render();
  }

  _applyMapledTransform(world) {
    const cur = this._ensureGroup(this._activeKey());
    const o = this._dragOrigin;
    if (!o) return;

    if (this._mode === 'mapled-drag') {
      cur.x = o.x + (world.x - o.worldDown.x);
      cur.y = o.y + (world.y - o.worldDown.y);
      return;
    }

    const handle = this._mode.slice('mapled-resize-'.length);
    const w0 = o.natW * o.scale;
    const h0 = o.natH * o.scale;
    // Anchor = the opposite corner / edge-midpoint that should stay put.
    const anchors = {
      NW: { ax: o.x + w0,     ay: o.y + h0 },
      NE: { ax: o.x,          ay: o.y + h0 },
      SE: { ax: o.x,          ay: o.y },
      SW: { ax: o.x + w0,     ay: o.y },
      N:  { ax: o.x + w0 / 2, ay: o.y + h0 },
      S:  { ax: o.x + w0 / 2, ay: o.y },
      E:  { ax: o.x,          ay: o.y + h0 / 2 },
      W:  { ax: o.x + w0,     ay: o.y + h0 / 2 },
    };
    const anc = anchors[handle];
    if (!anc) return;

    const origCornerX = handle.includes('W') ? o.x : (handle.includes('E') ? o.x + w0 : anc.ax);
    const origCornerY = handle.includes('N') ? o.y : (handle.includes('S') ? o.y + h0 : anc.ay);
    const origDX = origCornerX - anc.ax;
    const origDY = origCornerY - anc.ay;
    const newDX = world.x - anc.ax;
    const newDY = world.y - anc.ay;

    let factor;
    if (handle === 'N' || handle === 'S') factor = Math.abs(origDY) > 1e-3 ? newDY / origDY : 1;
    else if (handle === 'E' || handle === 'W') factor = Math.abs(origDX) > 1e-3 ? newDX / origDX : 1;
    else {
      const fx = Math.abs(origDX) > 1e-3 ? newDX / origDX : 1;
      const fy = Math.abs(origDY) > 1e-3 ? newDY / origDY : 1;
      factor = (Math.abs(fx) > Math.abs(fy)) ? fx : fy;
    }
    factor = Math.max(0.05, factor);

    cur.scale = o.scale * factor;
    cur.x = anc.ax - (anc.ax - o.x) * factor;
    cur.y = anc.ay - (anc.ay - o.y) * factor;
  }

  _applyResize(led, handle, world, keepAspect) {
    const m = led.map2d;
    const o = this._dragOrigin;
    const cos = Math.cos(o.rotation), sin = Math.sin(o.rotation);
    const cx = o.x + o.w / 2, cy = o.y + o.h / 2;
    const dx = world.x - cx, dy = world.y - cy;
    const lx = dx * cos + dy * sin + o.w / 2;
    const ly = -dx * sin + dy * cos + o.h / 2;

    let nx = o.x, ny = o.y, nw = o.w, nh = o.h;
    const right = o.x + o.w, bottom = o.y + o.h;

    const newRight = (h) => h.includes('E') ? this._snap(o.x + lx) : right;
    const newBottom = (h) => h.includes('S') ? this._snap(o.y + ly) : bottom;
    const newLeft = (h) => h.includes('W') ? this._snap(o.x + lx) : o.x;
    const newTop = (h) => h.includes('N') ? this._snap(o.y + ly) : o.y;

    const r = newRight(handle), b = newBottom(handle);
    const l = newLeft(handle), t = newTop(handle);

    nx = Math.min(l, r); ny = Math.min(t, b);
    nw = Math.max(8, Math.abs(r - l));
    nh = Math.max(8, Math.abs(b - t));

    if (handle === 'N' || handle === 'S') { nx = o.x; nw = o.w; }
    if (handle === 'E' || handle === 'W') { ny = o.y; nh = o.h; }

    if (keepAspect && o.w > 0 && o.h > 0) {
      const aspect = o.w / o.h;
      if (nw / nh > aspect) nw = nh * aspect;
      else nh = nw / aspect;
    }

    m.x = nx; m.y = ny; m.w = nw; m.h = nh;
    led.realW = Math.round(nw * 10);
    led.realH = Math.round(nh * 10);
    led.pixelW = Math.max(8, Math.round(led.realW / led.pixelPitch));
    led.pixelH = Math.max(8, Math.round(led.realH / led.pixelPitch));
  }

  _onUp(e) {
    if (this._isOtherMapledPointer(e)) return;
    if (this._ledMoveFrame !== null) {
      cancelAnimationFrame(this._ledMoveFrame);
      this._ledMoveFrame = null;
      const move = this._pendingLedMove;
      this._pendingLedMove = null;
      this._onMove(move, false);
    }
    const editedLed = this._ledEdited ? this._dragLed : null;
    this._ledEdited = false;

    try { this.canvas.releasePointerCapture(e.pointerId); } catch {}
    // Finish a marquee: a click without drag clears the selection (unless additive).
    if (this._mode === 'marquee') {
      const mq = this._marquee;
      if (mq && !mq.moved && !mq.additive) this.ledManager.clearSelection();
      else this.ledManager._emit('selection'); // commit the marquee selection to the UI
      this._marquee = null;
    }
    this._mode = null;
    this._dragLed = null;
    this._dragGroup = null;
    this._dragOrigin = null;
    this._dragStart = null;
    this.container.classList.remove('panning');
    this._updateCursor(this._lastPointer?.px ?? 0, this._lastPointer?.py ?? 0);
    // Commit once so the 3D overlay, project state, and sidebars update together.
    if (editedLed) {
      this.ledManager._emit('change');
      this.dispatchEvent(new CustomEvent('led-edited', { detail: editedLed }));
    } else {
      this.render();
    }
  }

  _onWheel(e) {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.1 : 0.9;
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left, py = e.clientY - rect.top;
    const before = this._toWorld(px, py);
    this.viewScale = clamp(this.viewScale * factor, 0.1, 10);
    const after = this._toWorld(px, py);
    this.viewTx += (after.x - before.x) * this.viewScale;
    this.viewTy += (after.y - before.y) * this.viewScale;
    this.render();
  }

  _onKey(e) {
    const view2d = document.getElementById('view-2d');
    if (!view2d?.classList.contains('view-active')) return;
    const tag = (e.target?.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select'].includes(tag)) return;

    if (e.key.toLowerCase() === 'r') {
      this.dispatchEvent(new CustomEvent('transaction-start', { detail: { kind: 'rotate-90' } }));
      // Same target rule as flip: rotate the mapled image/video when the Edit-
      // texture-map tool is active or nothing is selected, else rotate LEDs.
      if (this.flipTarget() === 'mapled') {
        this.rotateMapled(Math.PI / 2);
      } else {
        for (const id of this.ledManager.selection) {
          const led = this.ledManager.get(id);
          if (!led || led.locked) continue;
          led.map2d.rotation = (led.map2d.rotation || 0) + Math.PI / 2;
        }
        this.ledManager._emit('change');
      }
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      const ids = [...this.ledManager.selection].filter(id => {
        const led = this.ledManager.get(id);
        return led && !led.locked;
      });
      if (!ids.length) return;
      this.dispatchEvent(new CustomEvent('transaction-start', { detail: { kind: 'delete' } }));
      for (const id of ids) this.ledManager.remove(id);
    } else if (e.key === 'Escape') {
      this.ledManager.clearSelection();
    }
  }

  _updateCursor(px, py) {
    const w = this._toWorld(px, py);
    if (this._tool === 'pan') return;
    const hit = this._hitTest(w.x, w.y);
    if (!hit) {
      this.canvas.style.cursor = (this._tool === 'mapled') ? 'crosshair' : 'crosshair';
      return;
    }
    if (hit.kind === 'rotate') this.canvas.style.cursor = 'crosshair';
    else if (hit.kind === 'drag' || hit.kind === 'mapled-drag') this.canvas.style.cursor = 'move';
    else if (hit.kind.startsWith('resize-') || hit.kind.startsWith('mapled-resize-')) {
      const id = hit.kind.replace(/^.*-/, '');
      const map = { N: 'ns-resize', S: 'ns-resize', E: 'ew-resize', W: 'ew-resize',
                    NE: 'nesw-resize', SW: 'nesw-resize', NW: 'nwse-resize', SE: 'nwse-resize' };
      this.canvas.style.cursor = map[id] || 'default';
    }
  }

  // ============ Video loop ============
  // Only the 2D canvas needs a per-frame redraw here. The 3D overlay uses a
  // VideoTexture that updates itself on the 3D render loop, so we must NOT fire
  // mapled-changed every frame (that would rebuild the overlay mask + placement
  // on every tick).
  _bindVideoListeners(v) {
    this._unbindVideoListeners();
    if (!v) return;
    this._video = v;
    const play = () => {
      if (this._video === v && !v.paused && !v.ended) this._startVideoLoop();
    };
    const stop = () => {
      // A queued pause/ended can arrive after the next loop has started.
      if (this._video !== v || (!v.paused && !v.ended)) return;
      this._stopVideoLoop();
      this.render(true);
    };
    const seeked = () => {
      if (this._video === v && v.paused) this.render(true);
    };
    this._videoBound = { play, pause: stop, ended: stop, seeked };
    for (const [event, fn] of Object.entries(this._videoBound)) v.addEventListener(event, fn);
    play();
  }

  _unbindVideoListeners() {
    this._stopVideoLoop();
    if (!this._video) return;
    for (const [event, fn] of Object.entries(this._videoBound)) this._video.removeEventListener(event, fn);
    this._videoBound = null;
    this._video = null;
  }

  _startVideoLoop() {
    const v = this._video;
    if (!v || this._cancelFrame) return;
    const decoded = typeof v.requestVideoFrameCallback === 'function' &&
                    typeof v.cancelVideoFrameCallback === 'function';
    let id;
    const cancel = () => {
      if (decoded) v.cancelVideoFrameCallback(id);
      else cancelAnimationFrame(id);
    };
    const schedule = () => {
      id = decoded ? v.requestVideoFrameCallback(tick) : requestAnimationFrame(tick);
    };
    const tick = () => {
      // Check the subscription too, since A → B → A can reuse the same element.
      if (this._cancelFrame !== cancel) return;
      if (v.paused || v.ended) {
        this._cancelFrame = null;
        return;
      }
      this.render(true);
      if (this._cancelFrame === cancel) schedule();
    };
    this._cancelFrame = cancel;
    schedule();
  }

  _stopVideoLoop() {
    const cancel = this._cancelFrame;
    this._cancelFrame = null;
    cancel?.();
  }

  // Selection can change before the timer fires. Keep one event per edited group.
  _emitMapledChanged(key = this._activeKey()) {
    if (!this._pendingMapledKeys) this._pendingMapledKeys = new Set();
    this._pendingMapledKeys.add(key);
    if (this._mapledEmitTimer) return;
    this._mapledEmitTimer = setTimeout(() => {
      this._mapledEmitTimer = 0;
      const keys = this._pendingMapledKeys;
      this._pendingMapledKeys = new Set();
      const snap = this._groups;
      for (const key of keys) {
        if (this._groups !== snap) break;
        if (snap.has(key))
          this.dispatchEvent(new CustomEvent('mapled-changed', { detail: { group: key } }));
      }
    }, 0);
  }

  _cancelMapledNotifications() {
    if (this._mapledEmitTimer) { clearTimeout(this._mapledEmitTimer); this._mapledEmitTimer = 0; }
    if (this._pendingMapledKeys) this._pendingMapledKeys.clear();
  }

  // ============ Rendering ============
  _mapledNaturalSize(srcArg) {
    const src = srcArg !== undefined ? srcArg : (this._currentMapled()?.image || null);
    if (!src) return { w: 0, h: 0 };
    if (src instanceof HTMLVideoElement) return { w: src.videoWidth || 1, h: src.videoHeight || 1 };
    return { w: src.naturalWidth || src.width || 1, h: src.naturalHeight || src.height || 1 };
  }

  // The 2D scene is split into static layers (grid + LED panels / mask) cached
  // to offscreen canvases, and a single live layer (the mapled image/video). A
  // video frame only needs to redraw the live layer + blit the two cached
  // layers, instead of re-rasterising every LED (with its per-cell grid lines)
  // each frame — which is what made 2D playback stutter on big stages.
  //
  // reuseStatic=true (the video loop) skips rebuilding the cached layers; any
  // other render() invalidates them, so edits/pan/zoom rebuild correctly.
  render(reuseStatic = false) {
    if (!reuseStatic) this._staticValid = false;

    const ctx = this.ctx;
    const W = this.canvas.clientWidth;
    const H = this.canvas.clientHeight;
    if (!W || !H || !this.canvas.width || !this.canvas.height) return;

    if (!this._staticValid || !this._bgCanvas) {
      this._rebuildStaticLayers(W, H);
      this._staticValid = true;
    }

    // 1. Grid (cached), then the live mapled, then LEDs/mask (cached).
    ctx.save();
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(this._bgCanvas, 0, 0, W, H);
    ctx.translate(this.viewTx, this.viewTy);
    ctx.scale(this.viewScale, this.viewScale);
    this._drawMapledLive();
    this._drawFlippedPanels();
    ctx.restore();

    ctx.save();
    ctx.drawImage(this._fgCanvas, 0, 0, W, H);
    ctx.restore();

    // 2. Live, interaction-only overlays (cheap; not worth caching).
    ctx.save();
    ctx.translate(this.viewTx, this.viewTy);
    ctx.scale(this.viewScale, this.viewScale);
    if (this._tool === 'mapled') this._drawMapledHandles();
    this._drawMarquee();
    ctx.restore();
  }

  // Allocate / resize the offscreen layer canvases to match the main canvas.
  _ensureOffscreen() {
    const w = this.canvas.width, h = this.canvas.height; // device px
    if (!this._bgCanvas) {
      this._bgCanvas = document.createElement('canvas');
      this._fgCanvas = document.createElement('canvas');
      this._bgCtx = this._bgCanvas.getContext('2d');
      this._fgCtx = this._fgCanvas.getContext('2d');
    }
    if (this._bgCanvas.width !== w || this._bgCanvas.height !== h) {
      this._bgCanvas.width = w; this._bgCanvas.height = h;
      this._fgCanvas.width = w; this._fgCanvas.height = h;
    }
    this._offDpr = Math.min(window.devicePixelRatio || 1, 2);
  }

  // Redraw the cached layers: bg = grid, fg = LED panels (setup) or mask + LED
  // borders (preview). Temporarily points this.ctx at each offscreen context so
  // the existing draw helpers (which use this.ctx) can be reused unchanged.
  _rebuildStaticLayers(W, H) {
    this._ensureOffscreen();
    const dpr = this._offDpr;
    const main = this.ctx;

    const gridKey = [W, H, dpr, this.viewTx, this.viewTy, this.viewScale, this.gridSize].join('/');
    if (gridKey !== this._gridCacheKey) {
      const bg = this._bgCtx;
      bg.setTransform(dpr, 0, 0, dpr, 0, 0);
      bg.clearRect(0, 0, W, H);
      bg.save();
      bg.translate(this.viewTx, this.viewTy);
      bg.scale(this.viewScale, this.viewScale);
      this.ctx = bg;
      this._drawGrid(W, H);
      this.ctx = main;
      bg.restore();
      this._gridCacheKey = gridKey;
    }
    this._flippedLeds = this._activeGroupLeds().filter(led =>
      !led.hidden && (led.map2d.flipH || led.map2d.flipV)
    );

    const fg = this._fgCtx;
    fg.setTransform(dpr, 0, 0, dpr, 0, 0);
    fg.clearRect(0, 0, W, H);
    fg.save();
    fg.translate(this.viewTx, this.viewTy);
    fg.scale(this.viewScale, this.viewScale);
    this.ctx = fg;
    this._drawStaticForeground(W, H);
    this.ctx = main;
    fg.restore();
  }

  // Draw the mapled image at its placement, honouring per-group flip flags.
  _drawMapledImage(cur, sz) {
    const ctx = this.ctx;
    const w = sz.w * cur.scale, h = sz.h * cur.scale;
    ctx.save();
    // Rotate around the image centre, then apply flip, then draw.
    if (cur.rotation) {
      ctx.translate(cur.x + w / 2, cur.y + h / 2);
      ctx.rotate(cur.rotation);
      ctx.translate(-w / 2, -h / 2);
    } else {
      ctx.translate(cur.x, cur.y);
    }
    ctx.translate(cur.flipH ? w : 0, cur.flipV ? h : 0);
    ctx.scale(cur.flipH ? -1 : 1, cur.flipV ? -1 : 1);
    try { ctx.drawImage(cur.image, 0, 0, w, h); } catch {}
    ctx.restore();
  }

  // The live (per-frame) layer: the mapled image/video at its placement. In
  // setup mode it's drawn at the group opacity with a thin outline; in preview
  // mode it's drawn fully (the mask + borders are baked into the cached fg).
  _drawMapledLive() {
    const cur = this._currentMapled();
    if (!cur || !cur.image) return;
    const sz = this._mapledNaturalSize(cur.image);
    if (this._renderMode === 'preview') {
      this._drawMapledImage(cur, sz);
      return;
    }
    const ctx = this.ctx;
    ctx.globalAlpha = cur.opacity;
    this._drawMapledImage(cur, sz);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = 'rgba(129,172,255,0.4)';
    ctx.lineWidth = 1 / this.viewScale;
    ctx.strokeRect(cur.x, cur.y, sz.w * cur.scale, sz.h * cur.scale);
  }

  // Preview the reflected crop inside each flipped panel's rotated rectangle.
  _drawFlippedPanels() {
    const map = this._currentMapled();
    if (!map?.image) return;
    const ctx = this.ctx;
    const size = this._mapledNaturalSize(map.image);
    for (const led of this._flippedLeds) {
      const m = led.map2d;
      const cx = m.x + m.w / 2, cy = m.y + m.h / 2;
      const angle = m.rotation || 0;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(angle);
      ctx.beginPath();
      ctx.rect(-m.w / 2, -m.h / 2, m.w, m.h);
      ctx.clip();
      // Restore the cached grid so translucent pixels blend only once.
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      ctx.drawImage(this._bgCanvas, 0, 0);
      ctx.restore();
      ctx.scale(m.flipH ? -1 : 1, m.flipV ? -1 : 1);
      ctx.rotate(-angle);
      ctx.translate(-cx, -cy);
      ctx.globalAlpha = this._renderMode === 'preview' ? 1 : map.opacity;
      this._drawMapledImage(map, size);
      ctx.restore();
    }
  }

  // The cached foreground: LED panels (setup) or the dark mask + LED borders
  // (preview). Drawn into the fg offscreen canvas by _rebuildStaticLayers.
  _drawStaticForeground(W, H) {
    const ctx = this.ctx;
    if (this._renderMode === 'preview') {
      if (this._maskOutside) {
        const path = new Path2D();
        const x0 = -this.viewTx / this.viewScale;
        const y0 = -this.viewTy / this.viewScale;
        const wW = W / this.viewScale, wH = H / this.viewScale;
        path.rect(x0, y0, wW, wH);
        for (const led of this._visibleLeds()) {
          const cs = this._ledCorners(led);
          path.moveTo(cs[0].x, cs[0].y);
          path.lineTo(cs[1].x, cs[1].y);
          path.lineTo(cs[2].x, cs[2].y);
          path.lineTo(cs[3].x, cs[3].y);
          path.closePath();
        }
        ctx.fillStyle = 'rgba(0,0,0,0.85)';
        ctx.fill(path, 'evenodd');
      }
      for (const led of this._visibleLeds()) this._drawLed(led, { borderOnly: true });
    } else {
      for (const led of this._visibleLeds()) this._drawLed(led, {});
    }
  }

  // Dashed rubber-band rectangle for marquee selection.
  _drawMarquee() {
    const mq = this._marquee;
    if (!mq || !mq.moved) return;
    const ctx = this.ctx;
    const x = Math.min(mq.wx0, mq.wx1), y = Math.min(mq.wy0, mq.wy1);
    const w = Math.abs(mq.wx1 - mq.wx0), h = Math.abs(mq.wy1 - mq.wy0);
    ctx.save();
    ctx.fillStyle = 'rgba(129,172,255,0.12)';
    ctx.strokeStyle = 'rgba(129,172,255,0.9)';
    ctx.lineWidth = 1 / this.viewScale;
    ctx.setLineDash([5 / this.viewScale, 3 / this.viewScale]);
    ctx.fillRect(x, y, w, h);
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
  }

  _drawMapledHandles() {
    const cur = this._currentMapled();
    if (!cur || !cur.image) return;
    const sz = this._mapledNaturalSize(cur.image);
    const w = sz.w * cur.scale, h = sz.h * cur.scale;
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = '#ea5f28';
    ctx.lineWidth = 2 / this.viewScale;
    ctx.setLineDash([8 / this.viewScale, 4 / this.viewScale]);
    ctx.strokeRect(cur.x, cur.y, w, h);
    ctx.setLineDash([]);

    const pts = [
      { x: cur.x,         y: cur.y },
      { x: cur.x + w / 2, y: cur.y },
      { x: cur.x + w,     y: cur.y },
      { x: cur.x + w,     y: cur.y + h / 2 },
      { x: cur.x + w,     y: cur.y + h },
      { x: cur.x + w / 2, y: cur.y + h },
      { x: cur.x,         y: cur.y + h },
      { x: cur.x,         y: cur.y + h / 2 },
    ];
    const sz2 = HANDLE / this.viewScale;
    ctx.fillStyle = '#ea5f28';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5 / this.viewScale;
    for (const p of pts) {
      ctx.fillRect(p.x - sz2 / 2, p.y - sz2 / 2, sz2, sz2);
      ctx.strokeRect(p.x - sz2 / 2, p.y - sz2 / 2, sz2, sz2);
    }
    ctx.restore();
  }

  _drawGrid(W, H) {
    const ctx = this.ctx;
    const g = this.gridSize;
    const x0 = -this.viewTx / this.viewScale;
    const y0 = -this.viewTy / this.viewScale;
    const x1 = x0 + W / this.viewScale;
    const y1 = y0 + H / this.viewScale;
    ctx.lineWidth = 1 / this.viewScale;

    ctx.strokeStyle = 'rgba(255,255,255,0.04)';
    ctx.beginPath();
    for (let x = Math.floor(x0 / g) * g; x < x1; x += g) {
      ctx.moveTo(x, y0); ctx.lineTo(x, y1);
    }
    for (let y = Math.floor(y0 / g) * g; y < y1; y += g) {
      ctx.moveTo(x0, y); ctx.lineTo(x1, y);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(255,255,255,0.09)';
    ctx.beginPath();
    const G = g * 5;
    for (let x = Math.floor(x0 / G) * G; x < x1; x += G) {
      ctx.moveTo(x, y0); ctx.lineTo(x, y1);
    }
    for (let y = Math.floor(y0 / G) * G; y < y1; y += G) {
      ctx.moveTo(x0, y); ctx.lineTo(x1, y);
    }
    ctx.stroke();

    if (x0 < 0 && x1 > 0) {
      ctx.strokeStyle = 'rgba(244,63,94,0.5)';
      ctx.beginPath(); ctx.moveTo(0, y0); ctx.lineTo(0, y1); ctx.stroke();
    }
    if (y0 < 0 && y1 > 0) {
      ctx.strokeStyle = 'rgba(34,197,94,0.5)';
      ctx.beginPath(); ctx.moveTo(x0, 0); ctx.lineTo(x1, 0); ctx.stroke();
    }
  }

  _drawLed(led, opts = {}) {
    const ctx = this.ctx;
    const m = led.map2d;
    const selected = this.ledManager.isSelected(led.id);
    const cx = m.x + m.w / 2;
    const cy = m.y + m.h / 2;

    const inActiveGroup = (this.activeGroup === GROUP_ALL) || ((led.group || '') === this.activeGroup);
    const dimmed = !inActiveGroup;

    ctx.save();
    if (dimmed) ctx.globalAlpha = 0.35;
    ctx.translate(cx, cy);
    ctx.rotate(m.rotation);
    ctx.translate(-m.w / 2, -m.h / 2);

    if (!opts.borderOnly) {
      const fill = led.locked
        ? 'rgba(120, 120, 130, 0.55)'
        : led.color.replace('hsl', 'hsla').replace(')', ', 0.85)');
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, m.w, m.h);

      const cellsX = Math.max(2, Math.min(40, Math.round(m.w / 12)));
      const cellsY = Math.max(2, Math.min(40, Math.round(m.h / 12)));
      ctx.strokeStyle = 'rgba(0,0,0,0.18)';
      ctx.lineWidth = 0.5 / this.viewScale;
      ctx.beginPath();
      for (let i = 1; i < cellsX; i++) {
        const x = (m.w * i) / cellsX;
        ctx.moveTo(x, 0); ctx.lineTo(x, m.h);
      }
      for (let i = 1; i < cellsY; i++) {
        const y = (m.h * i) / cellsY;
        ctx.moveTo(0, y); ctx.lineTo(m.w, y);
      }
      ctx.stroke();
    }

    ctx.strokeStyle = selected
      ? '#ffffff'
      : (opts.borderOnly ? led.color : 'rgba(255,255,255,0.5)');
    ctx.lineWidth = (selected ? 2 : (opts.borderOnly ? 1.5 : 1)) / this.viewScale;
    ctx.strokeRect(0, 0, m.w, m.h);

    const fontSize = Math.max(10, Math.min(16, m.h / 6)) / this.viewScale;
    ctx.fillStyle = opts.borderOnly ? '#ffffff' : 'rgba(255,255,255,0.95)';
    ctx.font = `600 ${fontSize}px "Halyard Text", Inter, sans-serif`;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    const pad = 6 / this.viewScale;
    if (!opts.borderOnly || m.h > 40 / this.viewScale) {
      ctx.fillText(led.name, pad, pad);
      if (!opts.borderOnly) {
        ctx.font = `500 ${fontSize * 0.85}px "Halyard Text", Inter, sans-serif`;
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        const info = led.group
          ? `${led.realW}×${led.realH}mm · ${led.group}`
          : `${led.realW}×${led.realH}mm · ${led.pixelW}×${led.pixelH}px`;
        ctx.fillText(info, pad, pad + fontSize + 2 / this.viewScale);
      }
    }

    if (selected && !led.locked) {
      const handles = this._handlePositions(m);
      ctx.fillStyle = '#ea5f28';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5 / this.viewScale;
      for (const h of handles) {
        ctx.fillRect(h.x - HANDLE / 2, h.y - HANDLE / 2, HANDLE, HANDLE);
        ctx.strokeRect(h.x - HANDLE / 2, h.y - HANDLE / 2, HANDLE, HANDLE);
      }
      ctx.beginPath();
      ctx.moveTo(m.w / 2, 0);
      ctx.lineTo(m.w / 2, -ROT_HANDLE_OFFSET);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(m.w / 2, -ROT_HANDLE_OFFSET, HANDLE / 1.4, 0, Math.PI * 2);
      ctx.fillStyle = '#22c55e';
      ctx.fill(); ctx.stroke();
    }

    if (led.locked) {
      const s = Math.max(10, Math.min(18, m.w / 8)) / this.viewScale;
      const x = m.w - s - 4 / this.viewScale;
      const y = 4 / this.viewScale;
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(x, y, s, s);
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = Math.max(1, 1 / this.viewScale);
      ctx.strokeRect(x + s * 0.20, y + s * 0.42, s * 0.60, s * 0.42);
      ctx.beginPath();
      ctx.arc(x + s * 0.50, y + s * 0.42, s * 0.22, Math.PI, 0, false);
      ctx.stroke();
    }

    ctx.restore();
  }
}
