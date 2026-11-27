// Loads a 3D scene from user-supplied files.

import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { ColladaLoader } from 'three/addons/loaders/ColladaLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { t } from './i18n.js';
import { readFileAsArrayBuffer, readFileAsText, readFileAsDataURL } from './utils.js';

export async function loadModelFromFile(file) {
  const ext = file.name.split('.').pop().toLowerCase();
  switch (ext) {
    case 'glb':
    case 'gltf':
      return loadGLTF(file);
    case 'obj':
      return loadOBJ(file);
    case 'dae':
      return loadDAE(file);
    case 'fbx':
      return loadFBX(file);
    case 'skp':
      return loadSKP(file);
    default:
      throw new Error(`Định dạng "${ext}" không được hỗ trợ.`);
  }
}

async function loadSKP(file) {
  const worker = new Worker(new URL('./skpWorker.js', import.meta.url), { type: 'module' });
  let bytes;
  try {
    bytes = await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.errorCode) {
          const message = t(data.errorCode);
          reject(new Error(data.detail ? `${message} (${data.detail})` : message));
        } else {
          resolve(data.bytes);
        }
      };
      worker.onerror = (event) => reject(new Error(event.message || t('skp.failed')));
      worker.onmessageerror = () => reject(new Error(t('skp.failed')));
      worker.postMessage(file);
    });
  } catch (error) {
    throw new Error(`"${file.name}": ${error.message}`, { cause: error });
  } finally {
    worker.terminate();
  }

  const modelFile = new File([bytes], file.name.replace(/\.skp$/i, '.glb'), {
    type: 'model/gltf-binary',
  });
  const gltf = await new GLTFLoader().parseAsync(bytes.buffer, '');
  return { root: gltf.scene || gltf.scenes[0], fileName: file.name, modelFile };
}

async function loadGLTF(file) {
  const url = await readFileAsDataURL(file);
  const loader = new GLTFLoader();
  return new Promise((resolve, reject) => {
    loader.load(url, (gltf) => {
      const root = gltf.scene || gltf.scenes[0];
      resolve({ root, fileName: file.name });
    }, undefined, (e) => reject(e));
  });
}

async function loadOBJ(file) {
  const text = await readFileAsText(file);
  const loader = new OBJLoader();
  const root = loader.parse(text);
  return { root, fileName: file.name };
}

async function loadDAE(file) {
  const text = await readFileAsText(file);
  const loader = new ColladaLoader();
  const result = loader.parse(text);
  const root = result.scene;
  return { root, fileName: file.name };
}

async function loadFBX(file) {
  const buffer = await readFileAsArrayBuffer(file);
  const loader = new FBXLoader();
  // FBXLoader.parse takes ArrayBuffer + path for resolving textures.
  const root = loader.parse(buffer, '');
  return { root, fileName: file.name };
}
