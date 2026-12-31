import { readFileAsDataURL } from './utils.js';

export function isMapledVideo(file) {
  return file.type.startsWith('video/') || /\.(mp4|webm|mov|m4v|ogv)$/i.test(file.name);
}

async function decodeFile(file) {
  if (!isMapledVideo(file)) {
    const src = await readFileAsDataURL(file);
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
