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

