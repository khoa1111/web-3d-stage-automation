// Central state for all LED panels detected/marked from the 3D model.
//
// Each LED record contains both 3D-space metadata (size from the bounding box,
// world position/rotation) and 2D-mapping metadata (xy on the canvas, scale,
// rotation, pixel resolution, pixel pitch). The 2D fields are derived once
// when the LED is first added; the user can then freely tweak them in the
// 2D editor.

import * as THREE from 'three';
import { uid, ledColor, hslToHex } from './utils.js';
import { unwrapModules } from './unwrap.js';

const _bbox = new THREE.Box3();
const _size = new THREE.Vector3();
const _center = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3();

const DEFAULT_PIXEL_PITCH = 3.9; // mm – common indoor pitch.

export class LedManager extends EventTarget {
  constructor() {
    super();
    /** @type {Map<string, LedRecord>} keyed by uuid */
    this.leds = new Map();
    /** Index meshUuid -> LedRecord for O(1) has()/findByMesh() (hot paths). */
    this._byMesh = new Map();
    /** @type {Set<string>} */
    this.selection = new Set();
    /** @type {THREE.Object3D|null} */
    this._modelRoot = null;
    /** Layout origin for new LEDs in 2D canvas (px). */
    this._next2dCursor = { x: 60, y: 60, rowHeight: 0 };
    this.pixelPitch = DEFAULT_PIXEL_PITCH;
    /** Guard used by main.js patches to suppress per-mesh undo inside batch operations. */
    this._inBatchAdd = false;
    /** Suppress 'change' / 'selection' emits inside a batch; flushed on endBatch. */
    this._batchDepth = 0;
    this._pendingEmits = new Set();
  }

  // Run `fn` while suppressing 'change' / 'selection' emits — they fire once
  // at the end. This is the difference between O(N) and O(N²) for auto-detect:
  // every `add()` would otherwise trigger UI rebuild + 3D-overlay refresh +
  // 2D editor render.
  batch(fn) {
    this.beginBatch();
    try { return fn(); }
    finally { this.endBatch(); }
  }
  beginBatch() { this._batchDepth++; }
  endBatch() {
    if (--this._batchDepth > 0) return;
    if (this._batchDepth < 0) this._batchDepth = 0;
    const types = [...this._pendingEmits];
    this._pendingEmits.clear();
    for (const t of types) this.dispatchEvent(new CustomEvent(t));
  }

  setModelRoot(root) {
    this._modelRoot = root;
    this.clear();
  }

  clear() {
    for (const led of this.leds.values()) led.restoreOriginalMaterial?.();
    this.leds.clear();
    this._byMesh.clear();
    this.selection.clear();
    this._next2dCursor = { x: 60, y: 60, rowHeight: 0 };
    this._emit('change');
    this._emit('selection');
  }

  list() { return [...this.leds.values()]; }
  get(id) { return this.leds.get(id); }
  has(meshUuid) { return this._byMesh.has(meshUuid); }
  findByMesh(uuid) { return this._byMesh.get(uuid) || null; }

