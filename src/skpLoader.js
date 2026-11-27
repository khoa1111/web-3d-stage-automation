// Native SketchUp (.skp) import, fully in the browser.
//
// Uses OpenSKP (MIT, https://github.com/iamahsanmehmood/openskp) to parse the
// .skp, converts it to an in-memory GLB, then hands that to three's
// GLTFLoader — so the rest of the app sees exactly what it would get from a
// .glb export. The library (~600 KB) is lazy-loaded only when a .skp is opened.
//
// Supports SketchUp 4 → 2025 files. Component / group names are preserved
// (used by the object tree and LED auto-detect). SketchUp material names are
// restored by matching colours, since the GLB writer does not carry them.

import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const OPENSKP_URL = 'https://esm.sh/openskp@1.7.0';
let openskpPromise = null;

function loadOpenSkp() {
  if (!openskpPromise) {
    openskpPromise = import(/* @vite-ignore */ OPENSKP_URL).catch((e) => {
      openskpPromise = null; // allow retry
      throw new Error('Không tải được thư viện đọc SketchUp (kiểm tra kết nối mạng). ' + e.message);
    });
  }
  return openskpPromise;
}

// Convert .skp bytes -> GLB bytes. Exported separately so it can be tested
// in Node without three.js.
export function skpToGlb(openskp, arrayBuffer, { textures = true } = {}) {
  const { SkpFile, toInstancedGLB } = openskp;
  const skp = SkpFile.fromBuffer(arrayBuffer);
  const model = skp.parse();
  const scene = skp.buildInstancedScene();
  nameMaterials(scene, model);
  const glb = toInstancedGLB(scene, { textures });
  return { glb, version: model.version };
}

// Give each glTF material the SketchUp material name with the same colour.
function nameMaterials(scene, model) {
  const src = model.materials instanceof Map ? [...model.materials.values()]
    : Array.isArray(model.materials) ? model.materials : [];
  if (!src.length || !Array.isArray(scene.gltfMaterials)) return;
  const key = (r, g, b) => `${r},${g},${b}`;
  const byColor = new Map();
  for (const m of src) {
    if (!m?.name || !m.color) continue;
    const k = key(m.color.r, m.color.g, m.color.b);
    if (!byColor.has(k)) byColor.set(k, m.name);
  }
  for (const gm of scene.gltfMaterials) {
    if (gm.name) continue;
    const f = gm.pbrMetallicRoughness?.baseColorFactor;
    if (!f) continue;
    const name = byColor.get(key(Math.round(f[0] * 255), Math.round(f[1] * 255), Math.round(f[2] * 255)));
    if (name) gm.name = name;
  }
}

export async function loadSKP(file) {
  const [openskp, buffer] = await Promise.all([loadOpenSkp(), file.arrayBuffer()]);
  let glb;
  try {
    ({ glb } = skpToGlb(openskp, buffer, { textures: true }));
  } catch (e) {
    throw new Error(
      `Không đọc được file SketchUp "${file.name}": ${e.message}. ` +
      'Có thể thử Export sang .dae / .glb trong SketchUp rồi import lại.'
    );
  }
  const ab = glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength);
  const gltf = await new Promise((resolve, reject) =>
    new GLTFLoader().parse(ab, '', resolve, reject));
  const root = gltf.scene || gltf.scenes[0];
  return { root, fileName: file.name };
}
