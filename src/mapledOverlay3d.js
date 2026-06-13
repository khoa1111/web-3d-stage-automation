// 3D mapled overlay — GPU-shaded masking.
//
// Per LED group, build ONE textured plane in 3D containing the FULL mapled
// image (or video). A custom ShaderMaterial multiplies the source alpha by a
// pre-baked mask texture so only pixels inside the LED rectangles from 2D
// mapping show up; everything between panels is fully transparent.
//
// The big win over the previous CPU path:
//   * Source: THREE.VideoTexture (hardware decode + GPU upload) for video,
//     THREE.CanvasTexture/Texture for image. No per-frame CPU drawImage.
//   * Mask: a single low-res canvas texture, redrawn only when the LED
//     layout / mapled position changes. Sampled by the fragment shader on
//     every fragment — practically free.
//   * No per-group rAF: VideoTexture handles "needsUpdate" automatically when
//     the renderer touches it.
//
// Subscriptions:
//   - editor 'mapled-changed'        → mask redraw + placement refresh
//   - editor 'group-changed'         → mask redraw + placement refresh
//   - editor 'overlay-3d-toggled'    → enable / disable globally
//   - editor 'group-overlay-toggled' → per-group visibility
//   - ledManager 'change'            → mask redraw + placement refresh

import * as THREE from 'three';

// Resolution of the mask canvas. Lower = smaller texture upload, less RAM,
// negligible visible difference because the mask is binary (1 = visible,
// 0 = transparent) and the rects are large relative to the canvas. We don't
// follow the source image resolution — that just wastes memory. 512² halves
// the per-group upload/RAM vs 1024² with no visible difference on these rects.
const MASK_W = 512;
const MASK_H = 512;

const VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAG = /* glsl */ `
  precision mediump float;
  uniform sampler2D uSrc;
  uniform sampler2D uMask;
  uniform vec2 uFlip;          // 0 = normal, 1 = flipped (per axis)
  uniform float uRot;          // mapled rotation (radians)
  varying vec2 vUv;
  void main() {
    // The mask is baked in fixed image-space (LED positions), so it is sampled
    // at the raw UV. The image transforms beneath the LEDs, so the SOURCE is
    // sampled at the inverse transform T^-1 = flip ∘ rotate(-uRot) about centre.
    float a = texture2D(uMask, vUv).a;
    if (a < 0.01) discard;
    vec2 p = vUv - 0.5;
    float c = cos(-uRot), s = sin(-uRot);
    p = vec2(c * p.x - s * p.y, s * p.x + c * p.y);
    p += 0.5;
    p.x = mix(p.x, 1.0 - p.x, uFlip.x);
    p.y = mix(p.y, 1.0 - p.y, uFlip.y);
    vec4 col = texture2D(uSrc, p);
    gl_FragColor = vec4(col.rgb, col.a * a);
  }
`;