  add(mesh) {
    if (!mesh || !mesh.isMesh) return null;
    if (this.has(mesh.uuid)) return this.findByMesh(mesh.uuid);

    // Compute world-aligned bounding box (for center + legacy size hints).
    mesh.updateWorldMatrix(true, false);
    _bbox.setFromObject(mesh);
    _bbox.getSize(_size);
    _bbox.getCenter(_center);
    mesh.matrixWorld.decompose(new THREE.Vector3(), _quat, _scale);
    const euler = new THREE.Euler().setFromQuaternion(_quat, 'YXZ');

    // True panel geometry from the mesh's LOCAL bounding box + world transform.
    // The world AABB above inflates rotated panels and picks the wrong face;
    // the local box gives the real face size and orientation regardless of how
    // the panel is tilted in 3D. We keep `realW/realH` and the face normal/up
    // vectors derived this way so auto-align can lay each panel flat upright.
    const panel = _panelGeometry(mesh, _quat, _scale);
    const realW = panel.realW;   // mm, larger face dimension
    const realH = panel.realH;   // mm, smaller face dimension

    const id = uid('led');
    const color = ledColor(id);
    const pitch = this.pixelPitch;

    const record = /** @type {LedRecord} */ ({
      id,
      meshUuid: mesh.uuid,
      name: mesh.name || `LED_${this.leds.size + 1}`,
      color,
      // Real-world dimensions (mm).
      realW: Math.round(realW),
      realH: Math.round(realH),
      // Pixel resolution derived from pitch (rounded to multiple of 64 → typical panel).
      pixelW: Math.max(64, Math.round((realW / pitch) / 32) * 32),
      pixelH: Math.max(64, Math.round((realH / pitch) / 32) * 32),
      pixelPitch: pitch,
      // 3D info. cx..cz = world AABB centre; rx..rz = mesh euler (YXZ);
      // sx..sz = world AABB size; nx..nz = panel face normal (unit, world);
      // ux..uz = panel "up" axis (unit, world) — used to keep panels upright.
      world: {
        cx: _center.x, cy: _center.y, cz: _center.z,
        rx: euler.x, ry: euler.y, rz: euler.z,
        sx: _size.x, sy: _size.y, sz: _size.z,
        nx: panel.nx, ny: panel.ny, nz: panel.nz,
        ux: panel.ux, uy: panel.uy, uz: panel.uz,
      },
      // 2D mapping (px on canvas).
      map2d: this._allocate2dSlot(realW, realH),
      // Visual flags.
      hidden: false,
      // Multi-LED-wall workflow.
      group: '',
      locked: false,
    });

    // Tint the original mesh so the user sees what's been marked.
    record._origMaterial = mesh.material;
    const ledMat = new THREE.MeshStandardMaterial({
      color: hslToHex(color),
      emissive: hslToHex(color),
      emissiveIntensity: 0.55,
      transparent: true,
      opacity: 0.92,
    });
    ledMat.name = `LED_Mark_${id}`;
    mesh.material = ledMat;
    record.restoreOriginalMaterial = () => {
      if (record._origMaterial) mesh.material = record._origMaterial;
    };
    record._mesh = mesh;

    this.leds.set(id, record);
    this._byMesh.set(mesh.uuid, record);
    this._emit('change');
    return record;
  }

  remove(id) {
    const led = this.leds.get(id);
    if (!led) return;
    // Drop the pairing from this LED's partner so it doesn't dangle.
    if (led.linkId) { const p = this.leds.get(led.linkId); this._clearLink(p); }
    led.restoreOriginalMaterial?.();
    this.leds.delete(id);
    if (led.meshUuid) this._byMesh.delete(led.meshUuid);
    this.selection.delete(id);
    this._emit('change');
    this._emit('selection');
  }

  toggleByMesh(mesh) {
    const existing = this.findByMesh(mesh.uuid);
    if (existing) {
      this.remove(existing.id);
      return null;
    }
    return this.add(mesh);
  }

  // ============ Group (hierarchy) support ============
  // Adds all descendant meshes inside a Group node as LEDs.
  addGroup(groupNode) {
    const added = [];
    this._inBatchAdd = true;
    this.beginBatch();
    try {
      groupNode.traverse((o) => {
        if (o.isMesh && !this.has(o.uuid)) {
          const r = this.add(o);
          if (r) added.push(r);
        }
      });
    } finally {
      this.endBatch();
      this._inBatchAdd = false;
    }
    return added;
  }

  hasGroup(groupNode) {
    let total = 0, marked = 0;
    groupNode.traverse((o) => {
      if (o.isMesh) { total++; if (this.has(o.uuid)) marked++; }
    });
    return total > 0 && marked === total;
  }

  partialGroup(groupNode) {
    let total = 0, marked = 0;
    groupNode.traverse((o) => {
      if (o.isMesh) { total++; if (this.has(o.uuid)) marked++; }
    });
    return marked > 0 && marked < total;
  }

  removeGroup(groupNode) {
    this._inBatchAdd = true;
    this.beginBatch();
    try {
      groupNode.traverse((o) => {
        if (o.isMesh) {
          const led = this.findByMesh(o.uuid);
          if (led) this.remove(led.id);
        }
      });
    } finally {
      this.endBatch();
      this._inBatchAdd = false;
    }
  }

