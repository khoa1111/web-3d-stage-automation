import { readFileAsDataURL } from './utils.js';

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

async function decodeFile(file) {
  if (!isMapledVideo(file)) {
    const source = mapledImageSource(file);
    if (!source) throw new Error('Unsupported mapLED image');
    const src = await readFileAsDataURL(source);
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('Could not read image'));
      img.src = src;
    });
    return { media: img };
  }

  const video = document.createElement('video');
  video.loop = false;
  video.muted = true;
  video.playsInline = true;
  video.crossOrigin = 'anonymous';
  const url = URL.createObjectURL(file);
  try {
    await new Promise((resolve, reject) => {
      video.addEventListener('loadeddata', resolve, { once: true });
      video.addEventListener('error', () => reject(new Error('Could not read video')), { once: true });
      video.src = url;
    });
    return { media: video, url };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

export async function importMapledFile(editor, file, restoring, urls, decode = decodeFile) {
  const { key, current, finish } = editor.beginMapledImport();
  let url, applying = false;
  try {
    let media;
    ({ media, url } = await decode(file));
    if (!current()) return null;
    applying = true;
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
