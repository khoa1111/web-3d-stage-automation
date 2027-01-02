import assert from 'node:assert/strict';
import test from 'node:test';
import { releaseModelResources } from '../src/modelResources.mjs';

const resource = (fields = {}) => ({ ...fields, calls: 0, dispose() { this.calls++; } });
const texture = (fields = {}) => resource({ isTexture: true, ...fields });
const scene = (...nodes) => ({ traverse(visit) { nodes.forEach(visit); } });

test('one release per resource across repeated geometry and arrays', () => {
  const image = { close: assert.fail };
  const base = texture({ image });
  const normal = texture({ image });
  const mat = resource({ map: base, emissiveMap: base, normalMap: normal });
  const other = resource({ map: normal });
  const geo = resource();
  const group = scene({ isMesh: true, geometry: geo, material: [mat, other, null] },
    { isMesh: true, geometry: geo, material: mat });
  releaseModelResources(group, scene(), new WeakMap());
  for (const item of [geo, mat, other, base, normal]) assert.equal(item.calls, 1);
});

test('preserve retained resources even across different materials and slots', () => {
  const hidden = texture(), retained = texture(), drop = texture();
  const keep = resource({ map: null, normalMap: retained });
  const remove = resource({ map: retained, roughnessMap: drop });
  const dark = new WeakMap([[keep, {map: hidden}]]);
  const geo = resource();
  const oldRoot = scene({isMesh: true, geometry: geo, material: [remove, keep]});
  const next = scene({isMesh: true, geometry: geo, material: keep});
  releaseModelResources(oldRoot, next, dark);
  for (const item of [geo, keep, retained, hidden]) assert.equal(item.calls, 0);
  for (const item of [remove, drop]) assert.equal(item.calls, 1);
  assert.equal(dark.get(keep).map, hidden);
  releaseModelResources(next, scene(), dark);
  for (const item of [geo, keep, retained, hidden]) assert.equal(item.calls, 1);
});

test('a hidden texture on the next stage protects an outgoing visible texture', () => {
  const tex = texture(), keep = resource({ map: null });
  const old = scene({ isMesh: true, material: resource({map: tex}) });
  const next = scene({ isMesh: true, material: keep });
  releaseModelResources(old, next, new WeakMap([[keep, { map: tex }]]));
  assert.equal(tex.calls, 0);
});

test('leave externally managed textures and userData alone', () => {
  const video = texture({ isVideoTexture: true });
  const env = texture(), target = texture({ isRenderTargetTexture: true });
  const metadata = texture();
  const mat = resource({ envMap: env, map: video, alphaMap: target, userData: {metadata} });
  releaseModelResources(scene({isMesh: true, material: mat}), scene(), new WeakMap());
  assert.equal(mat.calls, 1);
  for (const t of [video, env, target, metadata]) assert.equal(t.calls, 0);
});

test('retire instance and skeletal buffers without disposing live skeletons', () => {
  const skeleton = resource(), kept = resource(), geo = resource();
  const instanced = resource({isMesh: true, isInstancedMesh: true, geometry: geo});
  const skin = skeleton => ({isMesh: true, isSkinnedMesh: true, skeleton, geometry: geo});
  const next = scene(skin(kept));
  releaseModelResources(scene(instanced, skin(skeleton), skin(skeleton), skin(kept)), next, new WeakMap());
  assert.equal(skeleton.calls, 1);
  assert.equal(instanced.calls, 1);
  assert.equal(kept.calls, 0);
  assert.equal(geo.calls, 0);
});

test('same root stays intact', () => {
  const geometry = resource(), material = resource({map: texture()});
  const root = scene({isMesh: true, geometry, material});
  releaseModelResources(root, root, new WeakMap());
  for (const t of [geometry, material, material.map]) assert.equal(t.calls, 0);
});
