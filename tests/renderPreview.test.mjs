import { bindContextRecovery, renderPreview } from '../src/renderPreview.mjs';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('renderPreview', () => {
  it('hides root during draw when ledOnly=true', () => {
    const root = { visible: true };
    let seen;
    renderPreview(root, true, () => { seen = root.visible; });
    assert.equal(seen, false);
    assert.equal(root.visible, true);
  });

  it('restores root.visible after throw', () => {
    const root = { visible: true };
    assert.throws(() => renderPreview(root, true, () => { throw new Error('x'); }));
    assert.equal(root.visible, true);
  });

  it('does not touch root when ledOnly=false', () => {
    const root = { visible: true };
    let seen;
    renderPreview(root, false, () => { seen = root.visible; });
    assert.equal(seen, true);
  });

  it('does not throw when root is null', () => {
    let called = false;
    renderPreview(null, true, () => { called = true; });
    assert.ok(called);
  });

  it('returns draw result', () => {
    assert.equal(renderPreview(null, false, () => 99), 99);
  });

  it('returns draw result with ledOnly path', () => {
    const root = { visible: true };
    assert.equal(renderPreview(root, true, () => 'ok'), 'ok');
  });
});
it('preserves an already hidden model', () => {
  const root = {visible:false};
  renderPreview(root,true,()=>{});
  assert.equal(root.visible,false);
});

describe('WebGL context recovery', () => {
  function setup() {
    const domElement = new EventTarget();
    const viewer = {
      renderer: { domElement, shadowMap: { needsUpdate: false } },
      _active: true, _videoTextures: new Map(), _needsRender: false,
      _fps: 30, _fpsAccum: 400, _fpsCount: 12, _lastFrame: -1,
      wakes: 0, _kickLoop() { this.wakes++; },
    };
    bindContextRecovery(viewer);
    const lose = () => domElement.dispatchEvent(new Event('webglcontextlost', {cancelable:true}));
    const restore = () => domElement.dispatchEvent(new Event('webglcontextrestored'));
    return { viewer, lose, restore };
  }

  it('cancels a scheduled frame once and wakes an idle stage once', () => {
    const { viewer, lose, restore } = setup();
    const cancelled = [];
    const previous = globalThis.cancelAnimationFrame;
    globalThis.cancelAnimationFrame = id => cancelled.push(id);
    try {
      viewer._rafId = 41;
      restore();
      assert.equal(viewer.wakes, 0);
      assert.equal(lose(), false);
      lose();
      assert.deepEqual(cancelled, [41]);
      assert.equal(viewer._rafId, 0);
      assert.equal(viewer._contextLost, true);
      viewer.renderer.shadowMap = {needsUpdate:false};
      restore();
      restore();
      assert.equal(viewer._contextLost, false);
      assert.equal(viewer.wakes, 1);
      assert.equal(viewer.renderer.shadowMap.needsUpdate, true);
      assert.equal(viewer._needsRender, true);
      assert.ok(viewer._lastFrame >= 0);
      assert.deepEqual([viewer._fps,viewer._fpsAccum,viewer._fpsCount], [0,0,0]);
    } finally {
      if (previous === undefined) delete globalThis.cancelAnimationFrame;
      else globalThis.cancelAnimationFrame = previous;
    }
  });

  it('defers drawing when the user switches to 2D during loss', () => {
    const { viewer, lose, restore } = setup();
    lose();
    viewer._active = false;
    restore();
    assert.equal(viewer.wakes, 0);
    assert.equal(viewer._needsRender, true);
    assert.equal(viewer._active, false);
  });

  it('refreshes current decoded textures including paused clips after each loss', () => {
    const { viewer, lose, restore } = setup();
    const tex = (readyState, paused) => ({
      image: Object.freeze({readyState, paused, currentTime:2, volume:.4}), needsUpdate:false
    });
    const old = tex(4,true), paused = tex(2,true), playing = tex(4,false), loading = tex(1,true);
    viewer._videoTextures.set(old, null);
    lose();
    viewer._videoTextures.delete(old);
    for (const item of [paused, playing, loading]) viewer._videoTextures.set(item, null);
    for (let i = 0; i < 3; i++) {
      restore();
      assert.deepEqual([old,paused,playing,loading].map(t=>t.needsUpdate),[false,true,true,false]);
      paused.needsUpdate = playing.needsUpdate = false;
      if (i < 2) lose();
    }
    assert.equal(viewer.wakes, 3);
  });
});
