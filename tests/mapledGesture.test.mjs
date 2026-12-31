import test from 'node:test';
import assert from 'node:assert/strict';
import { Editor2D, GROUP_ALL } from '../src/editor2d.js';

globalThis.HTMLVideoElement = class extends EventTarget {};
class Editor extends Editor2D {
  _bind() {}
  resize() {}
  render() {}
}
const image = () => ({ width: 400, height: 200 });
const point = (clientX, clientY, pointerId = 0) => ({ clientX, clientY, pointerId, button: 0 });
const flush = () => new Promise(resolve => setTimeout(resolve, 5));

function setup() {
  const captured = new Set();
  const canvas = {
    getContext() {}, style: {},
    parentElement: { classList: { toggle() {}, add() {}, remove() {} } },
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    setPointerCapture(id) { captured.add(id); },
    releasePointerCapture(id) { captured.delete(id); }
  };
  const e = new Editor(canvas, { on() {}, list: () => [] });
  e.setTool('mapled');
  const main = e._ensureGroup('');
  const wing = e._ensureGroup('wing');
  Object.assign(main, { image: image(), x: 20, y: 40 });
  Object.assign(wing, { image: image(), x: 110, y: 90, scale: .5 });
  return { e, captured, main, wing };
}

for (const [kind, x] of [['drag',220], ['resize-E',420]]) {
  for (const [name, change] of Object.entries({
    group: e => e.setActiveGroup('wing'),
    all: e => { e.setActiveGroup('wing'); e.setActiveGroup(GROUP_ALL); },
    roundtrip: e => { e.setActiveGroup('wing'); e.setActiveGroup(''); },
    source: e => e.setMapledImage(image()),
    clear: e => e.setMapledImage(null),
    scene: e => e.setGroupsMap(new Map([['', {image:image(),x:7,y:18,scale:.8}]])),
    forget: e => e.forgetGroup(''),
    tool: e => e.setTool('select')
  })) {
    test(kind + ' stops across ' + name, () => {
      const {e,captured} = setup();
      e._onDown(point(x,140));
      assert.equal(e._mode,'mapled-'+kind);
      e._onMove(point(x+10,150));
      change(e);
      const snapshot = structuredClone(e.groupsWithState());
      e._onMove(point(x+90,230));
      assert.deepEqual(e.groupsWithState(),snapshot);
      assert.equal(e._mode,null);
      assert.equal(e._dragOrigin,null);
      assert.equal(captured.size,0);
      e._onUp(point(x+90,230));
    });
  }
}
test('same selection, audio changes and unrelated deletion keep the gesture',()=>{
  const {e,captured}=setup();
  e._onDown(point(220,140,3));
  e.setActiveGroup('');
  e.setTool('mapled');
  e.setMasterVolume(.3);
  e.forgetGroup('wing');
  e._onMove(point(238,170,3));
  assert.deepEqual(e.mapled,{x:38,y:70,scale:1});
  assert.equal(captured.size,1);
  e._onUp(point(238,170,3));
  assert.equal(captured.size,0);
});
test('pan is independent of source selection',()=>{
  const {e}=setup();
  e._onDown({...point(220,140),button:1});
  e.setActiveGroup('wing');
  e._onMove(point(250,160));
  assert.deepEqual([e.viewTx,e.viewTy],[30,20]);
});
test('queued notification retains the edited group, not the selection at dispatch',async()=>{
  const {e}=setup();
  const names=[];
  e.addEventListener('mapled-changed',event=>names.push(event.detail.group));
  e._onDown(point(220,140));
  e._onMove(point(238,170));
  e.setActiveGroup('wing');
  await flush();
  assert.deepEqual(names,['']);
});
test('batch changes coalesce per group without losing another group',async()=>{
  const {e}=setup();
  const names=[];
  e.addEventListener('mapled-changed',event=>names.push(event.detail.group));
  e.setMapledImage(image());
  e.setMapledImage(image());
  e.setActiveGroup('wing');
  e.setMapledImage(image());
  await flush();
  assert.deepEqual(names,['','wing']);
});

test('a second pointer cannot take over or end a mapLED gesture', () => {
  const { e, captured } = setup();
  e._onDown(point(220, 140, 0));
  e._onDown(point(420, 140, 1));
  e._onMove(point(550, 140, 1));
  e._onUp(point(550, 140, 1));
  assert.deepEqual(e.mapled, { x: 20, y: 40, scale: 1 });
  assert.deepEqual([...captured], [0]);
  e._onMove(point(240, 160, 0));
  assert.deepEqual(e.mapled, { x: 40, y: 60, scale: 1 });
  e._onUp(point(240, 160, 0));
  assert.equal(captured.size, 0);
});

test('lost capture does not block selection or a fresh drag', () => {
  const { e } = setup();
  e._onDown(point(220, 140));
  e.canvas.releasePointerCapture = () => { throw new Error('already released'); };
  e.setActiveGroup('wing');
  e._onDown(point(210, 140, 4));
  e._onMove(point(225, 155, 4));
  assert.deepEqual(e.mapled, { x: 125, y: 105, scale: .5 });
  e._onUp(point(225, 155, 4));
});

for (const change of ['scene', 'forget']) {
  test(change + ' supersedes a pending notification even with a reused key', async () => {
    const { e } = setup();
    const names = [];
    e.addEventListener('mapled-changed', event => names.push(event.detail.group));
    e.setMapledImage(image());
    if (change === 'scene') e.setGroupsMap(new Map([['', { image: image() }]]));
    else {
      e.forgetGroup('');
      e._ensureGroup('');
    }
    await flush();
    assert.deepEqual(names, ['']);
  });
}

test('switching scenes inside a listener drops the rest of the old batch', async () => {
  const { e } = setup();
  const names = [];
  e.addEventListener('mapled-changed', event => {
    names.push(event.detail.group);
    if (names.length === 1) {
      e.setActiveGroup('');
      e.setGroupsMap(new Map([['wing', { image: image() }]]));
    }
  });
  e.setMapledImage(image());
  e.setActiveGroup('wing');
  e.setMapledImage(image());
  await flush();
  assert.deepEqual(names, ['', '']);
});

test('changing group from a transaction listener cancels the new gesture', () => {
  const { e, captured } = setup();
  e.addEventListener('transaction-start', () => e.setActiveGroup('wing'));
  e._onDown(point(220, 140));
  e._onMove(point(240, 180));
  assert.deepEqual(e.mapled, { x: 110, y: 90, scale: .5 });
  assert.equal(captured.size, 0);
});

for (const [name, apply] of Object.entries({
  fit: e => {
    e.ledManager.list = () => [{ map2d: { x: 0, y: 0, w: 800, h: 400, rotation: 0 } }];
    assert.equal(e.autoFitMapled(), true);
  },
  layout: e => { e.mapled = { x: 7, y: 8, scale: 2 }; },
  rotation: e => e.rotateMapled(),
  flip: e => e.flipMapled('h')
})) {
  test('an explicit ' + name + ' supersedes a resize already in progress', () => {
    const { e, captured } = setup();
    e._onDown(point(420, 140));
    apply(e);
    const expected = { ...e.mapled };
    e._onMove(point(510, 140));
    assert.deepEqual(e.mapled, expected);
    assert.equal(captured.size, 0);
  });
}