  toggleGroup(groupNode) {
    if (this.hasGroup(groupNode)) this.removeGroup(groupNode);
    else this.addGroup(groupNode);
  }

  // Returns a predicate fn(mesh) => bool that matches meshes with the same
  // bounding box dimensions as already-marked LEDs (within tolFactor %).
  sizePredicate(tolFactor = 0.05) {
    const existing = this.list();
    if (!existing.length) return () => false;
    const refs = existing.map((l) => [l.world.sx, l.world.sy, l.world.sz]);
    return (mesh) => {
      _bbox.setFromObject(mesh);
      _bbox.getSize(_size);
      const [mx, my, mz] = [_size.x, _size.y, _size.z];
      return refs.some(([rx, ry, rz]) => {
        const ok = (m, r) => r > 0.001 ? Math.abs(m - r) / r < tolFactor : m < 0.001;
        return ok(mx, rx) && ok(my, ry) && ok(mz, rz);
      });
    };
  }

  setPixelPitch(pitch) {
    this.pixelPitch = pitch;
    for (const led of this.leds.values()) {
      led.pixelPitch = pitch;
      led.pixelW = Math.max(32, Math.round((led.realW / pitch) / 32) * 32);
      led.pixelH = Math.max(32, Math.round((led.realH / pitch) / 32) * 32);
    }
    this._emit('change');
  }

  // ============ Selection ============
  select(id, additive = false) {
    if (!additive) this.selection.clear();
    if (id) this.selection.add(id);
    this._emit('selection');
  }
  toggleSelection(id) {
    if (this.selection.has(id)) this.selection.delete(id);
    else this.selection.add(id);
    this._emit('selection');
  }
  clearSelection() {
    this.selection.clear();
    this._emit('selection');
  }
  isSelected(id) { return this.selection.has(id); }

  // ============ Updates ============
  update(id, patch) {
    const led = this.leds.get(id);
    if (!led) return;
    Object.assign(led, patch);
    if (patch.realW != null || patch.realH != null || patch.pixelPitch != null) {
      const p = led.pixelPitch || this.pixelPitch;
      led.pixelW = Math.max(8, Math.round(led.realW / p));
      led.pixelH = Math.max(8, Math.round(led.realH / p));
    }
    this._emit('change');
  }

  updateMap2d(id, patch) {
    const led = this.leds.get(id);
    if (!led) return;
    Object.assign(led.map2d, patch);
    this._emit('change');
  }

  rename(id, name) {
    const led = this.leds.get(id);
    if (!led) return;
    led.name = name;
    this._emit('change');
  }

  // ============ Groups & locking (multi-LED-wall workflow) ============
  // Assigns currently-selected LEDs to `name`. If `name` is omitted, picks
  // the next free auto-name (e.g. "LED 1", "LED 2"…).
  groupSelected(name) {
    const ids = [...this.selection];
    if (!ids.length) return null;
    const finalName = (name && name.trim()) || this._nextGroupName();
    for (const id of ids) {
      const led = this.leds.get(id);
      if (led) led.group = finalName;
    }
    this._emit('change');
    return { name: finalName, count: ids.length };
  }

  _nextGroupName() {
    const used = new Set(this.list().map(l => l.group).filter(Boolean));
    let n = 1;
    while (used.has(`LED ${n}`)) n++;
    return `LED ${n}`;
  }

  renameGroup(oldName, newName) {
    if (!newName || oldName === newName) return false;
    let touched = 0;
    for (const led of this.leds.values()) {
      if (led.group === oldName) { led.group = newName; touched++; }
    }
    if (touched) this._emit('change');
    return touched > 0;
  }

  // Returns a sorted list of distinct group names. The first slot is
  // reserved for the empty group ('') if any LEDs are still ungrouped.
  listGroups() {
    const set = new Set();
    let hasUngrouped = false;
    for (const led of this.leds.values()) {
      if (led.group) set.add(led.group);
      else hasUngrouped = true;
    }
    const arr = [...set].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return hasUngrouped ? ['', ...arr] : arr;
  }

  setLocked(id, on) {
    const led = this.leds.get(id);
    if (!led) return;
    led.locked = !!on;
    if (led.locked) this.selection.delete(id);
    this._emit('change');
    this._emit('selection');
  }

