import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { convertSKP } from '../src/skpConversion.mjs';
import { t as translate } from '../src/i18n.js';

const file = { name: 'demo.skp' };

function setup(t, send) {
  const previous = globalThis.Worker;
  t.after(() => {
    if (previous === undefined) delete globalThis.Worker;
    else globalThis.Worker = previous;
  });
  const workers = [];
  globalThis.Worker = class {
    stops = 0;
    constructor(url, opts) {
      assert.ok(url.pathname.endsWith('/skpWorker.js'));
      assert.equal(opts.type, 'module');
      workers.push(this);
    }
    postMessage(value) {
      assert.equal(value, file);
      send?.(this);
    }
    terminate() { this.stops++; }
  };
  const controller = new AbortController();
  const { signal } = controller;
  t.after(() => {
    assert.equal(getEventListeners(signal, 'abort').length, 0);
    for (const worker of workers) assert.equal(worker.stops, 1);
  });
  return { controller, signal, workers };
}

test('cancelled import creates no worker', async t => {
  const { controller, signal, workers } = setup(t);
  controller.abort();
  await assert.rejects(convertSKP(file, signal), { name: 'AbortError' });
  assert.equal(workers.length, 0);
});

test('cancellation does not wait for the worker to finish', {timeout: 1500}, async t => {
  const { controller, signal, workers } = setup(t);
  const result = convertSKP(file, signal);
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(workers[0].stops, 1);
  workers[0].onmessage?.({data:{bytes:new Uint8Array([7])}});
});

test('cancellation between message and continuation supersedes the result', async t => {
  const { controller, signal, workers } = setup(t);
  const result = convertSKP(file, signal);
  workers[0].onmessage({data:{bytes:new Uint8Array([2])}});
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
});

for (const optional of [false,true]) test('successful conversion preserves bytes, optional signal='+optional, async t => {
  const { controller, signal, workers } = setup(t);
  const result = convertSKP(file, optional ? undefined : signal);
  const bytes = new Uint8Array([1,2,3]);
  workers[0].onmessage({data:{bytes}});
  assert.equal(await result, bytes);
  controller.abort();
});

for (const [name, send, detail] of [
  ['send', () => { throw Error('clone failed'); }, 'clone failed'],
  ['worker', w => w.onerror({message:'failed to start'}), 'failed to start'],
  ['empty', w => w.onmessage({data:{}}), translate('skp.failed')],
  ['message', w => w.onmessageerror({}), translate('skp.failed')],
  ['converter', w => w.onmessage({data:{errorCode:'skp.empty',detail:'zero'}}), translate('skp.empty')+' (zero)']
]) test('conversion errors preserve filename and context: '+name, async t => {
  const { signal } = setup(t, send);
  await assert.rejects(convertSKP(file, signal), error =>
    error.message.includes(file.name) && error.message.includes(detail) && error.cause instanceof Error);
});

test('stopping one conversion leaves a concurrent conversion alone', async t => {
  const { controller, signal, workers } = setup(t);
  const first = convertSKP(file, signal);
  const second = convertSKP(file);
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(workers[1].stops, 0);
  const bytes = new Uint8Array([4]);
  workers[1].onmessage({data:{bytes}});
  assert.equal(await second, bytes);
});
