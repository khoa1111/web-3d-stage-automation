import { stopLiveStream } from './editor2d.js';

const loadHlsModule = async () =>
  (await import('https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.mjs')).default;

function waitForMetadata(video, signal) {
  return new Promise((resolve, reject) => {
    if (video.error) {
      reject(video.error ?? new Error('Could not open URL'));
      return;
    }
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    if (video.readyState >= 1) {
      resolve();
      return;
    }

    function cleanup() {
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
    }

    function onLoaded() {
      cleanup();
      resolve();
    }

    function onError() {
      cleanup();
      reject(video.error ?? new Error('Could not open URL'));
    }

    function onAbort() {
      cleanup();
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }

    video.addEventListener('loadedmetadata', onLoaded);
    video.addEventListener('error', onError);
    signal.addEventListener('abort', onAbort);
  });
}

function waitIce(pc, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);

    const cleanup = () => {
      pc.removeEventListener('icegatheringstatechange', onState);
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
    };

    const onState = () => { if (pc.iceGatheringState === 'complete') { cleanup(); resolve(); } };
    const onAbort = () => { cleanup(); reject(signal.reason); };

    const timer = setTimeout(() => { cleanup(); resolve(); }, 2000);

    pc.addEventListener('icegatheringstatechange', onState);
    signal?.addEventListener('abort', onAbort);

    onState();
  });
}

// Keep the peer and incoming tracks on the video from the start so every
// failure path, including a refused HTTP offer, uses the same cleanup.
async function connectWhep(video, url, signal) {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
  video._pc = pc;
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.addTransceiver('audio', { direction: 'recvonly' });
  const stream = new MediaStream();
  video.srcObject = stream;
  pc.addEventListener('track', ({track}) => {
    if (signal.aborted || video._pc !== pc) track.stop();
    else stream.addTrack(track);
  });
  const offer = await pc.createOffer();
  signal.throwIfAborted();
  await pc.setLocalDescription(offer);
  await waitIce(pc, signal);
  signal.throwIfAborted();
  const response = await fetch(url, {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/sdp' },
    body: pc.localDescription.sdp,
  });
  if (!response.ok) throw new Error(`WHEP ${response.status}`);
  const sdp = await response.text();
  signal.throwIfAborted();
  await pc.setRemoteDescription({type:'answer', sdp});
}

async function prepare(video, info, signal, loadHls, deferPlayback) {
  if (info.kind === 'whep') {
    await connectWhep(video, info.url, signal);
  } else if (/\.m3u8(\?|$)/i.test(info.url) && !video.canPlayType('application/vnd.apple.mpegurl')) {
    const Hls = await loadHls();
    signal.throwIfAborted();
    if (!Hls.isSupported()) throw new Error('HLS not supported here');
    video._hls = new Hls();
    video._hls.loadSource(info.url);
    video._hls.attachMedia(video);
  } else {
    video.src = info.url;
  }
  await waitForMetadata(video, signal);
  signal.throwIfAborted();
  if (deferPlayback) return;
  try {
    await video.play();
  } catch (err) {
    // A paused source remains available for an explicit play gesture.
    if (err?.name !== 'NotAllowedError') throw err;
  }
}

export async function openMapledStream(editor, key, rawUrl, kind, apply, loadHls = loadHlsModule,
                                       { deferPlayback = false } = {}) {
  const url = (rawUrl || '').trim();
  if (!url) return null;
  const whep = kind === 'whep' || /^webrtc:/i.test(url) || /\/whep\/?(\?|$)/i.test(url);
  const info = whep ? {url:url.replace(/^webrtc:\/\//i,'https://'), kind:'whep'} : {url, kind:'url'};
  const video = document.createElement('video');
  if (!whep) video.crossOrigin = 'anonymous';
  video.muted = true;
  video.playsInline = true;
  // During project restore, collect metadata without advancing the timeline
  // or playing audio when the editor applies the saved group settings.
  video.autoplay = !deferPlayback;
  if (deferPlayback) video.preload = 'auto';
  video.loop = false;

  const controller = new AbortController();
  const {signal} = controller;
  const request = editor.beginMapledImport(key, () => controller.abort());
  // Bound the entire operation, including a stalled module import or play().
  const timer = setTimeout(() => controller.abort(new Error('Timed out')), 15000);
  let applying = false, onAbort;
  try {
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, {once:true});
    });
    await Promise.race([prepare(video, info, signal, loadHls, deferPlayback), aborted]);
    if (!request.current()) return null;
    signal.throwIfAborted();
    // End the reservation before setMapledImage invalidates pending loads.
    request.finish();
    applying = true;
    const live = whep || !(Number.isFinite(video.duration) && video.duration > 0);
    apply(video, live, info);
    return video;
  } catch (error) {
    if (!applying && !request.current()) return null;
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    if (!applying) request.finish();
    if (editor.getVideoFor(key) !== video) {
      controller.abort();
      try { video.pause(); } catch {}
      stopLiveStream(video);
      video.removeAttribute('src');
      video.load();
    }
  }
}
