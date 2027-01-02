import { t } from './i18n.js';

// Each import owns one worker. Terminating it also interrupts synchronous
// conversion, which cannot process a cancellation message while it runs.
export async function convertSKP(file, signal) {
  signal?.throwIfAborted();
  let worker, onAbort;
  try {
    worker = new Worker(new URL('./skpWorker.js', import.meta.url), { type: 'module' });
    const bytes = await new Promise((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.onmessage = ({ data }) => {
        if (data?.errorCode) {
          const message = t(data.errorCode);
          reject(new Error(data.detail ? `${message} (${data.detail})` : message));
        } else if (data?.bytes?.byteLength) {
          resolve(data.bytes);
        } else {
          reject(new Error(t('skp.failed')));
        }
      };
      worker.onerror = event => reject(new Error(event.message || t('skp.failed')));
      worker.onmessageerror = () => reject(new Error(t('skp.failed')));
      worker.postMessage(file);
    });
    signal?.throwIfAborted();
    return bytes;
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(`"${file.name}": ${error.message}`, { cause: error });
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    if (worker) {
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
    }
  }
}
