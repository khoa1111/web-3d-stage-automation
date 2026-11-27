self.onmessage = async ({ data: file }) => {
  try {
    const { buildInstancedScene, toInstancedGLB } =
      await import('https://esm.sh/openskp@1.7.0?bundle');
    const scene = buildInstancedScene(await file.arrayBuffer());
    if (!scene.meshResources.length) {
      throw new Error('The SketchUp file contains no importable mesh geometry.');
    }
    const bytes = toInstancedGLB(scene, { textures: true });
    self.postMessage({ bytes }, [bytes.buffer]);
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
