export function renderPreview(root, ledOnly, draw) {
  if (ledOnly && root) {
    const orig = root.visible;
    root.visible = false;
    try {
      return draw();
    } finally {
      root.visible = orig;
    }
  }
  return draw();
}


// Bind once, after Three registers its own context listeners. A paused
// mapLED may never emit another decoded frame to wake the idle viewer.
export function bindContextRecovery(viewer) {
  const el = viewer.renderer.domElement;

  el.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    viewer._contextLost = true;
    if (viewer._rafId) {
      cancelAnimationFrame(viewer._rafId);
      viewer._rafId = 0;
    }
    viewer._needsRender = true;
  });

  el.addEventListener('webglcontextrestored', () => {
    if (!viewer._contextLost) return;
    viewer._contextLost = false;
    viewer._lastFrame = performance.now();
    viewer._fpsAccum = 0;
    viewer._fpsCount = 0;
    viewer._fps = 0;
    viewer.renderer.shadowMap.needsUpdate = true;
    for (const tex of viewer._videoTextures.keys()) {
      if (tex.image && tex.image.readyState >= 2) {
        tex.needsUpdate = true;
      }
    }
    viewer._needsRender = true;
    if (viewer._active) viewer._kickLoop();
  });
}