  setLockedAll(on) {
    let any = false;
    for (const led of this.leds.values()) {
      const next = !!on;
      if (led.locked !== next) { led.locked = next; any = true; }
    }
    if (any) {
      if (on) this.selection.clear();
      this._emit('change');
      this._emit('selection');
    }
  }

  // Lock / unlock every LED in a single group.
  setGroupLocked(name, on) {
    let any = false;
    for (const led of this.leds.values()) {
      if ((led.group || '') !== name) continue;
      const next = !!on;
      if (led.locked !== next) {
        led.locked = next;
        if (next) this.selection.delete(led.id);
        any = true;
      }
    }
    if (any) {
      this._emit('change');
      this._emit('selection');
    }
  }

  // True if every LED in the group is locked (and the group is non-empty).
  groupAllLocked(name) {
    let count = 0;
    for (const led of this.leds.values()) {
      if ((led.group || '') !== name) continue;
      if (!led.locked) return false;
      count++;
    }
    return count > 0;
  }

  // Move every LED out of the named group (group → '').
  ungroupGroup(name) {
    if (!name) return 0;
    let touched = 0;
    for (const led of this.leds.values()) {
      if ((led.group || '') === name) { led.group = ''; touched++; }
    }
    if (touched) this._emit('change');
    return touched;
  }

  // ============ Reference ↔ real panel pairing ============
  // A "reference" panel is a flat copy laid out for easy 2D mapping; its paired
  // "real" panel sits at the true stage pose. The real panel borrows the
  // reference's 2D mapping (map2d rect) + media so it paints correctly in 3D.

  // Link a reference LED to a real LED (1:1). Clears any prior links on either
  // end first, then copies the reference mapping onto the real panel.
  pairLeds(refId, realId) {
    const ref = this.leds.get(refId);
    const real = this.leds.get(realId);
    if (!ref || !real || ref.id === real.id) return false;
    this.batch(() => {
      this._clearLink(ref);
      this._clearLink(real);
      ref.role = 'reference'; ref.linkId = real.id;
      real.role = 'real';     real.linkId = ref.id;
      this._copyMapping(ref, real);
      this._emit('change');
    });
    return true;
  }

  // Remove the pairing on `id` (and its partner). Roles are cleared on both.
  unpairLed(id) {
    const led = this.leds.get(id);
    if (!led) return false;
    this.batch(() => {
      const partner = led.linkId ? this.leds.get(led.linkId) : null;
      this._clearLink(led);
      if (partner) this._clearLink(partner);
      this._emit('change');
    });
    return true;
  }

  _clearLink(led) {
    if (!led) return;
    led.role = undefined;
    led.linkId = undefined;
  }

  // The LED paired with `id`, or null.
  getLink(id) {
    const led = this.leds.get(id);
    if (!led || !led.linkId) return null;
    return this.leds.get(led.linkId) || null;
  }

  // Copy a reference panel's 2D mapping rect onto its real partner.
  _copyMapping(ref, real) {
    const m = ref.map2d;
    real.map2d = { x: m.x, y: m.y, w: m.w, h: m.h, rotation: m.rotation || 0 };
  }

  // Re-apply every reference panel's 2D mapping to its real partner. Call after
  // the reference layout changes (auto-align / 2D edit) or on load. Real panels
  // paint with their own geometry, so copying the rect alone is sufficient.
  applyReferenceMappings() {
    let touched = false;
    this.batch(() => {
      for (const led of this.leds.values()) {
        if (led.role !== 'real' || !led.linkId) continue;
        const ref = this.leds.get(led.linkId);
        if (!ref) continue;
        this._copyMapping(ref, led);
        touched = true;
      }
      if (touched) this._emit('change');
    });
    return touched;
  }

  allLocked() {
    if (!this.leds.size) return false;
    for (const led of this.leds.values()) if (!led.locked) return false;
    return true;
  }

