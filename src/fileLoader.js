// Loads a 3D scene from user-supplied files.

import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { ColladaLoader } from 'three/addons/loaders/ColladaLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { convertSKP } from './skpConversion.mjs';
import { readFileAsArrayBuffer, readFileAsText } from './utils.js';

export async function loadModelFromFile(file, signal) {
  signal?.throwIfAborted();
  const ext = file.name.split('.').pop().toLowerCase();
  switch (ext) {
    case 'glb':
    case 'gltf':
      return loadGLTF(file, signal);
    case 'obj':
      return loadOBJ(file, signal);
    case 'dae':
      return loadDAE(file, signal);
    case 'fbx':
      return loadFBX(file, signal);
    case 'skp':
      return loadSKP(file, signal);
    default:
      throw new Error(`Định dạng "${ext}" không được hỗ trợ.`);
  }
}

async function loadSKP(file, signal) {
  const bytes = await convertSKP(file, signal);
  signal?.throwIfAborted();
  const modelFile = new File([bytes], file.name.replace(/\.skp$/i, '.glb'), {
    type: 'model/gltf-binary',
  });
  const gltf = await new GLTFLoader().parseAsync(bytes.buffer, '');
  return { root: gltf.scene || gltf.scenes[0], fileName: file.name, modelFile };
}

async function loadGLTF(file, signal) {
  const buffer = await file.arrayBuffer();
  signal?.throwIfAborted();
  const gltf = await new GLTFLoader().parseAsync(buffer, '');
  return { root: gltf.scene || gltf.scenes[0], fileName: file.name };
}

async function loadOBJ(file, signal) {
  const text = await readFileAsText(file);
  signal?.throwIfAborted();
  const loader = new OBJLoader();
  const root = loader.parse(text);
  return { root, fileName: file.name };
}

async function loadDAE(file, signal) {
  const text = await readFileAsText(file);
  signal?.throwIfAborted();
  const loader = new ColladaLoader();
  const result = loader.parse(text);
  const root = result.scene;
  return { root, fileName: file.name };
}

async function loadFBX(file, signal) {
  const buffer = await readFileAsArrayBuffer(file);
  signal?.throwIfAborted();
  const loader = new FBXLoader();
  // FBXLoader.parse takes ArrayBuffer + path for resolving textures.
  const root = loader.parse(buffer, '');
  return { root, fileName: file.name };
}
