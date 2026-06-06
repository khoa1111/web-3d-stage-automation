// 3D projection-mapping overlay — orthographic (parallel) texture projection.
//
// The "Projection" layer casts a single image/video ORTHOGRAPHICALLY onto the
// whole imported 3D model, like a parallel-ray video projector. It is decoupled
// from LED groups (one layer per scene) and is driven by the SAME 2D placement
// the user dials in over the model wireframe guide in the 2D editor:
//
//   * main.js computes a world→canvas "guide" transform for the chosen axis:
//       canvasX = dot(P,U)*ppm + ox ,  canvasY = -dot(P,V)*ppm + oy
//     and feeds the projected model wireframe to the 2D editor.
//   * The user positions/scales the projection FRAME (place: x,y,scale,rotation,
//     flip) over that wireframe. The texture fills the frame; the mask carves
//     its alpha within the same frame.
//   * Here, every model fragment maps world position → canvas coords → frame UV,
//     so the 3D result matches the 2D placement exactly.

import * as THREE from 'three';

const VERT = /* glsl */ `
  uniform vec3 uU;
  uniform vec3 uV;
  uniform float uPpm;
  uniform vec2 uO;
  uniform vec2 uCenter;   // frame centre in canvas coords
  uniform vec2 uHalf;     // half frame size (canvas px)
  uniform float uRot;     // frame rotation (radians)
  uniform vec2 uFlip;     // 0/1 per axis
  varying vec2 vUv;
  void main() {
    vec3 wp = (modelMatrix * vec4(position, 1.0)).xyz;
    vec2 c = vec2(dot(wp, uU) * uPpm + uO.x, -dot(wp, uV) * uPpm + uO.y);
    vec2 d = c - uCenter;
    float cs = cos(-uRot), sn = sin(-uRot);
    vec2 r = vec2(cs * d.x - sn * d.y, sn * d.x + cs * d.y);
    vec2 uv = r / (2.0 * uHalf) + 0.5;
    uv.x = mix(uv.x, 1.0 - uv.x, uFlip.x);
    uv.y = mix(uv.y, 1.0 - uv.y, uFlip.y);
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAG = /* glsl */ `
  precision mediump float;
  uniform sampler2D uTex;
  uniform sampler2D uMask;
  uniform float uHasMask;
  uniform float uMaskInvert;
  uniform float uOpacity;
  varying vec2 vUv;
  void main() {
    // Outside the projection frame → no light hits the surface.
    if (vUv.x < 0.0 || vUv.x > 1.0 || vUv.y < 0.0 || vUv.y > 1.0) discard;
    float m = 1.0;
    if (uHasMask > 0.5) {
      m = texture2D(uMask, vUv).a;
      // Default sense: alpha 0 = visible, alpha 1 = hidden. Invert flips it.
      if (uMaskInvert < 0.5) m = 1.0 - m;
    }
    if (m < 0.01) discard;
    vec4 col = texture2D(uTex, vUv);
    gl_FragColor = vec4(col.rgb, col.a * m * uOpacity);
  }
