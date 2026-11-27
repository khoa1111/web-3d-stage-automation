import * as THREE from 'three';

// Join triangles that share a position, including duplicated vertices at UV seams.
export function splitGeometry(mesh) {
  const geometry = mesh.geometry, position = geometry?.getAttribute('position');
  if (!position || mesh.isSkinnedMesh || mesh.isInstancedMesh || Object.keys(geometry.morphAttributes).length) return [];
  const index = geometry.index;
  const count = index ? index.count : position.count;
  const ranges = Array.isArray(mesh.material) ? geometry.groups : [{ start: 0, count, materialIndex: 0 }];
  const pieces = [];
  for (const range of ranges) {
    const start = Math.max(range.start, geometry.drawRange.start);
    const end = Math.min(count, range.start + range.count, geometry.drawRange.start + geometry.drawRange.count);
    const parents = [], vertices = [], owners = new Map();
    const root = i => {
      while (i !== parents[i]) { parents[i] = parents[parents[i]]; i = parents[i]; }
      return i;
    };
    for (let i = start; i + 2 < end; i += 3) {
      const tri = parents.length;
      parents.push(tri);
      for (let j = i; j < i + 3; j++) {
        const v = index ? index.getX(j) : j;
        vertices.push(v);
        const key = position.getX(v) + ',' + position.getY(v) + ',' + position.getZ(v);
        if (owners.has(key)) parents[root(tri)] = root(owners.get(key));
        else owners.set(key, tri);
      }
    }
    const components = new Map();
    vertices.forEach((v, i) => {
      const k = root(Math.floor(i / 3));
      if (!components.has(k)) components.set(k, []);
      components.get(k).push(v);
    });
    for (const indices of components.values()) pieces.push({ indices, material: Array.isArray(mesh.material) ? mesh.material[range.materialIndex] : mesh.material });
  }
  if (pieces.length < 2) return [];
  return pieces.map(({ indices, material }) => {
    const ids = [...new Set(indices)];
    const local = new Map(ids.map((id, i) => [id, i]));
    const geo = new THREE.BufferGeometry();
    for (const [name, attr] of Object.entries(geometry.attributes)) {
      const size = attr.itemSize;
      const data = new Float32Array(ids.length * size);
      ids.forEach((id, i) => {
        data[i * size] = attr.getX(id);
        if (size > 1) data[i * size + 1] = attr.getY(id);
        if (size > 2) data[i * size + 2] = attr.getZ(id);
        if (size > 3) data[i * size + 3] = attr.getW(id);
      });
      geo.setAttribute(name, new THREE.BufferAttribute(data, size));
    }
    geo.setIndex(indices.map(id => local.get(id)));
    return new THREE.Mesh(geo, material);
  });
}

// Keep the transform node at the same child index so saved paths stay stable.
export function breakObject(node, root, records, beforeChange = () => {}) {
  if (!node || node === root || node.userData.partsExposed) return false;
  let path = [];
  for (let n = node; n !== root; n = n.parent) {
    if (!n.parent) return false;
    path.unshift(n.parent.children.indexOf(n));
  }
  const key = path.join('/');
  if (records.has(key)) return false;
  if (!node.isMesh) {
    if (!node.children.length) return false;
    beforeChange();
    node.userData.partsExposed = true;
    records.set(key, { node });
    return true;
  }
  if (node.children.length) return false;
  const parts = splitGeometry(node);
  if (!parts.length) return false;
  beforeChange();
  const parent = node.parent, slot = parent.children.indexOf(node);
  const group = new THREE.Group();
  group.name = node.name;
  group.visible = node.visible;
  node.updateMatrixWorld();
  group.matrixAutoUpdate = false;
  group.matrix.copy(node.matrix);
  group.userData.partsExposed = true;
  parts.forEach((part, i) => {
    part.name = (node.name || 'Object') + ' [' + key + '] Part ' + (i + 1);
    part.castShadow = node.castShadow;
    part.receiveShadow = node.receiveShadow;
    group.add(part);
  });
  parent.remove(node);
  parent.add(group);
  parent.children.splice(parent.children.indexOf(group), 1);
  parent.children.splice(slot, 0, group);
  records.set(key, { node, group });
  return true;
}

export function restoreBreaks(root, records, paths) {
  if (!root) return;
  const wanted = new Set(paths);
  for (const [key, {node, group}] of [...records].reverse()) {
    if (wanted.has(key)) continue;
    if (group) {
      const parent = group.parent, i = parent.children.indexOf(group);
      parent.remove(group);
      parent.add(node);
      parent.children.splice(parent.children.indexOf(node), 1);
      parent.children.splice(i, 0, node);
      group.children.forEach(part => part.geometry.dispose());
    } else delete node.userData.partsExposed;
    records.delete(key);
  }
  for (const key of wanted) {
    if (records.has(key) || typeof key !== 'string' || !/^\d+(\/\d+)*$/.test(key)) continue;
    const node = key.split('/').reduce((n, i) => n?.children[Number(i)], root);
    if (node) breakObject(node, root, records);
  }
}
