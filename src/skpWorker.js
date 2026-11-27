self.onmessage = async ({ data: file }) => {
  try {
    const converter = await import('https://esm.sh/openskp@1.7.0?bundle').catch((error) => {
      self.postMessage({ errorCode: 'skp.converterUnavailable', detail: error.message });
      return null;
    });
    if (!converter) return;
    const { buildInstancedScene, toInstancedGLB } = converter;
    const scene = buildInstancedScene(await file.arrayBuffer());
    if (!scene.meshResources.length) {
      self.postMessage({ errorCode: 'skp.empty' });
      return;
    }
    const bytes = toInstancedGLB(scene, { textures: true });
    self.postMessage({ bytes }, [bytes.buffer]);
  } catch (error) {
    self.postMessage({ errorCode: 'skp.failed', detail: error instanceof Error ? error.message : String(error) });
  }
};
