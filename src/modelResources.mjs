// Only inspect imported model nodes. The viewer owns the environment and
// the mapLED overlay manages its own textures independently.
export function releaseModelResources(oldRoot, nextRoot, darkOrig) {
  if (!oldRoot || oldRoot === nextRoot) return;
  const retired = new Set();
  const retained = new Set();

  function collect(root, resources) {
    function texture(value) {
      if (value?.isTexture && !value.isVideoTexture && !value.isRenderTargetTexture) {
        resources.add(value);
      }
    }

    function material(mat) {
      if (!mat || resources.has(mat)) return;
      resources.add(mat);
      // Dark mode temporarily replaces the base map with null.
      texture(darkOrig?.get(mat)?.map);
      if (mat.envMap) retained.add(mat.envMap);
      for (const key of Object.keys(mat)) {
        if (key !== 'envMap') texture(mat[key]);
      }
    }

    root?.traverse(node => {
      if (node.geometry) resources.add(node.geometry);
      if (node.isInstancedMesh) resources.add(node);
      if (node.isSkinnedMesh && node.skeleton) resources.add(node.skeleton);
      if (Array.isArray(node.material)) node.material.forEach(material);
      else material(node.material);
    });
  }

  collect(oldRoot, retired);
  collect(nextRoot, retained);
  for (const resource of retired) {
    if (retained.has(resource)) continue;
    darkOrig?.delete(resource);
    // Dispose GPU allocations only. The image may back other textures.
    resource.dispose?.();
  }
}
