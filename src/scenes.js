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

import { Editor2D } from './editor2d.js';

export class SceneManager extends EventTarget {
  constructor(editor, { container, onApply } = {}) {
    super();
    this.editor = editor;
    this.onApply = onApply || (() => {});
    this.container = container || document.getElementById('view-3d');

    /** @type {Array<{ name: string, groups: Map }>} */
    this.scenes = [{ name: 'Scene 01', groups: editor.getGroupsMap() }];
    this.current = 0;

    this._buildHud();
    this._render();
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

  go(index) {
    if (index < 0 || index >= this.scenes.length || index === this.current) {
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
      li.textContent = s.name;
      li.addEventListener('click', (e) => { e.stopPropagation(); this._menu.classList.add('hidden'); this.go(i); });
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