  // ============ Auto-arrange ============
  // Project the world centre of each LED onto the XY plane and use that as a
  // starting layout. Useful when the user wants the 2D arrangement to roughly
  // mirror how the LEDs are positioned on the back wall of the stage.
  autoArrangeFromWorld(scale = 100, originX = 60, originY = 60) {
    // Skip orphans (LEDs whose mesh isn't in the current model). Their
    // world.* fields can be stale or zero, which would have produced a
    // 0×0 map2d rect — invisible in the 2D canvas AND skipped by the 3D
    // overlay's mask, leaving "one panel without image" after auto-align.
    const list = this.list().filter(l => l._mesh);
    if (!list.length) return;
    let minX = Infinity, minY = Infinity;
    for (const led of list) {
      minX = Math.min(minX, led.world.cx - led.world.sx / 2);
      minY = Math.min(minY, led.world.cy - led.world.sy / 2);
    }
    for (const led of list) {
      const wMm = led.realW;
      const hMm = led.realH;
      // Clamp so a degenerate panel (0 mm in some axis) still gets a usable
      // 2D rect — the user can tweak it manually afterwards.
      const wPx = Math.max(8, wMm * scale / 1000);
      const hPx = Math.max(8, hMm * scale / 1000);
      const x = originX + (led.world.cx - led.world.sx / 2 - minX) * scale;
      const y = originY + (-(led.world.cy + led.world.sy / 2) + (minY)) * scale + 600;
      led.map2d.x = x;
      led.map2d.y = y;
      led.map2d.w = wPx;
      led.map2d.h = hPx;
      led.map2d.rotation = 0;
    }
    this._emit('change');
  }

  // Shape-aware auto-align. Lays out each LED *group* independently using the
  // unwrap engine (flat projection / curved / cylinder / dome / freeform),
  // stacking the group blocks down the canvas. `shapeOverride` of 'auto' lets
  // each group detect its own shape; any other value forces that algorithm.
  // Returns a per-group report (shape + validation checks + cut edges).
  autoAlignShapes(scale = 120, shapeOverride = 'auto') {
    const groups = new Map();
    for (const led of this.leds.values()) {
      if (!led._mesh) continue; // skip orphans (stale world.*)
      if (led.role === 'real') continue; // real panels mirror their reference, not auto-aligned
      const g = led.group || '';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(led);
    }

    const report = { groups: [], cuts: [], ok: true, total: 0 };
    let cursorY = 60;
    const ORIGIN_X = 60, GAP = 40;

    for (const [gname, leds] of groups) {
      const modules = leds.map((l) => ({
        id: l.id,
        x: l.world.cx, y: l.world.cy, z: l.world.cz,
        w: Math.max(8, l.realW * scale / 1000),
        h: Math.max(8, l.realH * scale / 1000),
        // Per-panel face normal + up (for the 'panels' alignment path).
        nx: l.world.nx, ny: l.world.ny, nz: l.world.nz,
        ux: l.world.ux, uy: l.world.uy, uz: l.world.uz,
      }));
      let res;
      try { res = unwrapModules(modules, { scale, shape: shapeOverride }); }
      catch { continue; }

      let blockH = 0;
      for (const l of leds) {
        const p = res.positions.get(l.id);
        if (!p) continue;
        l.map2d.x = ORIGIN_X + p.x;
        l.map2d.y = cursorY + p.y;
        l.map2d.w = p.w;
        l.map2d.h = p.h;
        l.map2d.rotation = 0;
        blockH = Math.max(blockH, p.y + p.h);
      }
      const chk = res.report.checks;
      report.groups.push({ group: gname, shape: res.shape, checks: chk, cuts: res.cuts.length, count: leds.length });
      for (const edge of res.cuts) report.cuts.push(edge);
      report.total += leds.length;
      if (!chk.countOk || !chk.noOverlap) report.ok = false;
      cursorY += blockH + GAP;
    }

    // Propagate the freshly-aligned reference layout to any paired real panels.
    this.applyReferenceMappings();
    this._emit('change');
    return report;
  }

  _allocate2dSlot(realWmm, realHmm) {
    const wPx = Math.max(60, realWmm * 100 / 1000);
    const hPx = Math.max(40, realHmm * 100 / 1000);
    const cur = this._next2dCursor;
    if (cur.x + wPx > 1200) {
      cur.x = 60;
      cur.y += cur.rowHeight + 20;
      cur.rowHeight = 0;
    }
    const slot = { x: cur.x, y: cur.y, w: wPx, h: hPx, rotation: 0 };
    cur.x += wPx + 20;
    cur.rowHeight = Math.max(cur.rowHeight, hPx);
    return slot;
  }