export class MapledOverlay3D {
  constructor(scene, ledManager, editor, viewer = null) {
    this.scene = scene;
    this.ledManager = ledManager;
    this.editor = editor;
    this.viewer = viewer;

    this.group = new THREE.Group();
    this.group.name = 'MapledOverlay3D';
    this.scene.add(this.group);

    /** @type {Map<string, {mesh:THREE.Mesh, material:THREE.ShaderMaterial, srcTex:THREE.Texture|null, maskCanvas:HTMLCanvasElement, maskCtx:CanvasRenderingContext2D, maskTex:THREE.CanvasTexture, srcKey:any}>} */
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

    if (!this._enabled) {
      for (const e of this._entries.values()) e.mesh.visible = false;
      this._afterVisibilityUpdate();
      return;
    }

    const buckets = new Map();
    for (const led of this.ledManager.list()) {
      if (!led._mesh) continue;
      const g = led.group || '';
      if (!buckets.has(g)) buckets.set(g, []);
      buckets.get(g).push(led);
    }

    const activeGroups = new Set();

    for (const [groupName, leds] of buckets) {
      const cur = this.editor._groups?.get(groupName);
      if (!cur || !cur.image || cur.overlayHidden) continue;

      const sz = this._mapledSize(cur.image);
      if (!sz.w || !sz.h) continue;

      const placement = this._computeGroupPlacement(leds, cur, sz);
      if (!placement) continue;

      const entry = this._ensureEntry(groupName);
      this._updateSourceTexture(entry, cur.image);
      this._redrawMask(entry, cur, sz, leds);
      this._applyFlip(entry, cur);

      const m = entry.mesh;
      m.visible = true;
      // A single LED that isn't split into modules may be a curved / freeform
      // object — wrap the image onto its actual surface instead of a flat plane.
      if (leds.length === 1 && leds[0]._mesh) {
        this._applyConformingGeometry(entry, leds[0]._mesh, placement, cur);
        m.position.set(0, 0, 0);
        m.quaternion.identity();
        m.scale.set(1, 1, 1);
      } else {
        this._applyPlaneGeometry(entry);
        m.scale.set(placement.width, placement.height, 1);
        m.position.copy(placement.position);
        m.quaternion.copy(placement.quaternion);
      }

      // Hide LED meshes covered by this overlay.
      for (const led of leds) {
        if (led._mesh && led._mesh.visible) {
          led._mesh.visible = false;
          this._hiddenMeshes.add(led._mesh);
        }
      }
      activeGroups.add(groupName);
    }

    for (const [name, entry] of this._entries) {
      if (!activeGroups.has(name)) entry.mesh.visible = false;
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

  // ---------- Per-group resources ----------

  _ensureEntry(groupName) {
    let entry = this._entries.get(groupName);
    if (entry) return entry;

    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = MASK_W;
    maskCanvas.height = MASK_H;
    const maskCtx = maskCanvas.getContext('2d');

    const maskTex = new THREE.CanvasTexture(maskCanvas);
    maskTex.minFilter = THREE.LinearFilter;
    maskTex.magFilter = THREE.LinearFilter;
    maskTex.generateMipmaps = false;
    maskTex.colorSpace = THREE.NoColorSpace;

    const material = new THREE.ShaderMaterial({
      uniforms: {
        uSrc:  { value: null },
        uMask: { value: maskTex },
        uFlip: { value: new THREE.Vector2(0, 0) },
        uRot:  { value: 0 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
    mesh.name = `MapledOverlay_${groupName || 'ungrouped'}`;
    mesh.renderOrder = 1000;
    this.group.add(mesh);

    entry = { mesh, material, srcTex: null, maskCanvas, maskCtx, maskTex, srcKey: null, geomKind: 'plane' };
    this._entries.set(groupName, entry);
    return entry;
  }

  // Restore the shared flat plane geometry (multi-module groups). A flat plane
  // has no self-occlusion, so it keeps depthWrite off and always draws on top.
  _applyPlaneGeometry(entry) {
    if (entry.material.depthWrite) {
      entry.material.depthWrite = false;
      entry.material.needsUpdate = true;
    }
    if (entry.geomKind === 'plane') return;
    entry.mesh.geometry?.dispose?.();
    // The disposed geometry may be the cached conform geometry — drop the cache
    // so a later switch back to conform rebuilds it instead of reusing a freed
    // buffer.
    entry._conformCache = null;
    entry.mesh.geometry = new THREE.PlaneGeometry(1, 1);
    entry.geomKind = 'plane';
  }

  // Wrap the image onto the LED mesh's real surface: clone the geometry into
  // world space and bake planar UVs that match how the flat plane would have
  // mapped the image (so orientation is identical, just conformed to shape).
  //
  // When the group opts into "use model UVW" (cur.useModelUVW) AND the imported
  // mesh actually carries a UV channel, keep those original coordinates instead
  // of the planar projection — the texture then follows the model's own unwrap.
  _applyConformingGeometry(entry, srcMesh, placement, cur = null) {
    // The world-space cloned geometry only depends on the source mesh (LEDs
    // don't move in this app), so cache it and reuse across refreshes instead of
    // re-cloning + re-uploading on every mapled drag/scale tween — the dominant
    // cost for high-poly freeform LEDs. Only the planar UVs (which follow the
    // mapled placement) are recomputed; model-UV mode is fully static.
    let cache = entry._conformCache;
    if (!cache || cache.meshUuid !== srcMesh.uuid || !cache.geo) {
      srcMesh.updateWorldMatrix(true, false);
      const geo = srcMesh.geometry.clone();
      geo.applyMatrix4(srcMesh.matrixWorld); // → world space
      // Nudge toward the front a hair so it doesn't z-fight neighbouring faces.
      // (Along the normal, so it doesn't affect the planar UV projection below.)
      const { worldN } = placement;
      geo.translate(worldN.x * 0.002, worldN.y * 0.002, worldN.z * 0.002);
      const modelUV = geo.getAttribute('uv');
      cache = {
        meshUuid: srcMesh.uuid,
        geo,
        modelUV: modelUV ? modelUV.array.slice() : null, // model's own UVs (static)
        uvMode: null,
      };
      entry._conformCache = cache;
      if (entry.mesh.geometry !== geo) { entry.mesh.geometry?.dispose?.(); entry.mesh.geometry = geo; }
    } else if (entry.mesh.geometry !== cache.geo) {
      entry.mesh.geometry?.dispose?.();
      entry.mesh.geometry = cache.geo;
    }

    const geo = cache.geo;
    const wantModel = !!cur?.useModelUVW && !!cache.modelUV;

    if (wantModel) {
      // Model's own UV unwrap — independent of the mapled placement, set once.
      if (cache.uvMode !== 'model') {
        geo.setAttribute('uv', new THREE.BufferAttribute(cache.modelUV.slice(), 2));
        cache.uvMode = 'model';
      }
    } else {
      // Planar projection follows the mapled placement → recompute the UV
      // attribute only (positions/index stay cached on the GPU).
      const pos = geo.attributes.position;
      const { worldU, worldV, position: planePos, width, height } = placement;
      let uvAttr = geo.getAttribute('uv');
      if (!uvAttr || uvAttr.count !== pos.count) {
        uvAttr = new THREE.BufferAttribute(new Float32Array(pos.count * 2), 2);
        geo.setAttribute('uv', uvAttr);
      }
      const uv = uvAttr.array;
      const tmp = new THREE.Vector3();
      for (let i = 0; i < pos.count; i++) {
        tmp.fromBufferAttribute(pos, i).sub(planePos);
        uv[i * 2]     = tmp.dot(worldU) / width + 0.5;
        uv[i * 2 + 1] = tmp.dot(worldV) / height + 0.5;
      }
      uvAttr.needsUpdate = true;
      cache.uvMode = 'planar';
    }

    entry.geomKind = 'conform';
    entry.conformUV = wantModel ? 'model' : 'planar';

    // A single freeform/curved object can wrap around so that its far-side
    // polygons sit behind the near ones. With depthWrite off they bleed through
    // the front. Enable depth writing for conforming geometry so the nearest
    // surface occludes the back faces (masked-out fragments discard, so they
    // never write depth). Kept DoubleSide to tolerate inverted normals.
    if (!entry.material.depthWrite) {
      entry.material.depthWrite = true;
      entry.material.needsUpdate = true;
    }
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
    entry.material.uniforms.uSrc.value = tex;
    if (tex && tex.isVideoTexture) this.viewer?.trackVideoTexture?.(tex);
  }

  // Bake the LED rect union into the mask canvas. This runs once per refresh
  // (group/LED/mapled change), NOT per frame.
  _redrawMask(entry, cur, sz, leds) {
    const ctx = entry.maskCtx;
    ctx.clearRect(0, 0, MASK_W, MASK_H);
    ctx.fillStyle = '#fff';

    const sx = MASK_W / sz.w;
    const sy = MASK_H / sz.h;

    let any = false;
    for (const led of leds) {
      if (!led.map2d || led.map2d.w <= 0 || led.map2d.h <= 0) continue;
      // Canvas coordinates → image pixel coordinates → mask texel coordinates.
      const ix = (led.map2d.x - cur.x) / cur.scale;
      const iy = (led.map2d.y - cur.y) / cur.scale;
      const iw =  led.map2d.w        / cur.scale;
      const ih =  led.map2d.h        / cur.scale;
      ctx.fillRect(ix * sx, iy * sy, iw * sx, ih * sy);
      any = true;
    }
    entry.maskTex.needsUpdate = true;
    entry.mesh.visible = any;  // nothing to mask through → just hide the plane
  }

  _restoreLedVisibility() {
    for (const mesh of this._hiddenMeshes) mesh.visible = true;
    this._hiddenMeshes.clear();
  }

  // Mirror the overlay horizontally / vertically. The custom shader samples
  // both the source and the mask at the same (flipped) UV, so the composited
  // result stays aligned. Done via a uniform because the shader doesn't apply
  // the per-texture transform matrix.
  _applyFlip(entry, cur) {
    entry.material.uniforms.uFlip.value.set(cur.flipH ? 1 : 0, cur.flipV ? 1 : 0);
    entry.material.uniforms.uRot.value = cur.rotation || 0;
  }

  // ---------- Placement (unchanged math) ----------

  _computeGroupPlacement(leds, cur, sz) {
    const refLed = leds.find(l => l._mesh && l.map2d.w > 0 && l.map2d.h > 0);
    if (!refLed) return null;
    const refMesh = refLed._mesh;
    refMesh.updateWorldMatrix(true, false);

    if (!refMesh.geometry?.boundingBox) refMesh.geometry?.computeBoundingBox?.();
    const lbox = refMesh.geometry?.boundingBox;
    if (!lbox) return null;
    const lsize  = lbox.getSize(new THREE.Vector3());
    const lcenter = lbox.getCenter(new THREE.Vector3());

    const wq = new THREE.Quaternion();
    const wp = new THREE.Vector3();
    const ws = new THREE.Vector3();
    refMesh.matrixWorld.decompose(wp, wq, ws);

    const axes = [
      { ax: 'x', val: lsize.x, vec: new THREE.Vector3(1, 0, 0) },
      { ax: 'y', val: lsize.y, vec: new THREE.Vector3(0, 1, 0) },
      { ax: 'z', val: lsize.z, vec: new THREE.Vector3(0, 0, 1) },
    ].sort((a, b) => a.val - b.val);
    const thin = axes[0];
    const inPlane = [axes[1], axes[2]].map(a => ({
      ...a,
      worldY: Math.abs(a.vec.clone().applyQuaternion(wq).y),
    }));
    inPlane.sort((a, b) => b.worldY - a.worldY);
    const tall = inPlane[0];
    const wide = inPlane[1];

    const wsArr = [ws.x, ws.y, ws.z];
    const idx = (a) => a === 'x' ? 0 : (a === 'y' ? 1 : 2);
    const ledFaceW_world = wide.val * Math.abs(wsArr[idx(wide.ax)]);
    const ledFaceH_world = tall.val * Math.abs(wsArr[idx(tall.ax)]);

    const cw = refLed.map2d.w;
    const ch = refLed.map2d.h;
    if (cw <= 0 || ch <= 0) return null;

    const wppX = ledFaceW_world / cw;
    const wppY = ledFaceH_world / ch;

    const worldU = wide.vec.clone().applyQuaternion(wq).normalize();
    const worldV = tall.vec.clone().applyQuaternion(wq).normalize();
    const worldN = thin.vec.clone().applyQuaternion(wq).normalize();

    const refWorldCenter = lcenter.clone().applyMatrix4(refMesh.matrixWorld);

    const mapledCxC = cur.x + sz.w * cur.scale / 2;
    const mapledCyC = cur.y + sz.h * cur.scale / 2;
    const refCxC    = refLed.map2d.x + cw / 2;
    const refCyC    = refLed.map2d.y + ch / 2;

    const dxC = mapledCxC - refCxC;
    const dyC = mapledCyC - refCyC;

    const offset = worldU.clone().multiplyScalar(dxC * wppX)
      .add(worldV.clone().multiplyScalar(-dyC * wppY));

    const planePos = refWorldCenter.clone().add(offset);
    planePos.add(worldN.clone().multiplyScalar(0.002));

    const m = new THREE.Matrix4().makeBasis(worldU, worldV, worldN);
    const planeQuat = new THREE.Quaternion().setFromRotationMatrix(m);

    return {
      width:     sz.w * cur.scale * wppX,
      height:    sz.h * cur.scale * wppY,
      position:  planePos,
      quaternion: planeQuat,
      worldU, worldV, worldN,
    };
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
    for (const e of this._entries.values()) {
      if (e.mesh.parent) e.mesh.parent.remove(e.mesh);
      e.mesh.geometry?.dispose?.();
      e.material?.dispose?.();
      if (e.srcTex) {
        this.viewer?.untrackVideoTexture?.(e.srcTex);
        e.srcTex.dispose();
      }
      e.maskTex?.dispose?.();
    }
    this._entries.clear();
    this.scene.remove(this.group);
  }
}
