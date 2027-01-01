// Scene system.
//
// A "scene" stores the per-group media assignments (image/video + position /
// scale / opacity) for every LED group. The LED geometry/layout is shared
// across all scenes — only the media differs. This lets a show be built as a
// sequence of looks: Scene 01 holds led*-video01, Scene 02 holds led*-video02…
//
// The active scene's media map IS editor._groups (a live reference), so any
// edit the user makes is automatically saved to the current scene. Switching
// scenes swaps the whole map in/out; "+" clones the current scene's media.

import { Editor2D, disposeMapledVideo } from './editor2d.js';

export class SceneManager extends EventTarget {
  constructor(editor, { container, containers, onApply, mediaUrls = [] } = {}) {
    super();
    this.editor = editor;
    this.mediaUrls = mediaUrls;
    this.onApply = onApply || (() => {});
    // The HUD is rendered into every container so the scene picker + master
    // audio control are available in both the 3D view and the 2D mapping view.
    this.containers = containers
      || [container || document.getElementById('view-3d'), document.getElementById('view-2d')].filter(Boolean);

    /** @type {Array<{ name: string, groups: Map }>} */
    this.scenes = [{ name: 'Scene 01', groups: editor.getGroupsMap() }];
    this.current = 0;
    editor.onRetireVideo = video => this._disposeVideos([video], this.scenes);

    /** @type {Array<{hud:HTMLElement, menu:HTMLElement, nameEl:HTMLElement, audioBtn:HTMLElement, vol:HTMLInputElement}>} */
    this._huds = [];
    for (const c of this.containers) this._buildHud(c);
    this._render();
    this._renderAudio();
    editor.addEventListener("master-audio-changed", () => this._renderAudio());
  }

  // ---- public API ----
  get currentScene() { return this.scenes[this.current]; }

  addScene() {
    // Clone the current scene's media so the new scene starts as a copy.
    const groups = Editor2D.cloneGroupsMap(this.editor.getGroupsMap());
    const name = `Scene ${String(this.scenes.length + 1).padStart(2, '0')}`;
    this.scenes.push({ name, groups });
    this.go(this.scenes.length - 1);
  }

  go(index, force = false) {
    if (index < 0 || index >= this.scenes.length || (!force && index === this.current)) {
      this._render();
      return;
    }
    this.current = index;
    this.editor.setGroupsMap(this.scenes[index].groups);
    this._render();
    this.onApply(this.scenes[index]);
    this.dispatchEvent(new CustomEvent('scene-changed', { detail: { index, scene: this.scenes[index] } }));
  }

  prev() { if (this.current > 0) this.go(this.current - 1); }
  next() { if (this.current < this.scenes.length - 1) this.go(this.current + 1); }

  // Remove a scene entirely (its media is disposed). Keeps at least one scene.
  removeScene(index) {
    if (this.scenes.length <= 1 || index < 0 || index >= this.scenes.length) return false;
    const [removed] = this.scenes.splice(index, 1);
    this._disposeRemovedScenes([removed], this.scenes);
    if (index === this.current) {
      this.go(Math.max(0, index - 1), true);
    } else {
      // Reapplying the current map would pause playback and cancel its imports.
      if (index < this.current) this.current--;
      this._render();
      this.dispatchEvent(new CustomEvent('scene-changed', {
        detail: { index: this.current, scene: this.currentScene }
      }));
    }
    return true;
  }

  // Replace the whole scene list (used when restoring a saved project).
  setScenes(list, activeIndex = 0) {
    if (!Array.isArray(list) || !list.length) return;
    this._disposeRemovedScenes(this.scenes, list);
    this.scenes = list;
    this.current = -1;
    this.go(Math.min(Math.max(0, activeIndex), list.length - 1), true);
  }

  _collectVideos(scenes) {
    const videos = new Set();
    for (const scene of scenes) {
      for (const [, group] of scene.groups) {
        if (group.image instanceof HTMLVideoElement) videos.add(group.image);
      }
    }
    return videos;
  }