  // ============ Undo / Snapshot support ============

  // Serialize current state to a plain JSON-safe object (used by UndoStack and SectionsManager).
  serialize() {
    return {
      v: 1,
      pixelPitch: this.pixelPitch,
      selection: [...this.selection],
      leds: this.list().map((l) => ({
        id: l.id,
        meshUuid: l.meshUuid,
        name: l.name,
        color: l.color,
        realW: l.realW, realH: l.realH,
        pixelW: l.pixelW, pixelH: l.pixelH,
        pixelPitch: l.pixelPitch,
        world: { ...l.world },
        map2d: { ...l.map2d },
        hidden: l.hidden,
        group: l.group || '',
        locked: !!l.locked,
      })),
    };
  }

  // Restore from a snapshot produced by serialize(). Much quieter than
  // clear()+importConfig(): emits change and selection exactly once each.
  restore(snap, modelRoot) {
    if (!snap?.leds) return;

    // Un-tint any currently-tinted meshes.
    for (const led of this.leds.values()) led.restoreOriginalMaterial?.();
    this.leds.clear();
    this._byMesh.clear();
    this.selection.clear();

    // Build mesh lookup maps.
    const byUuid = new Map();
    const byName = new Map();
    if (modelRoot) {
      modelRoot.traverse((o) => {
        if (o.isMesh) {
          byUuid.set(o.uuid, o);
          if (o.name && !byName.has(o.name)) byName.set(o.name, o);
        }
      });
    }

    this.pixelPitch = snap.pixelPitch ?? this.pixelPitch;

    for (const rawItem of snap.leds) {
      // Default new fields when restoring an older snapshot.
      const item = { group: '', locked: false, ...rawItem };
      const mesh = byUuid.get(item.meshUuid) || byName.get(item.name);
      if (mesh) {
        // Re-tint mesh, keeping the same material color from the snapshot.
        const origMat = mesh.material;
        const ledMat = new (origMat.constructor)({
          color: hslToHex(item.color),
          emissive: hslToHex(item.color),
          emissiveIntensity: 0.55,
          transparent: true,
          opacity: 0.92,
        });
        ledMat.name = `LED_Mark_${item.id}`;
        mesh.material = ledMat;
        const rec = {
          ...item,
          _origMaterial: origMat,
          _mesh: mesh,
          restoreOriginalMaterial: () => { if (origMat) mesh.material = origMat; },
        };
        this.leds.set(item.id, rec);
        this._byMesh.set(item.meshUuid, rec);
      } else {
        // Orphan (no mesh in scene) — store for 2D-only rendering.
        this.leds.set(item.id, {
          ...item,
          _mesh: null,
          restoreOriginalMaterial: () => {},
        });
      }
    }

    if (snap.selection) {
      for (const id of snap.selection) {
        if (this.leds.has(id)) this.selection.add(id);
      }
    }

    this._emit('change');
    this._emit('selection');
  }

  // ============ Persistence ============
  exportConfig(extra = {}) {
    return {
      version: 1,
      generatedAt: new Date().toISOString(),
      pixelPitch: this.pixelPitch,
      ...extra,
      totals: this.computeTotals(),
      leds: this.list().map((l) => ({
        id: l.id,
        name: l.name,
        color: l.color,
        realW: l.realW,
        realH: l.realH,
        pixelW: l.pixelW,
        pixelH: l.pixelH,
        pixelPitch: l.pixelPitch,
        world: l.world,
        map2d: l.map2d,
        group: l.group || '',
        locked: !!l.locked,
        role: l.role,
        linkId: l.linkId,
      })),
    };
  }

