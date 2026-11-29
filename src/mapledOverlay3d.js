// Project each LED's 2D map rectangle onto its original model geometry.
import * as THREE from 'three';

const VERT = `
  uniform vec3 uHorizontal, uVertical;
  uniform vec2 uOrigin, uExtent, uCenter, uSize, uMapSize;
  uniform vec2 uPanelSign;
  uniform float uAngle;
  uniform bool uModelUV;
  uniform vec2 uUVOrigin, uUVExtent;
  varying vec2 vUv;
  void main() {
    vec2 local = uModelUV ? clamp((uv - uUVOrigin) / uUVExtent, 0.0, 1.0) : (vec2(dot(position,uHorizontal), dot(position,uVertical)) - uOrigin) / uExtent;
    vec2 delta = (vec2(local.x, 1.0-local.y) - 0.5) * uSize * uPanelSign;
    float c = cos(uAngle), s = sin(uAngle);
    vec2 point = uCenter + vec2(c*delta.x-s*delta.y, s*delta.x+c*delta.y);
    vUv = point / uMapSize;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAG = `
  uniform sampler2D uSrc;
  uniform bool uDecodeVideo;
  uniform vec2 uFlip, uMapSize;
  uniform float uRot;
  varying vec2 vUv;
  void main() {
    vec2 d = (vUv - 0.5) * uMapSize;
    float c = cos(uRot), s = sin(uRot);
    vec2 p = vec2(c*d.x+s*d.y, -s*d.x+c*d.y) / uMapSize + 0.5;
    p = mix(p, 1.0-p, uFlip);
    if (any(lessThan(p,vec2(0.0))) || any(greaterThan(p,vec2(1.0)))) discard;
    vec4 color = texture2D(uSrc, vec2(p.x,1.0-p.y));
    if (color.a < 0.01) discard;
    // Three.js uploads video as RGBA8, while sRGB still images are decoded
    // by the sampler. Convert video to the same linear working space.
    if (uDecodeVideo) {
      color.rgb = mix(
        pow((color.rgb + 0.055) / 1.055, vec3(2.4)),
        color.rgb / 12.92,
        vec3(lessThanEqual(color.rgb, vec3(0.04045)))
      );
    }
    gl_FragColor = color;
    #include <colorspace_fragment>
  }
