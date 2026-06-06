// 3D projection-mapping overlay — orthographic (parallel) texture projection.
//
// This is the engine behind the "Projection" LED shape type. Unlike
// MapledOverlay3D — which maps each group's image onto its individual LED
// panels — a projection group casts a single image/video ORTHOGRAPHICALLY onto
// the *whole imported 3D model*, exactly like a parallel-ray video projector.
//
// Pipeline per enabled group:
//   1. Pick a projection axis. 'auto' = perpendicular to the model's widest
//      bounding-box face (i.e. looking down the model's THINNEST dimension);
//      the user can override to X / Y / Z and flip the direction.
//   2. Build an orthonormal frame (U = right, V = up, N = projection axis) and
//      measure the model's footprint in that plane → a [0,1]×[0,1] image frame.
//   3. Clone every model mesh into an overlay group sharing a ShaderMaterial
//      that, per fragment, derives UV from world position projected onto U/V.
//      The fragment samples the alpha MASK (imported PNG, optionally inverted)
//      to carve out the visible area, then the texture inside it.
//
// Because all adjustment lives on the GROUP (axis / dir / mask), swapping the
// texture keeps the exact same projection setup — the new media simply inherits
// the current frame. (Requirement: "changing texture auto-applies the preview
// adjustment.")

import * as THREE from 'three';

const VERT = /* glsl */ `
  uniform vec3 uU;
  uniform vec3 uV;
  uniform vec2 uMin;
  uniform vec2 uExtent;
  varying vec2 vUv;
  void main() {
    vec3 wp = (modelMatrix * vec4(position, 1.0)).xyz;
    float u = (dot(wp, uU) - uMin.x) / max(uExtent.x, 1e-6);
    float v = (dot(wp, uV) - uMin.y) / max(uExtent.y, 1e-6);
    vUv = vec2(u, v);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAG = /* glsl */ `
  precision mediump float;
  uniform sampler2D uTex;
  uniform sampler2D uMask;
  uniform float uHasMask;
  uniform float uMaskInvert;
  varying vec2 vUv;
  void main() {
    // Outside the projection frame → no light hits the surface.
    if (vUv.x < 0.0 || vUv.x > 1.0 || vUv.y < 0.0 || vUv.y > 1.0) discard;
    float m = 1.0;
    if (uHasMask > 0.5) {
      m = texture2D(uMask, vUv).a;
      if (uMaskInvert > 0.5) m = 1.0 - m;
    }
    if (m < 0.01) discard;
    vec4 col = texture2D(uTex, vUv);
    gl_FragColor = vec4(col.rgb, col.a * m);
  }