`;

export class ProjectionOverlay3D {
  constructor(scene, ledManager, editor, viewer) {
    this.scene = scene;
    this.ledManager = ledManager;
    this.editor = editor;
    this.viewer = viewer;

    this._enabled = editor.getOverlay3dEnabled?.() ?? true;

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uTex:        { value: null },
        uMask:       { value: null },
        uHasMask:    { value: 0 },
        uMaskInvert: { value: 0 },
        uOpacity:    { value: 1 },
        uU:          { value: new THREE.Vector3(1, 0, 0) },
        uV:          { value: new THREE.Vector3(0, 1, 0) },
        uPpm:        { value: 100 },
        uO:          { value: new THREE.Vector2(0, 0) },
        uCenter:     { value: new THREE.Vector2(0, 0) },
        uHalf:       { value: new THREE.Vector2(1, 1) },
        uRot:        { value: 0 },
        uFlip:       { value: new THREE.Vector2(0, 0) },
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

    this.container = new THREE.Group();
    this.container.name = 'ProjectionOverlay3D';
    this.container.renderOrder = 1001;
    this.scene.add(this.container);

    this._texTex = null;
    this._maskTex = null;
    this._srcKey = null;
    this._maskKey = null;
    this._modelRef = null;

    this._onChanged        = () => this.refresh();
    this._onOverlayToggled = (e) => { this._enabled = !!e.detail; this.refresh(); };
    this._onModelLoaded    = () => { this._modelRef = null; this.refresh(); };

    editor.addEventListener('projection-changed', this._onChanged);
    editor.addEventListener('overlay-3d-toggled', this._onOverlayToggled);
    ledManager.addEventListener('change',         this._onChanged);
    viewer?.addEventListener?.('model-loaded',    this._onModelLoaded);
  }

  setVisible(on) { this._enabled = !!on; this.refresh(); }

  refresh() {
    const model = this.viewer?.modelRoot;
    const p = this.editor.getProjection?.();
    const place = p?.place;
    const guide = p?._guide;
    const tex = place?.image;
    const show = this._enabled && !!model && !!p?.enabled && !!tex && !!guide;

    if (!show) {
      this.container.visible = false;
      this.viewer?.requestRender?.();
      return;
    }

    this._rebuildMeshes(model);
    this._updateTexture(tex);
    this._updateMask(p);
    this._applyPlacement(guide, place, tex);
    this.container.visible = true;

    this.viewer?.requestRender?.();
  }

  // Push the world→canvas guide + 2D frame placement into the shader uniforms.
  _applyPlacement(guide, place, tex) {
    const u = this.material.uniforms;
    u.uU.value.set(guide.U[0], guide.U[1], guide.U[2]);
    u.uV.value.set(guide.V[0], guide.V[1], guide.V[2]);
    u.uPpm.value = guide.ppm;
    u.uO.value.set(guide.ox, guide.oy);

    const nat = this._naturalSize(tex);
    const w = nat.w * place.scale;
    const h = nat.h * place.scale;
    u.uCenter.value.set(place.x + w / 2, place.y + h / 2);
    u.uHalf.value.set(Math.max(w / 2, 1e-3), Math.max(h / 2, 1e-3));
    u.uRot.value = place.rotation || 0;
    u.uFlip.value.set(place.flipH ? 1 : 0, place.flipV ? 1 : 0);
    u.uOpacity.value = place.opacity == null ? 1 : place.opacity;
  }

  _naturalSize(src) {
    if (src instanceof HTMLVideoElement) return { w: src.videoWidth || 1, h: src.videoHeight || 1 };
    return { w: src.naturalWidth || src.width || 1, h: src.naturalHeight || src.height || 1 };
  }

  // Mirror the model's meshes (shared geometry, baked world matrix) so the
  // projection material can shade them. Rebuilt only when the model changes.
  _rebuildMeshes(model) {
    if (this._modelRef === model && this.container.children.length) return;

    for (const child of [...this.container.children]) this.container.remove(child);

    model.updateWorldMatrix(true, true);
    model.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      const m = new THREE.Mesh(o.geometry, this.material);
      m.matrixAutoUpdate = false;
      m.matrix.copy(o.matrixWorld);
      m.renderOrder = 1001;
      m.frustumCulled = false;
      this.container.add(m);
    });
    this._modelRef = model;
  }

  _updateTexture(src) {
    if (this._srcKey === src && this._texTex) return;

    if (this._texTex) {
      this.viewer?.untrackVideoTexture?.(this._texTex);
      this._texTex.dispose();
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
      // Frame UV has its origin at the top-left (matching the 2D canvas), so the
      // texture must NOT be flipped — keep image row 0 at uv.y = 0.
      tex.flipY = false;
    }
    this._texTex = tex;
    this._srcKey = src;
    this.material.uniforms.uTex.value = tex;
    if (tex && tex.isVideoTexture) this.viewer?.trackVideoTexture?.(tex);
  }

  _updateMask(p) {
    const mask = p.mask || null;
    this.material.uniforms.uMaskInvert.value = p.maskInvert ? 1 : 0;

    if (this._maskKey !== mask) {
      if (this._maskTex) { this._maskTex.dispose(); this._maskTex = null; }
      if (mask instanceof HTMLImageElement) {
        const t = new THREE.Texture(mask);
        t.colorSpace = THREE.NoColorSpace;
        t.generateMipmaps = false;
        t.minFilter = THREE.LinearFilter;
        t.magFilter = THREE.LinearFilter;
        t.flipY = false;
        t.needsUpdate = true;
        this._maskTex = t;
      }
      this._maskKey = mask;
      this.material.uniforms.uMask.value = this._maskTex;
    }
    this.material.uniforms.uHasMask.value = (this._maskTex && p.maskEnabled !== false) ? 1 : 0;
  }

  dispose() {
    this.editor.removeEventListener('projection-changed', this._onChanged);
    this.editor.removeEventListener('overlay-3d-toggled', this._onOverlayToggled);
    this.ledManager.removeEventListener('change',         this._onChanged);
    this.viewer?.removeEventListener?.('model-loaded',    this._onModelLoaded);

    if (this.container.parent) this.container.parent.remove(this.container);
    this.material?.dispose?.();
    if (this._texTex) { this.viewer?.untrackVideoTexture?.(this._texTex); this._texTex.dispose(); }
    this._maskTex?.dispose?.();
    this.scene.remove(this.container);
  }
}