  _disposeRemovedScenes(previous, next) {
    this._disposeVideos(this._collectVideos(previous), next);
  }

  _disposeVideos(removed, next) {
    const keep = this._collectVideos(next);
    for (const video of removed) {
      if (!keep.has(video)) disposeMapledVideo(video);
    }

    // Cloned scenes have distinct elements pointing to the same object URL.
    // Only retire URLs created by the local file and batch importers.
    if (!this.mediaUrls.length) return;
    const used = new Set([...keep].map(video => video.src));
    let write = 0;
    for (const url of new Set(this.mediaUrls)) {
      if (used.has(url)) this.mediaUrls[write++] = url;
      else URL.revokeObjectURL(url);
    }
    this.mediaUrls.length = write;
  }

  // ---- HUD ----
  _buildHud(container) {
    const hud = document.createElement('div');
    hud.className = 'scene-hud';
    hud.innerHTML = `
      <button class="scene-btn scene-prev" title="Previous scene" aria-label="Previous scene">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
      </button>
      <div class="scene-current-wrap">
        <button class="scene-current" title="Scenes">
          <span class="scene-current-name">Scene 01</span>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>
        </button>
        <ul class="scene-menu hidden"></ul>
      </div>
      <button class="scene-btn scene-next" title="Next scene" aria-label="Next scene">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
      </button>
      <button class="scene-btn scene-add" title="Add scene (copy current)" aria-label="Add scene">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
      </button>
      <span class="scene-sep"></span>
      <div class="master-audio-wrap">
        <button class="master-audio-btn" title="Master audio" aria-label="Master audio"></button>
        <button type="button" class="volume-toggle" aria-label="Master volume" aria-expanded="false">100%</button>
        <div class="master-audio-vol">
          <input type="range" min="0" max="100" value="100" aria-label="Master volume" />
        </div>
      </div>
    `;
    container.appendChild(hud);

    const entry = {
      hud,
      menu:    hud.querySelector('.scene-menu'),
      nameEl:  hud.querySelector('.scene-current-name'),
      audioBtn: hud.querySelector('.master-audio-btn'),
      vol:     hud.querySelector('.master-audio-vol input'),
    };
    this._huds.push(entry);
    const volumeToggle = hud.querySelector('.volume-toggle');
    const panel = hud.querySelector('.master-audio-vol');
    panel.id = 'master-volume-' + this._huds.length;
    volumeToggle.setAttribute('aria-controls', panel.id);
    const expand = (open) => {
      volumeToggle.setAttribute('aria-expanded', String(open));
      panel.classList.toggle('is-open', open);
    };
    volumeToggle.addEventListener('click', () => expand(!panel.classList.contains('is-open')));
    const wrap = volumeToggle.parentElement;
    wrap.addEventListener('focusout', e => {
      if (!wrap.contains(e.relatedTarget)) expand(false);
    });
    wrap.addEventListener('keydown', e => {
      if (e.key === 'Escape') { expand(false); volumeToggle.focus(); }
    });

    hud.querySelector('.scene-prev').addEventListener('click', () => this.prev());
    hud.querySelector('.scene-next').addEventListener('click', () => this.next());
    hud.querySelector('.scene-add').addEventListener('click', () => this.addScene());
    hud.querySelector('.scene-current').addEventListener('click', (e) => {
      e.stopPropagation();
      const wasHidden = entry.menu.classList.contains('hidden');
      this._closeMenus();
      if (wasHidden) { entry.menu.classList.remove('hidden'); this._renderMenu(); }
    });

    // Master audio: click toggles on/off; the volume slider lives in a popover
    // revealed on hover. Default is on at 100%.
    entry.audioBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.editor.setMasterAudio(!this.editor.getMasterAudio());
      this._renderAudio();
    });
    // Remember the level when a slider drag begins, so dragging to 0 restores
    // the pre-drag level (not the tiny value just before 0) when re-enabled.
    let volDragStart = null;
    entry.vol.addEventListener('pointerdown', () => {
      const on = this.editor.getMasterAudio?.();
      const v = this.editor.getMasterVolume?.() ?? 1;
      volDragStart = (on && v > 0) ? v : null;
    });
    const endVolDrag = () => { volDragStart = null; };
    entry.vol.addEventListener('pointerup', endVolDrag);
    entry.vol.addEventListener('pointercancel', endVolDrag);
    entry.vol.addEventListener('input', (e) => {
      const val = (+e.target.value || 0) / 100;
      // 0 mutes (icon → off) but keeps the level; >0 sets it and turns on.
      if (val <= 0) this.editor.muteMasterKeeping?.(volDragStart);
      else this.editor.setMasterVolume(val);
      this._renderAudio();
    });

    // Close the scene menu when clicking elsewhere.
    document.addEventListener('click', () => this._closeMenus());
  }

  _closeMenus() {
    for (const h of this._huds) h.menu.classList.add('hidden');
  }

  _renderMenu() {
    for (const h of this._huds) {
      if (h.menu.classList.contains('hidden')) continue;
      h.menu.innerHTML = '';
      this.scenes.forEach((s, i) => {
        const li = document.createElement('li');
        li.className = 'scene-menu-item' + (i === this.current ? ' active' : '');

        const name = document.createElement('span');
        name.className = 'scene-menu-name';
        name.textContent = s.name;
        name.addEventListener('click', (e) => { e.stopPropagation(); this._closeMenus(); this.go(i); });
        li.appendChild(name);

        // Per-scene delete. Hidden when only one scene remains (and in viewer
        // mode via CSS), since a project always keeps at least one scene.
        if (this.scenes.length > 1) {
          const rm = document.createElement('button');
          rm.className = 'scene-remove';
          rm.title = 'Remove scene';
          rm.setAttribute('aria-label', 'Remove scene');
          rm.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
          rm.addEventListener('click', (e) => {
            e.stopPropagation();
            this.removeScene(i);
            if (this.scenes.length > 1) this._renderMenu();
            else this._closeMenus();
          });
          li.appendChild(rm);
        }

        h.menu.appendChild(li);
      });
    }
  }

  // Reflect master-audio on/off + volume across every HUD's button + slider.
  // When off, the slider reads 0; turning the icon back on restores the
  // remembered level (masterVolume), so the slider jumps back to it.
  _renderAudio() {
    const on = this.editor.getMasterAudio?.() ?? true;
    const vol = on ? Math.round((this.editor.getMasterVolume?.() ?? 1) * 100) : 0;
    for (const h of this._huds) {
      h.audioBtn.classList.toggle('is-off', !on);
      h.audioBtn.title = on ? 'Master audio (on)' : 'Master audio (off)';
      h.audioBtn.innerHTML = on ? AUDIO_ON_ICON : AUDIO_OFF_ICON;
      h.audioBtn.setAttribute('aria-pressed', String(!on));
      h.audioBtn.setAttribute('aria-label', 'Mute master audio');
      const toggle = h.hud.querySelector('.volume-toggle');
      toggle.textContent = vol + '%';
      toggle.setAttribute('aria-label', 'Master volume ' + vol + '%');
      if (+h.vol.value !== vol) h.vol.value = String(vol);
    }
  }

  _render() {
    for (const h of this._huds) {
      h.nameEl.textContent = this.currentScene.name;
      const prevBtn = h.hud.querySelector('.scene-prev');
      const nextBtn = h.hud.querySelector('.scene-next');
      if (prevBtn) prevBtn.disabled = this.current === 0;
      if (nextBtn) nextBtn.disabled = this.current === this.scenes.length - 1;
    }
  }
}

const AUDIO_ON_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
const AUDIO_OFF_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
