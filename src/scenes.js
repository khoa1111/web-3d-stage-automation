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

import { Editor2D, stopLiveStream, cloneProjectionState } from './editor2d.js';

export class SceneManager extends EventTarget {
  constructor(editor, { container, onApply } = {}) {
    super();
    this.editor = editor;
    this.onApply = onApply || (() => {});
    this.container = container || document.getElementById('view-3d');

    /** @type {Array<{ name: string, groups: Map, projection: object }>} */
    this.scenes = [{ name: 'Scene 01', groups: editor.getGroupsMap(), projection: editor.getProjectionState() }];
    this.current = 0;

    this._buildHud();
    this._render();
  }

  // ---- public API ----
  get currentScene() { return this.scenes[this.current]; }

  addScene() {
    // Clone the current scene's media so the new scene starts as a copy.
    const groups = Editor2D.cloneGroupsMap(this.editor.getGroupsMap());
    const projection = cloneProjectionState(this.editor.getProjectionState());
    const name = `Scene ${String(this.scenes.length + 1).padStart(2, '0')}`;
    this.scenes.push({ name, groups, projection });
    this.go(this.scenes.length - 1);
  }

  go(index, force = false) {
    if (index < 0 || index >= this.scenes.length || (!force && index === this.current)) {
      this._render();
      return;
    }
    this.current = index;
    this.editor.setGroupsMap(this.scenes[index].groups);
    this.editor.setProjectionState(this.scenes[index].projection);
    this._render();
    this.onApply(this.scenes[index]);
    this.dispatchEvent(new CustomEvent('scene-changed', { detail: { index, scene: this.scenes[index] } }));
  }

  prev() { if (this.current > 0) this.go(this.current - 1); }
  next() { if (this.current < this.scenes.length - 1) this.go(this.current + 1); }

  // Remove a scene entirely (its media is disposed). Keeps at least one scene.
  removeScene(index) {
    if (this.scenes.length <= 1 || index < 0 || index >= this.scenes.length) return false;
    this._disposeSceneMedia(this.scenes[index]);
    this.scenes.splice(index, 1);
    let next = this.current;
    if (index === this.current) next = Math.max(0, index - 1);
    else if (index < this.current) next = this.current - 1;
    this.current = -1; // force re-apply onto the editor
    this.go(Math.min(next, this.scenes.length - 1), true);
    return true;
  }

  // Replace the whole scene list (used when restoring a saved project).
  setScenes(list, activeIndex = 0) {
    if (!Array.isArray(list) || !list.length) return;
    this.scenes = list;
    this.current = -1;
    this.go(Math.min(Math.max(0, activeIndex), list.length - 1), true);
  }

  _disposeSceneMedia(scene) {
    for (const [, g] of scene.groups) {
      if (g.image instanceof HTMLVideoElement) {
        try { g.image.pause(); } catch {}
        stopLiveStream(g.image);
      }
    }
    const tex = scene.projection?.texture;
    if (tex instanceof HTMLVideoElement) {
      try { tex.pause(); } catch {}
      stopLiveStream(tex);
    }
  }

  // ---- HUD ----
  _buildHud() {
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
    `;
    this.container.appendChild(hud);
    this.hud = hud;
    this._menu = hud.querySelector('.scene-menu');
    this._nameEl = hud.querySelector('.scene-current-name');

    hud.querySelector('.scene-prev').addEventListener('click', () => this.prev());
    hud.querySelector('.scene-next').addEventListener('click', () => this.next());
    hud.querySelector('.scene-add').addEventListener('click', () => this.addScene());
    hud.querySelector('.scene-current').addEventListener('click', (e) => {
      e.stopPropagation();
      this._menu.classList.toggle('hidden');
      if (!this._menu.classList.contains('hidden')) this._renderMenu();
    });
    // Close the menu when clicking elsewhere.
    document.addEventListener('click', () => this._menu.classList.add('hidden'));
  }

  _renderMenu() {
    this._menu.innerHTML = '';
    this.scenes.forEach((s, i) => {
      const li = document.createElement('li');
      li.className = 'scene-menu-item' + (i === this.current ? ' active' : '');

      const name = document.createElement('span');
      name.className = 'scene-menu-name';
      name.textContent = s.name;
      name.addEventListener('click', (e) => { e.stopPropagation(); this._menu.classList.add('hidden'); this.go(i); });
      li.appendChild(name);

      // Per-scene delete. Hidden when only one scene remains (and in viewer mode
      // via CSS), since a project always keeps at least one scene.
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
          else this._menu.classList.add('hidden');
        });
        li.appendChild(rm);
      }

      this._menu.appendChild(li);
    });
  }

  _render() {
    if (this._nameEl) this._nameEl.textContent = this.currentScene.name;
    const prevBtn = this.hud?.querySelector('.scene-prev');
    const nextBtn = this.hud?.querySelector('.scene-next');
    if (prevBtn) prevBtn.disabled = this.current === 0;
    if (nextBtn) nextBtn.disabled = this.current === this.scenes.length - 1;
  }
}
