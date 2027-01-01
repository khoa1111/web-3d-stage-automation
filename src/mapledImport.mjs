import { disposeMapledVideo } from './editor2d.js';

export function isMapledVideo(file) {
  return file.type.startsWith('video/') || /\.(mp4|webm|mov|m4v|ogv)$/i.test(file.name);
}

const imageTypes = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'], ['svg', 'image/svg+xml']
]);

export function mapledImageType(file) {
  if (file.type) return file.type.startsWith('image/') ? file.type : null;
  const ext = /\.([^.]+)$/.exec(file.name)?.[1];
  return ext ? imageTypes.get(ext.toLowerCase()) ?? null : null;
}

// Use a typed view for decoding, keeping the original File for project saves.
export function mapledImageSource(file) {
  const mime = mapledImageType(file);
  if (!mime) return null;
  return file.type ? file : file.slice(0, file.size, mime);
}

// A stalled read must not block the rest of a project restore. Each step
// gets the same 30 s limit as one file in the multi-mapLED dialog.
function waitForSource(target, start, signal, message, video = false) {
  return new Promise((resolve, reject) => {
    let timer;

    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onSignalAbort);
      if (video) {
        target.removeEventListener('loadeddata', onLoad);
        target.removeEventListener('error', onError);
      } else {
        target.onload = null;
        target.onerror = null;
        target.onabort = null;
      }
    };

    const onLoad        = () => { cleanup(); resolve(); };
    const onError       = () => { cleanup(); reject(new Error(message)); };
    const onSignalAbort = () => { cleanup(); reject(signal.reason); };

    if (signal.aborted) { reject(signal.reason); return; }

    timer = setTimeout(onError, 30000);
    signal.addEventListener('abort', onSignalAbort);

    if (video) {
      target.addEventListener('loadeddata', onLoad);
      target.addEventListener('error', onError);
    } else {
      target.onload  = onLoad;
      target.onerror = onError;
      target.onabort = onError;
    }

    try { start(); } catch (e) { cleanup(); reject(e); }
  });
}

async function decodeFile(file, signal) {
  if (!isMapledVideo(file)) {
    const source = mapledImageSource(file);
    if (!source) throw new Error('Unsupported mapLED image');
    const reader = new FileReader();
    try {
      await waitForSource(reader, () => reader.readAsDataURL(source), signal, 'Could not read image');
    } catch (error) {
      reader.abort?.();
      throw error;
    }
    if (signal.aborted) throw signal.reason;
    const img = new Image();
    const discard = () => img.removeAttribute?.('src');
    try {
      await waitForSource(img, () => { img.src = reader.result; }, signal, 'Could not read image');
      return { media: img, discard };
    } catch (error) {
      discard();
      throw error;
    }
  }

  const video = document.createElement('video');
  video.loop = false;
  video.muted = true;
  video.playsInline = true;
  video.crossOrigin = 'anonymous';
  const url = URL.createObjectURL(file);
  const discard = () => disposeMapledVideo(video);
  try {
    await waitForSource(video, () => { video.src = url; }, signal, 'Could not read video', true);
    return { media: video, url, discard };
  } catch (error) {
    discard();
    URL.revokeObjectURL(url);
    throw error;
  }
}

export async function importMapledFile(editor, file, restoring, urls, decode = decodeFile) {
  const controller = new AbortController();
  const { key, current, finish } = editor.beginMapledImport(undefined, () => controller.abort());
  let url, applying = false;
  try {
    let media, discard;
    ({ media, url, discard } = await decode(file, controller.signal));
    if (!current()) {
      // The scene can change between the load event and this continuation.
      discard?.();
      return null;
    }
    applying = true;
    finish();
    editor.setMapledImage(media, file, null, restoring, key);
    if (url) urls.push(url);
    if (!restoring) editor.autoFitMapled(key);
    return media;
  } catch (e) {
    if (!applying && !current()) return null;
    throw e;
  } finally {
    finish();
    if (url && !urls.includes(url)) URL.revokeObjectURL(url);
  }
}

export async function importMapledCamera(editor, key, getStream, prepare, apply) {
  const request = editor.beginMapledImport(key);
  let stream, video, applying = false, committed = false;
  try {
    stream = await getStream();
    if (!request.current()) return null;
    video = await prepare(stream);
    if (!request.current()) return null;
    applying = true;
    apply(video);
    committed = true;
    return video;
  } catch (error) {
    if (!applying && !request.current()) return null;
    throw error;
  } finally {
    request.finish();
    if (!committed) {
      if (video) {
        try { video.pause(); } catch {}
        try { video.srcObject = null; } catch {}
      }
      if (stream) for (const t of stream.getTracks()) try { t.stop(); } catch {}
    }
  }
}
