// Three.js based 3D viewer with click-to-select for LED panels.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { MapledOverlay3D } from './mapledOverlay3d.js';

import { bindContextRecovery, renderPreview } from './renderPreview.mjs';

import {followFrames} from './followFrames.mjs';

export class Viewer3D extends EventTarget {
  constructor(container, ledManager) {
    super();
    this.container = container;
    this.ledManager = ledManager;
    /** @type {MapledOverlay3D|null} */
    this.mapledOverlay = null;

    // Scene & camera.
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0a0f1d);
    this.scene.fog = new THREE.Fog(0x0a0f1d, 60, 200);

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 5000);
    this.camera.position.set(22, 18, 22);

    // preserveDrawingBuffer is intentionally OFF: it carries a per-frame GPU
    // cost on every rendered frame, for a feature (the Share thumbnail) used
    // only when the dialog opens. captureThumbnail() instead renders one fresh
    // frame and reads it back synchronously in the same task, which works
    // without preserving the buffer.
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // Shadows are world-space: camera orbit and video playback don't change
    // them, only moving/added geometry and LED-mesh visibility do. Drive the
    // (expensive 2048² PCF-soft) shadow pass manually via invalidateShadows()
    // instead of recomputing it on every rendered frame.
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = true; // bake once on first frame
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 1;
    this.controls.maxDistance = 500;
    this.controls.target.set(0, 0, 0);
    // Right mouse pans; left orbits; middle is handled by us as "look around"
    // (rotate the view in place without moving the camera).
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: null, RIGHT: THREE.MOUSE.PAN };
    this._look = null; // active middle-drag look-around state

    this._setupLights();
    this._setupHelpers();

    // Picking infra.
    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this._dragStart = null;
    this._hoverMesh = null;
    this._hoverOriginalEmissive = null;

    /** @type {THREE.Object3D|null} */
    this.modelRoot = null;
    this._allMeshes = [];

    this._wireframe = false;
    this._backface = true; // true = cull backfaces (FrontSide), default for imported single-sided geometry
    this._darkMode = true;              // override all model materials to flat dark gray (default on)
    this._darkOrig = new Map();         // material -> { color, map } captured before override

    // Highlight set: objects the user has clicked/marked in the 3D view as a
    // *selection* (not yet LEDs). The "+LEDs" button converts these to LEDs.
    this._highlight = new Set();        // THREE.Mesh
    this._highlightOrig = new Map();    // mesh -> [emissive hex per material]

    this._bind();
    this._loop = this._loop.bind(this);
    this._lastFrame = performance.now();
    this._fpsAccum = 0; this._fpsCount = 0; this._fps = 0;

    // Render-loop control. The loop is rAF-based but only kept alive while the
    // 3D view is visible OR a video texture is animating; otherwise we render
    // on demand (camera moves, LED changes). Saves ~16ms/frame in 2D mode.
    this._active = true;
    this._rafId = 0;
    this._needsRender = true;
    this._videoTextures = new Map();
    bindContextRecovery(this);
    this._kickLoop();

    // OrbitControls fires 'change' on every camera tweak — request one frame.
    this.controls.addEventListener('change', () => this.requestRender());

    ledManager.on('selection', () => { this._refreshSelectionVisuals(); this.requestRender(); });
    ledManager.on('change',    () => { this._refreshSelectionVisuals(); this.requestRender(); });
  }

  // Pause / resume the render loop. Called by main.js when switching to 2D.
  setActive(on) {
    const was = this._active;
    this._active = !!on;
    if (this._active && !was) {
      this._needsRender = true;
      this._kickLoop();
    }
    // When inactive we let the running loop drain; it stops itself once the
    // queued frame is rendered (see _loop()).
  }

  // Decoded frames, camera movement and edits independently wake the viewer.
  trackVideoTexture(tex) {
    if (!tex) return;
    if (this._videoTextures.has(tex)) return;
    const stop = followFrames(tex.image, () => {
      if (this._active) this.requestRender();
    });
    this._videoTextures.set(tex,stop);
    this._needsRender = true;
    this._kickLoop();
  }
  untrackVideoTexture(tex) {
    if (!tex) return;
    this._videoTextures.get(tex)?.();
    this._videoTextures.delete(tex);
  }

  // A visible tab can have both RAF and video callbacks throttled.
  drawDelayedFrame() {
    if (this._contextLost || !this._active || document.hidden) return;
    let ready = false;
    for (const tex of this._videoTextures.keys()) {
      const v = tex.image;
      if (!v || v.paused || v.ended || v.seeking || v.readyState < 2) continue;
      tex.needsUpdate = true;
      ready = true;
    }
    if (!ready) return;
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this._needsRender = true;
    this._loop();
  }

  _needsVideoPolling() {
    for (const [tex,stop] of this._videoTextures) {
      if (stop) continue;
      const v = tex?.image;
      if (v instanceof HTMLVideoElement && !v.paused && !v.ended) return true;
    }
    return false;
  }

  requestRender() { this._needsRender = true; this._kickLoop(); }

  // Mark the shadow map dirty so it is recomputed on the next frame. Call this
  // whenever shadow casters change (model loaded, mesh visibility/side toggled).
  invalidateShadows() {
    this.renderer.shadowMap.needsUpdate = true;
    this.requestRender();
  }

  _kickLoop() {
    if (this._contextLost || this._rafId) return;
    this._rafId = requestAnimationFrame(this._loop);
  }

  // Bootstrap the 3D mapled overlay. Called once main.js has constructed
  // both Editor2D and Viewer3D so the overlay can subscribe to editor events.
  attachEditor(editor) {
    if (this.mapledOverlay) this.mapledOverlay.dispose();
    this.mapledOverlay = new MapledOverlay3D(this.scene, this.ledManager, editor, this);
  }

  _setupLights() {
    const hemi = new THREE.HemisphereLight(0x9bbcff, 0x0a0f1d, 0.55);
    this.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xffffff, 1.1);
    key.position.set(10, 18, 12);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.left = -25; key.shadow.camera.right = 25;
    key.shadow.camera.top = 25; key.shadow.camera.bottom = -25;
    this.scene.add(key);

    const fill = new THREE.DirectionalLight(0x88aaff, 0.35);
    fill.position.set(-12, 6, -8);
    this.scene.add(fill);
  }

  _setupHelpers() {
    this.grid = new THREE.GridHelper(60, 60, 0x223355, 0x162033);
    this.grid.position.y = 0;
    this.scene.add(this.grid);

    this.axes = new THREE.AxesHelper(2.5);
    this.axes.position.y = 0.01;
    this.scene.add(this.axes);

    // A subtle ground plane to receive shadows.
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(200, 200),
      new THREE.ShadowMaterial({ opacity: 0.25 })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.scene.add(ground);
  }

  _bind() {
    const dom = this.renderer.domElement;
    dom.addEventListener('contextmenu', (e) => e.preventDefault());
    dom.addEventListener('pointerdown', (e) => {
      this._dragStart = { x: e.clientX, y: e.clientY };
      // Middle mouse → look-around (rotate the view in place).
      if (e.button === 1) {
        this._look = { x: e.clientX, y: e.clientY };
        try { dom.setPointerCapture(e.pointerId); } catch {}
        e.preventDefault();
      }
    });
    dom.addEventListener('pointerup', (e) => {
      if (e.button === 1 && this._look) {
        this._look = null;
        try { dom.releasePointerCapture(e.pointerId); } catch {}
      }
      if (!this._dragStart) return;
      const dx = e.clientX - this._dragStart.x;
      const dy = e.clientY - this._dragStart.y;
      this._dragStart = null;
      // Treat as click only if pointer barely moved; lets OrbitControls own drags.
      if (Math.hypot(dx, dy) < 4 && e.button === 0) {
        this._handleClick(e);
      }
    });
    dom.addEventListener('pointermove', (e) => {
      if (this._look) { this._lookAround(e); return; }
      this._handleHover(e);
    });
    dom.addEventListener('pointerleave', () => this._clearHover());

    window.addEventListener('resize', () => this.resize());
    // Also react to layout changes that don't fire a window resize: sidebar
    // collapse/expand, splitter drags, mode switches. The window-resize-only
    // path left the right edge stale because the canvas width wasn't recomputed.
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => this.resize());
      this._resizeObserver.observe(this.container);
    }
  }

  // Rotate the camera's view direction in place (target moves around the fixed
  // camera position), like a first-person "look around".
  _lookAround(e) {
    const SENS = 0.0032; // reduced a further 20%
    const dx = e.clientX - this._look.x;
    const dy = e.clientY - this._look.y;
    this._look.x = e.clientX;
    this._look.y = e.clientY;

    const up = new THREE.Vector3(0, 1, 0);
    // View vector from camera to current target.
    const v = this.controls.target.clone().sub(this.camera.position);
    const len = v.length() || 1;
    v.normalize();

    // Yaw around world up.
    v.applyAxisAngle(up, -dx * SENS);
    // Pitch around the camera's right axis, clamped to avoid flipping over the poles.
    const right = new THREE.Vector3().crossVectors(v, up).normalize();
    let pitch = -dy * SENS;
    const angleToUp = v.angleTo(up);
    const minA = 0.1, maxA = Math.PI - 0.1;
    pitch = Math.max(minA - angleToUp, Math.min(maxA - angleToUp, pitch));
    v.applyAxisAngle(right, pitch);

    this.controls.target.copy(this.camera.position).add(v.multiplyScalar(len));
    this.controls.update();
    this.requestRender();
  }

  // Field of view (perspective). Degrees.
  setFov(deg) {
    this.camera.fov = Math.max(10, Math.min(120, +deg || 45));
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }
  getFov() { return this.camera.fov; }

  // Snapshot the camera for project save: FOV + position + orbit target. With an
  // OrbitControls camera, position and target fully determine the view rotation.
  getCameraState() {
    const p = this.camera.position;
    const tgt = this.controls.target;
    const q = this.camera.quaternion;
    return {
      fov: this.camera.fov,
      position: { x: p.x, y: p.y, z: p.z },
      target: { x: tgt.x, y: tgt.y, z: tgt.z },
      quaternion: { x: q.x, y: q.y, z: q.z, w: q.w },
    };
  }

  // Restore a camera snapshot produced by getCameraState().
  setCameraState(s) {
    if (!s) return;
    if (typeof s.fov === 'number') this.camera.fov = Math.max(10, Math.min(120, s.fov));
    if (s.position) this.camera.position.set(s.position.x, s.position.y, s.position.z);
    if (s.target) this.controls.target.set(s.target.x, s.target.y, s.target.z);
    this.camera.updateProjectionMatrix();
    this.controls.update(); // re-derive orientation from position + target
    this.requestRender();
    // Let the UI (FOV slider) resync to the restored value.
    try { window.dispatchEvent(new CustomEvent('viewer-camera-changed')); } catch {}
  }

  resize() {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (!w || !h) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    // updateStyle=true so the (absolutely-positioned) canvas CSS size always
    // tracks the container — otherwise the right edge can stay stale.
    this.renderer.setSize(w, h, true);
    this.requestRender();
  }

  setLedOnly(on) {
    const available = !!this.mapledOverlay?.group.children.length;
    const next = !!on && available;
    if (this.ledOnly !== next) {
      this.ledOnly = next;
      this.invalidateShadows();
    }
    this.dispatchEvent(new CustomEvent('led-preview', {detail: {available, active: next}}));
  }

  setModel(root) {
    // Retire picks before disposal. The +LEDs button listens for highlight changes.
    this._clearHover();
    this.clearHighlight();
    this._dragStart = null;
    this._look = null;
    if (this.renderer.domElement.style.cursor === 'pointer') {
      this.renderer.domElement.style.cursor = 'default';
    }
    this.setLedOnly(false);
    if (this.modelRoot) {
      this.scene.remove(this.modelRoot);
      this.modelRoot.traverse((o) => {
        if (o.isMesh) {
          o.geometry?.dispose?.();
          if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose?.());
          else o.material?.dispose?.();
        }
      });
    }

    this.modelRoot = root;
    this.scene.add(root);
    this._darkOrig.clear(); // old materials are gone; drop stale capture entries

    // Catalog all meshes for picking / highlighting; ensure shadows.
    this._allMeshes = [];
    root.traverse((o) => {
      if (o.isMesh) {
        o.castShadow = true;
        o.receiveShadow = true;
        this._allMeshes.push(o);
      }
    });

    // Re-apply current wireframe / backface / dark state to the freshly loaded meshes.
    if (this._wireframe) this.setWireframe(true);
    this._applyBackface();
    if (this._darkMode) this._applyDarkMaterial();

    this.fitToObject(root);
    this.invalidateShadows(); // new geometry → rebake shadows once
    this.dispatchEvent(new CustomEvent('model-loaded', { detail: { root } }));
  }

  refreshMeshIndex() {
    this.clearHighlight(true);
    this._allMeshes = [];
    this.modelRoot?.traverse(node => { if (node.isMesh) this._allMeshes.push(node); });
    this.invalidateShadows();
  }

  // Frame the camera to fully encompass an object.
  fitToObject(obj, paddingFactor = 1.4) {
    const box = new THREE.Box3().setFromObject(obj);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());

    const maxDim = Math.max(size.x, size.y, size.z);
    const fov = this.camera.fov * (Math.PI / 180);
    // Keep the complete LED group inside the narrower field of view in portrait.
    const distance = obj === this.mapledOverlay?.group
      ? size.length() * 0.5 * paddingFactor / Math.sin(Math.atan(Math.tan(fov/2) * Math.min(1,this.camera.aspect)))
      : (maxDim / 2 / Math.tan(fov / 2)) * paddingFactor;

    const dir = new THREE.Vector3(1, 0.7, 1.1).normalize();
    this.camera.position.copy(center.clone().add(dir.multiplyScalar(distance)));
    this.controls.target.copy(center);
    this.camera.near = Math.max(0.05, distance / 200);
    this.camera.far = distance * 50;
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.requestRender();
  }

  setCameraPreset(preset) {
    if (!this.modelRoot) return;
    const box = new THREE.Box3().setFromObject(this.modelRoot);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const dist = Math.max(size.x, size.y, size.z) * 1.6;
    const presets = {
      front: [0, 0, dist],
      top: [0, dist, 0.001],
      left: [-dist, 0, 0],
      right: [dist, 0, 0],
      iso: [dist * 0.7, dist * 0.7, dist * 0.7],
    };
    const p = presets[preset] || presets.iso;
    this.camera.position.set(center.x + p[0], center.y + p[1], center.z + p[2]);
    this.controls.target.copy(center);
    this.controls.update();
    this.requestRender();
  }

  setGridVisible(v) { this.grid.visible = v; this.axes.visible = v; this.requestRender(); }
  setWireframe(on) {
    this._wireframe = on;
    for (const m of this._allMeshes) {
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      mats.forEach((mt) => { if (mt) mt.wireframe = on; });
    }
    this.requestRender();
  }

  // Backface culling: on → THREE.FrontSide (cull back faces); off → THREE.DoubleSide.
  // Only affects imported model meshes (not the mapled overlay, which manages its own side).
  setBackfaceCulling(on) {
    this._backface = on;
    this._applyBackface();
    this.invalidateShadows(); // material.side affects which faces cast shadows
  }
  _applyBackface() {
    const side = this._backface ? THREE.FrontSide : THREE.DoubleSide;
    for (const m of this._allMeshes) {
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      mats.forEach((mt) => { if (mt && mt.side !== side) { mt.side = side; mt.needsUpdate = true; } });
    }
  }

  // Dark override: force every model material to a flat dark gray (drops textures
  // and color so the model reads as plain geometry). Restores originals when off.
  setDarkMaterial(on) {
    this._darkMode = on;
    this._applyDarkMaterial();
    this.requestRender();
  }
  _applyDarkMaterial() {
    const GRAY = 0x3a3a3a;
    for (const m of this._allMeshes) {
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      mats.forEach((mt) => {
        if (!mt || !('color' in mt)) return;
        if (this._darkMode) {
          if (!this._darkOrig.has(mt)) {
            this._darkOrig.set(mt, { color: mt.color.getHex(), map: mt.map || null });
          }
          mt.color.setHex(GRAY);
          mt.map = null;
          mt.needsUpdate = true;
        } else {
          const orig = this._darkOrig.get(mt);
          if (orig) {
            mt.color.setHex(orig.color);
            mt.map = orig.map;
            mt.needsUpdate = true;
            this._darkOrig.delete(mt);
          }
        }
      });
    }
  }

  // ============ Highlight (pre-LED selection) ============
  isHighlighted(mesh) { return this._highlight.has(mesh); }
  getHighlightedMeshes() { return [...this._highlight]; }
  hasHighlight() { return this._highlight.size > 0; }

  _applyHighlightTint(mesh, on) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    if (on) {
      if (!this._highlightOrig.has(mesh)) {
        this._highlightOrig.set(mesh, mats.map((m) => (m && 'emissive' in m) ? m.emissive.getHex() : null));
      }
      mats.forEach((m) => { if (m && 'emissive' in m) m.emissive.setHex(0xff6a1f); });
    } else {
      const orig = this._highlightOrig.get(mesh);
      mats.forEach((m, i) => { if (m && 'emissive' in m && orig?.[i] != null) m.emissive.setHex(orig[i]); });
      this._highlightOrig.delete(mesh);
    }
  }

  toggleHighlight(mesh, additive = false) {
    if (!mesh) return;
    if (!additive) {
      // Clear everything except (possibly) the one we're toggling.
      for (const m of [...this._highlight]) if (m !== mesh) { this._applyHighlightTint(m, false); this._highlight.delete(m); }
    }
    if (this._highlight.has(mesh)) { this._applyHighlightTint(mesh, false); this._highlight.delete(mesh); }
    else { this._applyHighlightTint(mesh, true); this._highlight.add(mesh); }
    this.dispatchEvent(new CustomEvent('highlight-changed'));
    this.requestRender();
  }

  // Highlight every mesh under a node (used by the object tree).
  highlightNode(node, additive = false) {
    if (!additive) this.clearHighlight(true);
    node.traverse((o) => { if (o.isMesh) { if (!this._highlight.has(o)) { this._applyHighlightTint(o, true); this._highlight.add(o); } } });
    this.dispatchEvent(new CustomEvent('highlight-changed'));
    this.requestRender();
  }

  clearHighlight(silent = false) {
    if (!this._highlight.size) return;
    for (const m of [...this._highlight]) this._applyHighlightTint(m, false);
    this._highlight.clear();
    if (!silent) this.dispatchEvent(new CustomEvent('highlight-changed'));
    this.requestRender();
  }

  // ============ Visibility ============
  setObjectVisible(node, visible) {
    node.visible = !!visible;
    this.invalidateShadows(); // hiding/showing a mesh changes shadow casters
  }

  // ============ Picking ============
  _pointerToNDC(e) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  }

  _pickMesh(e) {
    if (!this._allMeshes.length) return null;
    this._pointerToNDC(e);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects(this._allMeshes, false);
    return hits.length ? hits[0].object : null;
  }

  _handleClick(e) {
    if (this.ledOnly || this.pickEnabled === false) return; // read-only viewer: no LED editing
    const mesh = this._pickMesh(e);
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    if (!mesh) {
      // Empty space: clear both the highlight set and the LED selection.
      if (!additive) { this.clearHighlight(); this.ledManager.clearSelection(); }
      return;
    }

    const led = this.ledManager.findByMesh(mesh.uuid);
    if (led) {
      // Already an LED → select it (highlighting an LED would be redundant).
      if (additive) this.ledManager.toggleSelection(led.id);
      else this.ledManager.select(led.id, false);
      return;
    }

    // Not an LED yet → highlight only. The "+LEDs" button converts the current
    // highlight set into LEDs. This avoids accidentally marking objects as LEDs.
    this.toggleHighlight(mesh, additive);
  }

  // Convert the current highlight set into LEDs (batched + selected).
  addHighlightedAsLeds() {
    const meshes = [...this._highlight];
    if (!meshes.length) return [];
    // Remove the highlight tint FIRST so add() captures each mesh's true
    // original material/emissive (otherwise LEDs would inherit the orange tint).
    for (const m of meshes) this._applyHighlightTint(m, false);
    this._highlight.clear();

    const added = [];
    this.ledManager._inBatchAdd = true;
    this.ledManager.beginBatch();
    try {
      this.ledManager.selection.clear();
      for (const mesh of meshes) {
        const r = this.ledManager.findByMesh(mesh.uuid) || this.ledManager.add(mesh);
        if (r) { added.push(r); this.ledManager.selection.add(r.id); }
      }
    } finally {
      this.ledManager.endBatch();
      this.ledManager._inBatchAdd = false;
    }
    this.ledManager._emit('change');
    this.ledManager._emit('selection');
    this.dispatchEvent(new CustomEvent('highlight-changed'));
    this.requestRender();
    return added;
  }

  // Walk up the ancestor chain from mesh to find the innermost Group whose
  // name contains a LED/screen keyword.
  _findLedGroup(mesh) {
    const LED_RE = /led|screen|display|panel/i;
    let cur = mesh.parent;
    while (cur && cur !== this.modelRoot && cur !== this.scene) {
      if (!cur.isMesh && cur.children.length > 0 && LED_RE.test(cur.name || '')) {
        return cur;
      }
      cur = cur.parent;
    }
    return null;
  }

  _handleHover(e) {
    if (this.ledOnly || this.pickEnabled === false) return; // read-only viewer: no hover highlight
    if (this._dragStart) return; // skip while orbiting
    const mesh = this._pickMesh(e);
    if (mesh === this._hoverMesh) return;
    this._clearHover();
    if (!mesh) {
      this.renderer.domElement.style.cursor = 'default';
      return;
    }
    this._hoverMesh = mesh;
    this.renderer.domElement.style.cursor = 'pointer';
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    this._hoverOriginalEmissive = mats.map((m) => (m && 'emissive' in m) ? m.emissive.getHex() : null);
    mats.forEach((m) => {
      if (m && 'emissive' in m) m.emissive.setHex(0x222266);
    });
    this.requestRender();
  }

  _clearHover() {
    if (!this._hoverMesh) return;
    const mats = Array.isArray(this._hoverMesh.material) ? this._hoverMesh.material : [this._hoverMesh.material];
    mats.forEach((m, i) => {
      if (m && 'emissive' in m && this._hoverOriginalEmissive?.[i] != null) {
        m.emissive.setHex(this._hoverOriginalEmissive[i]);
      }
    });
    this._hoverMesh = null;
    this._hoverOriginalEmissive = null;
    this.requestRender();
  }

  _refreshSelectionVisuals() {
    // Add an outline-like effect by boosting emissiveIntensity for selected LED meshes.
    for (const led of this.ledManager.list()) {
      const mesh = led._mesh;
      if (!mesh) continue;
      const selected = this.ledManager.isSelected(led.id);
      if (mesh.material && 'emissiveIntensity' in mesh.material) {
        mesh.material.emissiveIntensity = selected ? 1.4 : 0.55;
      }
    }
  }

  // ============ Auto-detect ============
  // Returns the array of newly-flagged LED records.
  autoDetectLEDs(predicate) {
    const added = [];
    for (const m of this._allMeshes) {
      if (this.ledManager.has(m.uuid)) continue;
      if (predicate(m)) {
        const r = this.ledManager.add(m);
        if (r) added.push(r);
      }
    }
    return added;
  }

  focusOnLed(led) {
    if (led?._mesh) this.fitToObject(led._mesh, 2.4);
  }

  // Grab a small JPEG snapshot (data URL) of the current 3D viewport, used as
  // the Share dialog preview + the admin project thumbnail. Renders one fresh
  // frame first so the capture matches what's on screen.
  captureThumbnail(maxW = 320, maxH = 200) {
    if (this._contextLost) return null;
    try {
      renderPreview(this.modelRoot, this.ledOnly, () => this.renderer.render(this.scene, this.camera));
      const src = this.renderer.domElement;
      const sw = src.width, sh = src.height;
      if (!sw || !sh) return null;
      const ratio = Math.min(maxW / sw, maxH / sh, 1);
      const w = Math.max(1, Math.round(sw * ratio));
      const h = Math.max(1, Math.round(sh * ratio));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#0a0f1d';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(src, 0, 0, w, h);
      return c.toDataURL('image/jpeg', 0.7);
    } catch {
      return null;
    }
  }

  // ============ Render Loop ============
  // Render only when active AND (something changed OR a video is playing OR
  // damping is in flight). When in 2D mode we skip render() entirely — this
  // saves ~16ms/frame regardless of how complex the scene is.
  _loop() {
    this._rafId = 0;
    if (this._contextLost || !this._active) return;

    // OrbitControls.update() applies damping and returns true while the camera
    // is still moving (active drag or residual momentum).
    const controlsMoving = this.controls.update();

    const playing = this._needsVideoPolling();
    if (this._needsRender || controlsMoving || playing) {
      this._needsRender = false;
      const now = performance.now();
      const dt = now - this._lastFrame;
      this._lastFrame = now;
      this._fpsAccum += dt; this._fpsCount++;
      if (this._fpsAccum >= 500) {
        this._fps = Math.round((this._fpsCount * 1000) / this._fpsAccum);
        this._fpsAccum = 0; this._fpsCount = 0;
        const el = document.getElementById('status-fps');
        if (el) el.textContent = `${this._fps} FPS`;
      }
      renderPreview(this.modelRoot, this.ledOnly, () => this.renderer.render(this.scene, this.camera));
    }
    // Stay awake only while there's a reason to: a playing video, camera
    // momentum, or a pending render. Otherwise sleep until an event (camera
    // change, hover, LED edit, requestRender) kicks the loop again. This frees
    // the CPU/GPU when the 3D view is idle instead of busy-rendering at 60fps.
    if (playing || controlsMoving || this._needsRender) this._kickLoop();
  }
}