  importConfig(cfg, modelRoot) {
    if (!cfg || !Array.isArray(cfg.leds)) {
      throw new Error('Cấu hình không hợp lệ.');
    }
    this.clear();
    this.pixelPitch = cfg.pixelPitch ?? DEFAULT_PIXEL_PITCH;

    // Build a map name → mesh from the current model so we can re-link.
    const byName = new Map();
    if (modelRoot) {
      modelRoot.traverse((o) => {
        if (o.isMesh && o.name && !byName.has(o.name)) byName.set(o.name, o);
      });
    }

    // Map each item's original id → the live LED id, so reference↔real pairings
    // survive even when add() assigns fresh ids to re-linked meshes.
    const idRemap = new Map();
    for (const item of cfg.leds) {
      const mesh = byName.get(item.name);
      if (mesh) {
        const rec = this.add(mesh);
        if (rec) {
          this.update(rec.id, {
            realW: item.realW, realH: item.realH,
            pixelW: item.pixelW, pixelH: item.pixelH,
            pixelPitch: item.pixelPitch,
            group: item.group || '',
            locked: !!item.locked,
          });
          this.updateMap2d(rec.id, item.map2d || {});
          this.rename(rec.id, item.name);
          if (item.id) idRemap.set(item.id, rec.id);
        }
      } else {
        // No matching mesh – import as orphan (still drawable in 2D).
        const id = item.id || uid('led');
        this.leds.set(id, {
          id,
          meshUuid: null,
          name: item.name,
          color: item.color || ledColor(id),
          realW: item.realW, realH: item.realH,
          pixelW: item.pixelW, pixelH: item.pixelH,
          pixelPitch: item.pixelPitch || this.pixelPitch,
          world: item.world || { cx: 0, cy: 0, cz: 0, rx: 0, ry: 0, rz: 0, sx: 0, sy: 0, sz: 0 },
          map2d: item.map2d || { x: 50, y: 50, w: 200, h: 100, rotation: 0 },
          hidden: false,
          group: item.group || '',
          locked: !!item.locked,
          restoreOriginalMaterial: () => {},
        });
        if (item.id) idRemap.set(item.id, id);
      }
    }

    // Re-apply reference↔real pairings using the remapped ids.
    for (const item of cfg.leds) {
      if (!item.role || !item.linkId) continue;
      const selfId = idRemap.get(item.id);
      const partnerId = idRemap.get(item.linkId);
      const led = selfId && this.leds.get(selfId);
      if (led && partnerId && this.leds.has(partnerId)) {
        led.role = item.role;
        led.linkId = partnerId;
      }
    }
    this.applyReferenceMappings();
    this._emit('change');
  }

  computeTotals() {
    const list = this.list();
    let totalPixW = 0, totalPixH = 0, areaMm2 = 0;
    for (const l of list) {
      totalPixW += l.pixelW;
      totalPixH = Math.max(totalPixH, l.pixelH);
      areaMm2 += l.realW * l.realH;
    }
    return {
      count: list.length,
      pixelWidthSum: totalPixW,
      pixelHeightMax: totalPixH,
      areaM2: +(areaMm2 / 1e6).toFixed(3),
    };
  }

  _emit(type) {
    if (this._batchDepth > 0) { this._pendingEmits.add(type); return; }
    this.dispatchEvent(new CustomEvent(type));
  }
  on(type, handler) { this.addEventListener(type, handler); return () => this.removeEventListener(type, handler); }
}

// Reusable scratch vectors for _panelGeometry (avoid per-LED allocation).
const _pgLocalSize = new THREE.Vector3();
const _pgBox = new THREE.Box3();
const _pgNormal = new THREE.Vector3();
const _pgUp = new THREE.Vector3();