`;

// SketchUp material UVs may repeat or use an offset outside one texture tile.
// A Mapled rectangle represents a single crop; those UVs need planar projection.
const cropUvCache = new WeakMap();
function getUVBounds(geometry) {
  const uv = geometry.getAttribute('uv');
  if (!uv?.count) return null;
  const version = uv.isInterleavedBufferAttribute ? uv.data.version : uv.version;
  const cached = cropUvCache.get(uv);
  if (cached && cached.version === version) return cached.bounds;
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (let i = 0; i < uv.count; i++) {
    const u = uv.getX(i), v = uv.getY(i);
    minU = Math.min(minU, u); maxU = Math.max(maxU, u);
    minV = Math.min(minV, v); maxV = Math.max(maxV, v);
  }
  const width = maxU - minU, height = maxV - minV;
  const bounds = Number.isFinite(width) && Number.isFinite(height) &&
    width > 0.0001 && height > 0.0001
    ? { minU, minV, width, height, fitsCrop: minU >= -0.0001 && minV >= -0.0001 && maxU <= 1.0001 && maxV <= 1.0001 }
    : null;
  cropUvCache.set(uv, { version, bounds });
  return bounds;
}

export class MapledOverlay3D {
  constructor(scene, ledManager, editor, viewer = null) {
    this.scene = scene;
    this.ledManager = ledManager;
    this.editor = editor;
    this.viewer = viewer;

    this.group = new THREE.Group();
    this.group.name = 'MapledOverlay3D';
    this.scene.add(this.group);

    this._panels = new Map();
    this._entries = new Map();
    this._hiddenMeshes = new Set();
    // Last frame's hidden-mesh set, to detect when shadow casters changed.
    this._prevHidden = new Set();

    this._enabled = editor.getOverlay3dEnabled?.() ?? true;

    this._onMapledChanged       = () => this.refresh();
    this._onGroupChanged        = () => this.refresh();
    this._onLedChanged          = () => this.refresh();
    this._onGroupOverlayToggled = () => this.refresh();
    this._onOverlayToggled      = (e) => { this._enabled = !!e.detail; this.refresh(); };

    editor.addEventListener('mapled-changed',        this._onMapledChanged);
    editor.addEventListener('group-changed',         this._onGroupChanged);
    editor.addEventListener('overlay-3d-toggled',    this._onOverlayToggled);
    editor.addEventListener('group-overlay-toggled', this._onGroupOverlayToggled);
    ledManager.addEventListener('change',            this._onLedChanged);
  }

  setVisible(on) { this._enabled = !!on; this.refresh(); }

  refresh() {
    this._restoreLedVisibility();

    const active = new Set();
    const groups = new Set();
    for (const led of this.ledManager.list()) {
      const src = led._mesh;
      const key = led.group || '';
      const map = this.editor._groups?.get(key);
      if (!this._enabled || !src?.visible || !map?.image || map.overlayHidden) continue;
      const { w, h } = this._mapledSize(map.image);
      if (!(w * map.scale > 0 && h * map.scale > 0 && led.map2d.w > 0 && led.map2d.h > 0)) continue;
      let entry = this._entries.get(key);
      if (!entry) this._entries.set(key, entry = {});
      this._updateSourceTexture(entry, map.image);
      this._placePanel(src, led.map2d, map, w, h, entry.srcTex, led.name);
      groups.add(key);
      active.add(src);
      src.visible = false;
      this._hiddenMeshes.add(src);
    }
    for (const [src, panel] of this._panels) {
      if (active.has(src)) continue;
      this.group.remove(panel);
      panel.material.dispose();
      this._panels.delete(src);
    }
    for (const [key, entry] of this._entries) {
      if (groups.has(key)) continue;
      this._updateSourceTexture(entry, null);
      this._entries.delete(key);
    }
    this._afterVisibilityUpdate();
  }

  // The overlay always needs a frame after refresh (it moves planes, swaps
  // textures, toggles visibility). Shadows, however, only need rebaking when the
  // set of hidden LED meshes — the shadow casters the overlay covers — actually
  // changes; overlay planes don't cast shadows, so repositioning them (a mapled
  // drag/scale) must NOT trigger the expensive shadow pass.
  _afterVisibilityUpdate() {
    let castersChanged = this._hiddenMeshes.size !== this._prevHidden.size;
    if (!castersChanged) {
      for (const m of this._hiddenMeshes) {
        if (!this._prevHidden.has(m)) { castersChanged = true; break; }
      }
    }
    this._prevHidden = new Set(this._hiddenMeshes);
    if (castersChanged) this.viewer?.invalidateShadows?.();
    else this.viewer?.requestRender?.();
  }

  _placePanel(src, rect, map, w, h, texture, name) {
    let panel = this._panels.get(src);
    if (!panel) {
      const material = new THREE.ShaderMaterial({
        uniforms: {
          uHorizontal: { value: new THREE.Vector3() }, uVertical: { value: new THREE.Vector3() },
          uOrigin: { value: new THREE.Vector2() }, uExtent: { value: new THREE.Vector2() },
          uUVOrigin: { value: new THREE.Vector2() }, uUVExtent: { value: new THREE.Vector2(1, 1) },
          uPanelSign: { value: new THREE.Vector2(1, 1) },
          uSize: { value: new THREE.Vector2() }, uCenter: { value: new THREE.Vector2() },
          uMapSize: { value: new THREE.Vector2() }, uFlip: { value: new THREE.Vector2() },
          uDecodeVideo: { value: false },
          uSrc: { value: null }, uAngle: { value: 0 }, uRot: { value: 0 }, uModelUV: { value: false },
        },
        vertexShader: VERT, fragmentShader: FRAG, side: THREE.DoubleSide,
        transparent: true, depthWrite: true, polygonOffset: true,
        polygonOffsetFactor: -1, polygonOffsetUnits: -1, toneMapped: false,
      });
      panel = new THREE.Mesh(src.geometry, material);
      panel.matrixAutoUpdate = false;
      panel.renderOrder = 1000;
      this.group.add(panel);
      this._panels.set(src, panel);
    }
    src.updateWorldMatrix(true, false);
    panel.matrix.copy(src.matrixWorld);
    panel.matrixWorldNeedsUpdate = true;
    const geo = src.geometry;
    if (!geo.boundingBox) geo.computeBoundingBox();
    const box = geo.boundingBox;
    const axes = ['x','y','z'].map((key, i) => {
      const world = new THREE.Vector3().setFromMatrixColumn(src.matrixWorld, i);
      const extent = box.max[key] - box.min[key];
      return { key, extent, size: extent * world.length(), up: world.normalize().y };
    }).sort((a,b) => b.size - a.size);
    const [horizontal, vertical] = Math.abs(axes[0].up) > Math.abs(axes[1].up)
      ? [axes[1], axes[0]] : axes;
    const u = panel.material.uniforms;
    u.uHorizontal.value.set(0,0,0)[horizontal.key] = 1;
    const sign = vertical.up < 0 ? -1 : 1;
    u.uVertical.value.set(0,0,0)[vertical.key] = sign;
    u.uOrigin.value.set(box.min[horizontal.key], sign > 0 ? box.min[vertical.key] : -box.max[vertical.key]);
    u.uExtent.value.set(Math.max(horizontal.extent, 1e-9), Math.max(vertical.extent, 1e-9));
    const bounds = map.useModelUVW ? getUVBounds(geo) : null;
    // The tilted cube faces need their authored UV axes. Fit their UV island
    // to the Mapled crop instead of projecting along the model's local axes.
    const fitBoxUV = /(?:^|[^a-z0-9])box[tlr](?:$|[^a-z0-9])/i.test(name || '');
    u.uModelUV.value = !!bounds && (fitBoxUV || bounds.fitsCrop);
    if (bounds && fitBoxUV) {
      u.uUVOrigin.value.set(bounds.minU, bounds.minV);
      u.uUVExtent.value.set(bounds.width, bounds.height);
    } else {
      u.uUVOrigin.value.set(0, 0);
      u.uUVExtent.value.set(1, 1);
    }
    u.uCenter.value.set(rect.x + rect.w/2 - map.x, rect.y + rect.h/2 - map.y);
    u.uSize.value.set(rect.w, rect.h);
    u.uPanelSign.value.set(rect.flipH ? -1 : 1, rect.flipV ? -1 : 1);
    u.uMapSize.value.set(w * map.scale, h * map.scale);
    u.uAngle.value = rect.rotation || 0;
    u.uRot.value = map.rotation || 0;
    u.uFlip.value.set(+!!map.flipH, +!!map.flipV);
    u.uSrc.value = texture;
    u.uDecodeVideo.value = !!texture?.isVideoTexture;
  }

  _updateSourceTexture(entry, src) {
    if (entry.srcKey === src && entry.srcTex) {
      return;
    }

    if (entry.srcTex) {
      this.viewer?.untrackVideoTexture?.(entry.srcTex);
      entry.srcTex.dispose();
    }
    if (entry.srcWake) {
      const v = entry.srcKey;
      if (v instanceof HTMLVideoElement) {
        v.removeEventListener('play',  entry.srcWake);
        v.removeEventListener('seeked', entry.srcWake);
      }
      entry.srcWake = null;
    }

    let tex = null;
    if (src instanceof HTMLVideoElement) {
      tex = new THREE.VideoTexture(src);
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.format = THREE.RGBAFormat;
      // Wake the render loop on play/seek so the first frame doesn't stall.
      const wake = () => this.viewer?.requestRender?.();
      src.addEventListener('play',   wake);
      src.addEventListener('seeked', wake);
      entry.srcWake = wake;
    } else if (src instanceof HTMLImageElement) {
      tex = new THREE.Texture(src);
      tex.needsUpdate = true;
    }
    if (tex) {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.generateMipmaps = false;
      tex.minFilter = THREE.LinearFilter;
    }
    entry.srcTex = tex;
    entry.srcKey = src;
    if (tex && tex.isVideoTexture) this.viewer?.trackVideoTexture?.(tex);
  }

  _restoreLedVisibility() {
    for (const mesh of this._hiddenMeshes) mesh.visible = true;
    this._hiddenMeshes.clear();
  }

  _mapledSize(src) {
    if (!src) return { w: 0, h: 0 };
    if (src instanceof HTMLVideoElement) return { w: src.videoWidth || 1, h: src.videoHeight || 1 };
    return { w: src.naturalWidth || src.width || 1, h: src.naturalHeight || src.height || 1 };
  }

  dispose() {
    this.editor.removeEventListener('mapled-changed',        this._onMapledChanged);
    this.editor.removeEventListener('group-changed',         this._onGroupChanged);
    this.editor.removeEventListener('overlay-3d-toggled',    this._onOverlayToggled);
    this.editor.removeEventListener('group-overlay-toggled', this._onGroupOverlayToggled);
    this.ledManager.removeEventListener('change',            this._onLedChanged);

    this._restoreLedVisibility();
    for (const panel of this._panels.values()) panel.material.dispose();
    this._panels.clear();
    for (const entry of this._entries.values()) this._updateSourceTexture(entry, null);
    this._entries.clear();
    this.scene.remove(this.group);
  }
}
