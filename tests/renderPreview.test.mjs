import { renderPreview } from '../src/renderPreview.mjs';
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