// Derive a panel's TRUE face size + orientation from the mesh's local geometry
// and world transform, instead of the world-axis-aligned bounding box (which
// inflates rotated panels and mis-picks the face).
//
// Returns { realW, realH (mm, W>=H), nx,ny,nz (face normal, world unit),
//           ux,uy,uz (panel up, world unit) }.
function _panelGeometry(mesh, quat, scale) {
  const geom = mesh.geometry;
  if (!geom) return _panelFallback(mesh, quat);
  if (!geom.boundingBox) { try { geom.computeBoundingBox(); } catch { return _panelFallback(mesh, quat); } }
  if (!geom.boundingBox) return _panelFallback(mesh, quat);

  _pgBox.copy(geom.boundingBox);
  _pgBox.getSize(_pgLocalSize);
  // True world dimensions along the mesh's OWN axes (rotation-independent).
  const dimX = Math.abs(_pgLocalSize.x * scale.x);
  const dimY = Math.abs(_pgLocalSize.y * scale.y);
  const dimZ = Math.abs(_pgLocalSize.z * scale.z);

  // Rank the three local axes; smallest = thickness (face normal direction),
  // the two largest span the face. Larger of those two = width, other = height.
  const axes = [
    { axis: 'x', dim: dimX, dir: [1, 0, 0] },
    { axis: 'y', dim: dimY, dir: [0, 1, 0] },
    { axis: 'z', dim: dimZ, dir: [0, 0, 1] },
  ].sort((a, b) => b.dim - a.dim);
  const faceA = axes[0];   // largest face axis
  const faceB = axes[1];   // second face axis
  const thin = axes[2];    // thickness → normal

  // Face normal: the thin local axis, rotated into world space.
  _pgNormal.set(thin.dir[0], thin.dir[1], thin.dir[2]).applyQuaternion(quat).normalize();

  // Decide width vs height by WORLD ORIENTATION, not by magnitude: of the two
  // face axes, the one whose world direction is more vertical (larger |y|) is
  // the panel's HEIGHT axis (and "up"); the other is its WIDTH axis. Assigning
  // by verticality keeps a panel that is only rotated about the vertical Y axis
  // upright in 2D — its width/height never get swapped, so a pure Y rotation
  // produces no change. (A magnitude rule would force every panel to landscape
  // and make tall panels appear rotated 90°.)
  const wA = new THREE.Vector3(faceA.dir[0], faceA.dir[1], faceA.dir[2]).applyQuaternion(quat).normalize();
  const wB = new THREE.Vector3(faceB.dir[0], faceB.dir[1], faceB.dir[2]).applyQuaternion(quat).normalize();
  const aIsUp = Math.abs(wA.y) >= Math.abs(wB.y);
  const upAxis = aIsUp ? faceA : faceB;     // vertical-most face axis → height
  const widthAxis = aIsUp ? faceB : faceA;  // the other face axis → width
  const upVec = aIsUp ? wA : wB;
  if (upVec.y < 0) upVec.multiplyScalar(-1); // point up

  return {
    realW: widthAxis.dim * 1000,
    realH: upAxis.dim * 1000,
    nx: _pgNormal.x, ny: _pgNormal.y, nz: _pgNormal.z,
    ux: upVec.x, uy: upVec.y, uz: upVec.z,
  };
}

// Fallback when local geometry isn't available: reuse the world AABB heuristic
// for size and synthesize a normal from the mesh rotation (local +Z → world).
function _panelFallback(mesh, quat) {
  _bbox.setFromObject(mesh);
  _bbox.getSize(_size);
  const dims = [
    { dim: _size.x }, { dim: _size.y }, { dim: _size.z },
  ].sort((a, b) => b.dim - a.dim);
  _pgNormal.set(0, 0, 1).applyQuaternion(quat).normalize();
  _pgUp.set(0, 1, 0).applyQuaternion(quat).normalize();
  if (_pgUp.y < 0) _pgUp.multiplyScalar(-1);
  return {
    realW: dims[0].dim * 1000,
    realH: dims[1].dim * 1000,
    nx: _pgNormal.x, ny: _pgNormal.y, nz: _pgNormal.z,
    ux: _pgUp.x, uy: _pgUp.y, uz: _pgUp.z,
  };
}

/**
 * @typedef {Object} LedRecord
 * @property {string} id
 * @property {string|null} meshUuid
 * @property {string} name
 * @property {string} color
 * @property {number} realW
 * @property {number} realH
 * @property {number} pixelW
 * @property {number} pixelH
 * @property {number} pixelPitch
 * @property {{cx:number,cy:number,cz:number,rx:number,ry:number,rz:number,sx:number,sy:number,sz:number,nx:number,ny:number,nz:number,ux:number,uy:number,uz:number}} world
 * @property {{x:number,y:number,w:number,h:number,rotation:number}} map2d
 * @property {boolean} hidden
 * @property {string} group
 * @property {boolean} locked
 */