`;

export class ProjectionOverlay3D {
  constructor(scene, ledManager, editor, viewer) {
    this.scene = scene;
    this.ledManager = ledManager;
    this.editor = editor;
    this.viewer = viewer;

    this.group = new THREE.Group();
    this.group.name = 'ProjectionOverlay3D';
    this.scene.add(this.group);

    /** @type {Map<string, {container:THREE.Group, material:THREE.ShaderMaterial, texTex:THREE.Texture|null, maskTex:THREE.Texture|null, srcKey:any, maskKey:any, modelRef:any}>} */
    this._entries = new Map();

    this._enabled = editor.getOverlay3dEnabled?.() ?? true;

    this._onChanged        = () => this.refresh();
    this._onOverlayToggled = (e) => { this._enabled = !!e.detail; this.refresh(); };
    this._onModelLoaded    = () => this.refresh();

    editor.addEventListener('projection-changed',  this._onChanged);
    editor.addEventListener('group-changed',       this._onChanged);
    editor.addEventListener('mapled-changed',      this._onChanged);
    editor.addEventListener('overlay-3d-toggled',  this._onOverlayToggled);
    ledManager.addEventListener('change',          this._onChanged);
    viewer?.addEventListener?.('model-loaded',     this._onModelLoaded);
  }

  setVisible(on) { this._enabled = !!on; this.refresh(); }

  refresh() {
    const model = this.viewer?.modelRoot;
    const activeGroups = new Set();

    if (this._enabled && model) {
      const frame = this._computeFrames(model);

      for (const [name, g] of this.editor.getGroupsMap()) {
        const p = g.projection;
        if (!p || !p.enabled || !g.image) continue;

        const axisFrame = frame[this._resolveAxis(p, model)];
        if (!axisFrame) continue;

        const entry = this._ensureEntry(name);
        this._rebuildMeshes(entry, model);
        this._updateTexture(entry, g.image);
        this._updateMask(entry, p);
        this._applyFrame(entry, axisFrame, p.dir);
        entry.container.visible = true;
        activeGroups.add(name);
      }
    }

    for (const [name, entry] of this._entries) {
      if (!activeGroups.has(name)) entry.container.visible = false;
    }

    this.viewer?.requestRender?.();
  }

  // ---------- projection frame maths ----------

  // Which world axis ('x'|'y'|'z') to project along. 'auto' = the model's
  // thinnest bounding-box dimension (perpendicular to its widest face).
  _resolveAxis(p, model) {
    if (p.axis === 'x' || p.axis === 'y' || p.axis === 'z') return p.axis;
    const box = new THREE.Box3().setFromObject(model);
    const s = box.getSize(new THREE.Vector3());
    if (s.x <= s.y && s.x <= s.z) return 'x';
    if (s.y <= s.x && s.y <= s.z) return 'y';
    return 'z';
  }

  // For each axis precompute the orthonormal frame + the model's footprint
  // (min / extent) along U and V, so swapping axis is instant.
  _computeFrames(model) {
    const box = new THREE.Box3().setFromObject(model);
    const min = box.min, max = box.max;
    const corners = [];
    for (let i = 0; i < 8; i++) {
      corners.push(new THREE.Vector3(
        (i & 1) ? max.x : min.x,
        (i & 2) ? max.y : min.y,
        (i & 4) ? max.z : min.z,
      ));
    }
    const out = {};
    for (const ax of ['x', 'y', 'z']) {
      const N = new THREE.Vector3(ax === 'x' ? 1 : 0, ax === 'y' ? 1 : 0, ax === 'z' ? 1 : 0);
      const { U, V } = this._basis(N);
      let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
      for (const c of corners) {
        const u = c.dot(U), v = c.dot(V);
        uMin = Math.min(uMin, u); uMax = Math.max(uMax, u);
        vMin = Math.min(vMin, v); vMax = Math.max(vMax, v);
      }
      out[ax] = { U, V, uMin, vMin, uExtent: uMax - uMin, vExtent: vMax - vMin };
    }
    return out;
  }

  // Right-handed frame around projection normal N. V points roughly "up" so the
  // texture lands upright; U is the in-plane right vector.
  _basis(N) {
    const up = Math.abs(N.y) > 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
    const U = new THREE.Vector3().crossVectors(up, N).normalize();
    const V = new THREE.Vector3().crossVectors(N, U).normalize();
    return { U, V };
  }

  _applyFrame(entry, f, dir) {
    // Flipping the direction mirrors the U axis (we view the model from the
    // opposite side), so the image isn't reversed when projected from behind.
    const U = dir < 0 ? f.U.clone().multiplyScalar(-1) : f.U;
    const uMin = dir < 0 ? -(f.uMin + f.uExtent) : f.uMin;
    const u = entry.material.uniforms;
    u.uU.value.copy(U);
    u.uV.value.copy(f.V);
    u.uMin.value.set(uMin, f.vMin);
    u.uExtent.value.set(f.uExtent, f.vExtent);
  }

  // ---------- per-group resources ----------

  _ensureEntry(name) {
    let entry = this._entries.get(name);
    if (entry) return entry;

    const material = new THREE.ShaderMaterial({
      uniforms: {
        uTex:        { value: null },
        uMask:       { value: null },
        uHasMask:    { value: 0 },
        uMaskInvert: { value: 0 },
        uU:          { value: new THREE.Vector3(1, 0, 0) },
        uV:          { value: new THREE.Vector3(0, 1, 0) },
        uMin:        { value: new THREE.Vector2(0, 0) },
        uExtent:     { value: new THREE.Vector2(1, 1) },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    const container = new THREE.Group();
    container.name = `Projection_${name || 'ungrouped'}`;
    container.renderOrder = 1001;
    this.group.add(container);

    entry = { container, material, texTex: null, maskTex: null, srcKey: null, maskKey: null, modelRef: null };
    this._entries.set(name, entry);
    return entry;
  }

  // Mirror the model's meshes (shared geometry, baked world matrix) so the
  // projection material can shade them. Rebuilt only when the model changes.
  _rebuildMeshes(entry, model) {
    if (entry.modelRef === model && entry.container.children.length) return;

    for (const child of [...entry.container.children]) entry.container.remove(child);

    model.updateWorldMatrix(true, true);
    model.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      const m = new THREE.Mesh(o.geometry, entry.material);
      m.matrixAutoUpdate = false;
      m.matrix.copy(o.matrixWorld);
      m.renderOrder = 1001;
      m.frustumCulled = false;
      entry.container.add(m);
    });
    entry.modelRef = model;
  }

  _updateTexture(entry, src) {
    if (entry.srcKey === src && entry.texTex) return;

    if (entry.texTex) {
      this.viewer?.untrackVideoTexture?.(entry.texTex);
      entry.texTex.dispose();
    }
    let tex = null;
    if (src instanceof HTMLVideoElement) {
      tex = new THREE.VideoTexture(src);
      tex.format = THREE.RGBAFormat;
      const wake = () => this.viewer?.requestRender?.();
      src.addEventListener('play', wake);
      src.addEventListener('seeked', wake);
    } else if (src instanceof HTMLImageElement) {
      tex = new THREE.Texture(src);
      tex.needsUpdate = true;
    }
    if (tex) {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.generateMipmaps = false;
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
    }
    entry.texTex = tex;
    entry.srcKey = src;
    entry.material.uniforms.uTex.value = tex;
    if (tex && tex.isVideoTexture) this.viewer?.trackVideoTexture?.(tex);
  }

  _updateMask(entry, p) {
    const mask = p.mask || null;
    entry.material.uniforms.uMaskInvert.value = p.maskInvert ? 1 : 0;

    if (entry.maskKey !== mask) {
      if (entry.maskTex) { entry.maskTex.dispose(); entry.maskTex = null; }
      if (mask instanceof HTMLImageElement) {
        const t = new THREE.Texture(mask);
        t.colorSpace = THREE.NoColorSpace;
        t.generateMipmaps = false;
        t.minFilter = THREE.LinearFilter;
        t.magFilter = THREE.LinearFilter;
        t.needsUpdate = true;
        entry.maskTex = t;
      }
      entry.maskKey = mask;
      entry.material.uniforms.uMask.value = entry.maskTex;
    }
    entry.material.uniforms.uHasMask.value = entry.maskTex ? 1 : 0;
  }

  dispose() {
    this.editor.removeEventListener('projection-changed', this._onChanged);
    this.editor.removeEventListener('group-changed',      this._onChanged);
    this.editor.removeEventListener('mapled-changed',     this._onChanged);
    this.editor.removeEventListener('overlay-3d-toggled', this._onOverlayToggled);
    this.ledManager.removeEventListener('change',         this._onChanged);
    this.viewer?.removeEventListener?.('model-loaded',    this._onModelLoaded);

    for (const e of this._entries.values()) {
      if (e.container.parent) e.container.parent.remove(e.container);
      e.material?.dispose?.();
      if (e.texTex) { this.viewer?.untrackVideoTexture?.(e.texTex); e.texTex.dispose(); }
      e.maskTex?.dispose?.();
    }
    this._entries.clear();
    this.scene.remove(this.group);
  }
}
